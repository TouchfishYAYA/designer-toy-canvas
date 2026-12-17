import { storageName } from "./workspace";
import "./workflow.css";
import {
  approveSuperReference, cancelProject, getProject, modelUrl, planWorkflow, readProjectImage, recentProjects, superReferenceUrl,
  type SuperReference, type TaskRecord, type WorkflowPlan,
} from "./api";
import { NodePreview } from "./NodePreview";
import { createImageField } from "./WorkflowImageField";
import { openPoseDialog } from "./PoseDialog";
import { rigField, runPoseCard } from "./workflowPose";
import { connectEdge, pendingBranch, poseConnections, poseLayout, slotOf, upstreamIds, type Edge } from "./workflowGraph";
import { removeDraft } from "../pose/drafts";
import { deleteImage, loadImage, saveImage, type LocalOutput } from "./workflowImages";
import {
  inputSlots, definitions, type ProjectOutput, executeNode, partOptions, resolveParts, resumeTask, PORT_LABELS,
  type NodeKind, type NodeOutput, type NodeValues, type WorkflowHost,
} from "./workflowNodes";

type WorkflowNode = { id: string; kind: NodeKind; x: number; y: number; values: NodeValues };
type Run = { controller: AbortController; locked: Set<string>; current?: string; queue: Set<string>; workflow: boolean };
type Graph = { namedPorts?: boolean; nodes: WorkflowNode[]; edges: Edge[]; pending?: Record<string, string>; images?: Record<string, string>; results?: Record<string, ProjectOutput> };
type NodeState = { phase: "running" | "success" | "failed" | "cancelled"; message: string };
const STORAGE_KEY = storageName("separate-model.workflow.v2");
const WIDTH = 2400;
const HEIGHT = 1400;
const NODE_WIDTH = 208;
const PORT_Y = 66;
const SLOT_GAP = 28;
function titleOf(node: WorkflowNode) {
  return node.kind === "photo" && node.values.role !== "通用图片" ? node.values.role : definitions[node.kind].title;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, label?: string): HTMLElementTagNameMap[K] {
  const result = document.createElement(tag);
  result.className = className;
  if (label) result.textContent = label;
  return result;
}

function button(label: string, action: () => void, className = "workflow-button"): HTMLButtonElement {
  const result = element("button", className, label);
  result.type = "button";
  result.addEventListener("click", action);
  return result;
}

function downloadLocal(file: File) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(file);
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

function newNode(kind: NodeKind, x: number, y: number, values: NodeValues = {}): WorkflowNode {
  const defaults = Object.fromEntries((definitions[kind].fields ?? []).map((field) => [field.key, field.initial ?? ""]));
  return { id: crypto.randomUUID(), kind, x, y, values: { ...defaults, ...values } };
}

function initialGraph(project: string | null): Graph {
  const source = project ? newNode("project", 30, 80, { project }) : newNode("image", 30, 80);
  const preview = newNode("preview", project ? 290 : 1070, 80);
  if (project) return { nodes: [source, preview], edges: [{ source: source.id, target: preview.id }] };
  const mask = newNode("imageMask", 290, 80);
  const base = newNode("generate", 550, 80);
  const segment = newNode("segmentUploaded", 810, 80);
  const nodes = [source, mask, base, segment, preview];
  return { nodes, edges: nodes.slice(1).map((node, index) => ({ source: nodes[index].id, target: node.id })) };
}

export class WorkflowCanvas {
  private readonly graph: Graph;
  private readonly files = new Map<string, Record<string, File>>();
  private readonly outputs = new Map<string, NodeOutput | undefined>();
  private readonly states = new Map<string, NodeState>();
  private readonly stage = element("div", "workflow-stage");
  private readonly surface = element("div", "workflow-surface");
  private readonly wires = element("canvas", "workflow-wires");
  private readonly layer = element("div", "workflow-nodes");
  private readonly inspector = element("aside", "workflow-inspector");
  private readonly preview = new NodePreview();
  private readonly inspectorHome = element("div", "workflow-inspector-home");
  private readonly status = element("p", "workflow-status");
  private readonly runButton: HTMLButtonElement;
  private readonly palette = element("aside", "workflow-palette");
  private readonly menu = element("div", "workflow-context");
  private readonly marquee = element("div", "workflow-marquee");
  private selection = new Set<string>();
  private selected: string | null = null;
  private connecting: string | null = null;
  private wirePointer: { x: number; y: number } | null = null;
  private readonly runs = new Set<Run>();
  private readonly pending = new Map<string, string>();
  private readonly references = new Map<string, SuperReference>();
  private readonly images = new Map<string, string>();
  private scheduleFrame = 0;

  constructor(private readonly root: HTMLElement, project: string | null, private readonly host: WorkflowHost & { showProject(): void; openSettings(): void }) {
    this.graph = this.restore() ?? initialGraph(project);
    for (const node of this.graph.nodes) {
      const output = this.graph.results?.[node.id];
      if (output && output.port === definitions[node.kind].output && /^[a-f0-9]{32}$/i.test(output.project)) {
        this.outputs.set(node.id, output);
        this.states.set(node.id, { phase: "success", message: "已完成" });
      }
    }
    this.selected = this.graph.nodes[0]?.id ?? null;
    const toolbar = element("header", "workflow-toolbar");
    const brand = element("div", "workflow-brand");
    brand.append(element("strong", "", "分离模型"), element("span", "", "节点工作流"));
    this.runButton = button("运行工作流", () => {
      if (!this.runs.size) void this.run();
      else for (const run of this.runs) run.controller.abort();
    }, "workflow-button workflow-primary");
    toolbar.append(brand, button("连接设置", () => host.openSettings()), button("画布 Agent", () => this.openAgent()),
      button("任务记录", () => void this.openHistory()), this.runButton, button("打开 3D 工作台", () => host.showProject()));
    this.status.setAttribute("role", "status");
    this.status.textContent = "拖动画布空白处框选。右键卡片或选区可排列或删除，拖动手柄可一起移动。";
    const body = element("div", "workflow-body");
    this.stage.setAttribute("aria-label", "工作流画布");
    this.stage.tabIndex = 0;
    this.surface.style.width = `${WIDTH}px`;
    this.surface.style.height = `${HEIGHT}px`;
    this.wires.width = WIDTH;
    this.wires.height = HEIGHT;
    this.wires.setAttribute("aria-hidden", "true");
    this.marquee.hidden = true;
    this.marquee.setAttribute("aria-hidden", "true");
    this.surface.append(this.wires, this.layer, this.marquee);
    this.stage.append(this.surface);
    this.inspectorHome.append(this.inspector);
    body.append(this.palette, this.stage, this.inspectorHome);
    this.menu.hidden = true;
    this.menu.setAttribute("role", "group");
    this.menu.setAttribute("aria-label", "卡片操作");
    root.replaceChildren(toolbar, body, this.status, this.preview.dialog, this.menu);
    // A file dropped just outside an upload box must not navigate away from the canvas.
    for (const type of ["dragover", "drop"] as const) {
      root.addEventListener(type, event => {
        if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
      });
    }
    this.preview.dialog.addEventListener("close", () => {
      this.inspectorHome.append(this.inspector);
      this.renderInspector();
      this.layer.querySelector<HTMLButtonElement>(`[data-id="${CSS.escape(this.selected ?? "")}"] .workflow-node-title`)?.focus();
    });
    this.renderPalette();
    for (const node of this.graph.nodes) {
      const task = this.graph.pending?.[node.id];
      const image = this.graph.images?.[node.id];
      if (task && /^[a-f0-9]{32}$/i.test(task)) this.pending.set(node.id, task);
      if (image && /^[a-f0-9]{32}$/i.test(image)) this.images.set(node.id, image);
    }
    this.render();
    for (const [id, task] of this.pending) void this.run(id, task);
    for (const [id, image] of this.images) void this.restoreImage(id, image);
    const task = new URLSearchParams(location.search).get("task");
    if (task && /^[a-f0-9]{32}$/.test(task)) void this.openHistory(task);
    this.stage.addEventListener("pointerdown", (event) => this.startMarquee(event));
    this.stage.addEventListener("contextmenu", (event) => this.openMenu(event));
    root.addEventListener("pointerdown", (event) => {
      if (!this.menu.contains(event.target as Node)) this.closeMenu();
    });
    root.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !this.menu.hidden) {
        this.closeMenu();
        this.stage.focus({ preventScroll: true });
      }
    });
  }

  private openAgent(): void {
    const dialog = element("dialog", "workflow-agent-dialog");
    const title = element("h2", "", "画布 Agent");
    dialog.setAttribute("aria-label", "画布 Agent");
    const form = element("form", "workflow-agent-form");
    const prompt = element("textarea", "");
    prompt.setAttribute("aria-label", "工作流指令");
    prompt.placeholder = "例如「搭建姿态建模工作流」或「用已有项目接一个智能 UV 和 UV 预览分支」";
    prompt.required = true;
    prompt.maxLength = 1500;
    const result = element("p", "", "");
    result.setAttribute("role", "status");
    const operations = element("ol", "");
    const ask = element("button", "workflow-button workflow-primary", "生成方案");
    ask.type = "submit";
    const apply = button("应用方案", () => {
      if (!proposed) return;
      try {
        if (version !== graphVersion()) throw new Error("画布已更新，请重新生成方案。");
        if (proposed === "pose") this.addPoseFlow();
        else this.applyAgentPlan(proposed);
        dialog.close();
      } catch (error) { result.textContent = error instanceof Error ? error.message : String(error); }
    }, "workflow-button workflow-primary");
    apply.hidden = true;
    const close = button("关闭", () => dialog.close());
    const actions = element("div", "workflow-agent-actions");
    actions.append(ask, apply, close);
    form.append(prompt, result, operations, actions);
    dialog.append(title, form);
    let proposed: WorkflowPlan | "pose" | undefined;
    let version = "";
    const graphVersion = () => JSON.stringify([this.graph.nodes, this.graph.edges]);
    prompt.addEventListener("input", () => {
      proposed = undefined;
      apply.hidden = true;
    });
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (ask.disabled || !prompt.value.trim()) return;
      ask.disabled = true;
      apply.hidden = true;
      proposed = undefined;
      operations.replaceChildren();
      result.textContent = "正在读取节点和连线，生成方案…";
      const catalog = Object.fromEntries(Object.entries(definitions).filter(([id]) => id !== "poseLegacy").map(([id, def]) => [id, {
        title: def.title, input: def.input, slots: def.slots, additional_inputs: def.additionalInputs, output: def.output,
        fields: Object.fromEntries((def.fields ?? []).filter(field => field.type !== "file").map(field => [field.key, field.options ?? null])),
      }]));
      version = graphVersion();
      try {
        if (["搭建姿态建模工作流", "添加姿态流程"].includes(prompt.value.trim())) {
          proposed = "pose";
          result.textContent = "在画布空白处添加 9 张卡片和连线。应用后由你手动运行。";
          operations.append(
            element("li", "", "动作图 + 绑骨模型 → 图片摆姿态 → 模型操作台"),
            element("li", "", "确认的姿态图 + 外观图 → 生成前视图"),
            element("li", "", "前视图 + 同一张外观图 → 生成后视图"),
            element("li", "", "前视图 + 后视图 → Tripo 多视图建模 → 基模预览"),
          );
          apply.hidden = false;
          return;
        }
        const plan = await planWorkflow(prompt.value.trim(), this.graph.nodes.map(({ id, kind }) => ({ id, kind })), this.graph.edges, catalog);
        if (!dialog.open) return;
        proposed = plan;
        result.textContent = plan.message;
        const names = new Map(this.graph.nodes.map(({ id, kind }) => [id, definitions[kind].title]));
        for (const op of plan.operations) {
          if (op.action === "add") names.set(op.id, definitions[op.kind as NodeKind]?.title ?? op.kind);
          const summary = op.action === "connect" ? `连接 ${names.get(op.source) ?? op.source} → ${names.get(op.target) ?? op.target}${op.slot ? " · " + op.slot : ""}` :
            `${op.action === "add" ? "添加" : "配置"} ${names.get(op.id) ?? op.id}${Object.keys(op.values).length ?
              ` · ${Object.entries(op.values).map(([key, value]) => `${key} = ${value}`).join("，")}` : ""}`;
          operations.append(element("li", "", summary));
        }
        apply.hidden = !plan.operations.length;
      } catch (error) {
        result.textContent = error instanceof Error ? error.message : String(error);
      } finally {
        ask.disabled = false;
      }
    });
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    this.root.append(dialog);
    dialog.showModal();
  }

  private applyAgentPlan(plan: WorkflowPlan): void {
    const nodes = this.graph.nodes.map((node) => ({ ...node, values: { ...node.values } }));
    const edges = this.graph.edges.map(edge => ({ ...edge }));
    const refs = new Map(nodes.map((node) => [node.id, node]));
    const changed = new Set<string>();
    const setValues = (node: WorkflowNode, values: NodeValues) => {
      for (const [key, value] of Object.entries(values)) {
        const field = definitions[node.kind].fields?.find(field => field.key === key && field.type !== "file");
        if (!field || value.length > 1500 || (field.options && !field.options.includes(value))) throw new Error(`参数无效：${definitions[node.kind].title} / ${key}`);
        if (node.values[key] !== value) {
          changed.add(node.id);
          node.values[key] = value;
        }
      }
    };
    for (const op of plan.operations) {
      if (op.action === "add") {
        if (refs.has(op.id) || !Object.hasOwn(definitions, op.kind)) throw new Error("方案含有重复或未知节点");
        let position: { x: number; y: number } | undefined;
        for (let y = 35; y < HEIGHT - 140 && !position; y += 150) {
          for (let x = 22; x < WIDTH - NODE_WIDTH - 18; x += 250) {
            if (!nodes.some(n => Math.abs(n.x - x) < NODE_WIDTH + 18 && Math.abs(n.y - y) < 125)) {
              position = { x, y };
              break;
            }
          }
        }
        if (!position) throw new Error("画布空间不足，请缩小本次方案范围");
        const node = newNode(op.kind as NodeKind, position.x, position.y);
        setValues(node, op.values);
        nodes.push(node);
        refs.set(op.id, node);
      } else if (op.action === "configure") {
        const node = refs.get(op.id);
        if (!node) throw new Error("方案引用了不存在的节点");
        setValues(node, op.values);
      } else {
        const source = refs.get(op.source), target = refs.get(op.target);
        if (!source || !target) throw new Error("方案引用了不存在的节点");
        if (!connectEdge(edges, source, target, op.slot)) continue;
        changed.add(target.id);
      }
    }
    if ([...changed].some(id => this.locked(id))) throw new Error("方案会更改运行中的输入，请先停止对应任务。");
    this.graph.nodes = nodes;
    this.graph.edges = edges;
    const visited = new Set<string>();
    for (const id of changed) this.invalidate(id, visited);
    this.save();
    this.render();
    this.status.textContent = `已应用 ${plan.operations.length} 项工作流操作。`;
  }

  private restore(): Graph | null {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const graph = JSON.parse(raw) as Graph;
      if (!Array.isArray(graph.nodes) || !Array.isArray(graph.edges) ||
        graph.nodes.some((node) => !Object.hasOwn(definitions, node.kind) || !Number.isFinite(node.x) ||
          !Number.isFinite(node.y) || !node.values)) return null;
      for (const node of graph.nodes) {
        // Existing one-card editors keep their IDs, PNG connections and IndexedDB drafts.
        if (node.kind === "front" && node.values.analysis === "OpenAI 增强分析")
          node.values.analysis = "Tripo 增强分析";
        if (node.kind === "front" && node.values.analysis === "仅 Tripo") node.values.analysis = "标准生成";
        if (!graph.namedPorts && node.kind === "pose") node.kind = "poseLegacy";
        for (const field of definitions[node.kind].fields ?? []) {
          if (typeof node.values[field.key] !== "string") node.values[field.key] = field.initial ?? "";
        }
      }
      return graph;
    } catch {
      return null;
    }
  }

  private save(): void {
    try {
      const results: NonNullable<Graph["results"]> = {};
      for (const [id, output] of this.outputs) {
        if (output && output.port !== "image" && !("model" in output)) results[id] = output;
      }
      this.graph.namedPorts = true;
      this.graph.results = results;
      this.graph.pending = Object.fromEntries(this.pending);
      this.graph.images = Object.fromEntries(this.images);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.graph));
    } catch {
      this.status.textContent = "浏览器未能保存工作流，当前页面仍可继续使用。";
    }
  }

  private find(id: string | null): WorkflowNode | undefined {
    return this.graph.nodes.find((node) => node.id === id);
  }

  private setSelected(id: string): void {
    if (this.selected === id && !this.selection.size) return;
    this.selection.clear();
    this.selected = id;
    this.refreshSelection();
  }

  private refreshSelection(): void {
    for (const card of this.layer.querySelectorAll<HTMLElement>(".workflow-node")) {
      card.classList.toggle("selected", card.dataset.id === this.selected || this.selection.has(card.dataset.id!));
    }
    this.drawWires();
    this.renderInspector();
  }

  private startMarquee(event: PointerEvent): void {
    if (event.button !== 0 || (event.target !== this.surface && event.target !== this.layer)) return;
    event.preventDefault();
    const bounds = this.surface.getBoundingClientRect();
    const x = event.clientX - bounds.left, y = event.clientY - bounds.top;
    this.selection.clear();
    this.selected = this.connecting = null;
    this.renderNodes();
    this.renderInspector();
    this.stage.focus({ preventScroll: true });
    this.stage.setPointerCapture(event.pointerId);
    const move = (point: PointerEvent) => {
      if (point.pointerId !== event.pointerId) return;
      const left = Math.min(point.clientX - bounds.left, x), top = Math.min(point.clientY - bounds.top, y);
      const width = Math.abs(point.clientX - bounds.left - x), height = Math.abs(point.clientY - bounds.top - y);
      if (this.marquee.hidden && Math.max(width, height) < 4) return;
      this.marquee.hidden = false;
      Object.assign(this.marquee.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` });
      this.selection.clear();
      for (const card of this.layer.querySelectorAll<HTMLElement>(".workflow-node")) {
        const intersects = card.offsetLeft < left + width && card.offsetLeft + card.offsetWidth > left &&
          card.offsetTop < top + height && card.offsetTop + card.offsetHeight > top;
        if (intersects) this.selection.add(card.dataset.id!);
        card.classList.toggle("selected", intersects);
      }
    };
    this.stage.addEventListener("pointermove", move);
    this.stage.addEventListener("lostpointercapture", () => {
      this.stage.removeEventListener("pointermove", move);
      this.marquee.hidden = true;
      this.refreshSelection();
      if (this.selection.size) this.status.textContent = `已框选 ${this.selection.size} 张卡片。`;
    }, { once: true });
  }

  private openMenu(event: MouseEvent): void {
    event.preventDefault();
    this.closeMenu();
    const card = (event.target as HTMLElement).closest<HTMLElement>(".workflow-node");
    if (card?.dataset.id && !this.selection.has(card.dataset.id)) this.setSelected(card.dataset.id);
    const ids = this.selection.size ? [...this.selection] : card?.dataset.id ? [card.dataset.id] : [];
    if (!ids.length) return;
    const remove = button(ids.length > 1 ? `删除 ${ids.length} 张卡片` : "删除卡片", () => this.removeNodes(ids));
    remove.disabled = ids.some(id => this.locked(id));
    this.menu.replaceChildren();
    if (ids.length > 1) this.addArrangeButtons(this.menu, ids);
    this.menu.append(remove);
    this.positionMenu(event.clientX, event.clientY);
  }

  private positionMenu(x: number, y: number): void {
    this.menu.hidden = false;
    this.menu.scrollTop = 0;
    this.menu.style.left = `${Math.max(4, Math.min(x, innerWidth - this.menu.offsetWidth - 4))}px`;
    this.menu.style.top = `${Math.max(4, Math.min(y, innerHeight - this.menu.offsetHeight - 4))}px`;
    this.menu.querySelector("button")?.focus({ preventScroll: true });
  }

  private closeMenu(): void {
    if (this.menu.hidden) return;
    this.menu.hidden = true;
    if (this.menu.classList.contains("workflow-link-menu")) {
      this.menu.classList.remove("workflow-link-menu");
      this.connecting = null;
      this.wirePointer = null;
      this.drawWires();
    }
  }

  private addArrangeButtons(container: HTMLElement, ids: string[]): void {
    container.append(
      button("横向排列", () => this.arrange(ids, "row")),
      button("纵向排列", () => this.arrange(ids, "column")),
      button("网格排列", () => this.arrange(ids, "grid")),
    );
  }

  private arrange(ids: string[], mode: "row" | "column" | "grid"): void {
    const nodes = this.graph.nodes.filter(({ id }) => ids.includes(id)).sort((a, b) =>
      mode === "column" ? a.y - b.y || a.x - b.x : a.x - b.x || a.y - b.y);
    const horizontal = NODE_WIDTH + 44, vertical = 148;
    const maxColumns = Math.floor((WIDTH - 32 - NODE_WIDTH) / horizontal) + 1;
    const maxRows = Math.floor((HEIGHT - 156) / vertical) + 1;
    if (!nodes.length || nodes.length > maxColumns * maxRows) {
      this.status.textContent = "选中的卡片超出可排列范围，请分批整理。";
      return;
    }
    const columns = mode === "row" ? Math.min(nodes.length, maxColumns) :
      mode === "column" ? Math.ceil(nodes.length / maxRows) :
        Math.min(maxColumns, Math.max(Math.ceil(nodes.length / maxRows), Math.ceil(Math.sqrt(nodes.length))));
    const rows = Math.ceil(nodes.length / columns);
    const left = Math.max(16, Math.min(Math.min(...nodes.map(n => n.x)), WIDTH - 16 - NODE_WIDTH - (columns - 1) * horizontal));
    const top = Math.max(16, Math.min(Math.min(...nodes.map(n => n.y)), HEIGHT - 140 - (rows - 1) * vertical));
    nodes.forEach((node, index) => {
      const column = mode === "column" ? Math.floor(index / rows) : index % columns;
      const row = mode === "column" ? index % rows : Math.floor(index / columns);
      node.x = left + column * horizontal;
      node.y = top + row * vertical;
    });
    this.menu.hidden = true;
    this.save();
    this.renderNodes();
    this.stage.focus({ preventScroll: true });
    this.status.textContent = `已排列 ${nodes.length} 张卡片。`;
  }

  private renderPalette(): void {
    const groups = new Map<string, HTMLElement>();
    this.palette.append(element("h2", "", "节点库"),
      button("＋ 添加姿态流程", () => this.addPoseFlow(), "workflow-button workflow-pose-add"));
    for (const [key, definition] of Object.entries(definitions)) {
      if (key === "poseLegacy") continue;
      const kind = key as NodeKind;
      let group = groups.get(definition.group);
      if (!group) {
        group = element("section", "workflow-library-group");
        group.append(element("h3", "", definition.group));
        this.palette.append(group);
        groups.set(definition.group, group);
      }
      const add = button(definition.title, () => this.addNode(kind), "workflow-library-item");
      group.append(add);
    }
  }

  private addPoseFlow(): void {
    for (let y = 34; y + 410 < HEIGHT; y += 55) {
      for (let x = 28; x + 1760 < WIDTH; x += 250) {
        const cards = new Map(poseLayout.map(([key, kind, dx, dy, role]) =>
          [key, newNode(kind, x + dx, y + dy, role ? { role } : {})]));
        if ([...cards.values()].some(card => this.graph.nodes.some(n =>
          Math.abs(n.x - card.x) < NODE_WIDTH + 18 && Math.abs(n.y - card.y) < 155))) continue;
        const edges: Edge[] = [];
        for (const [from, to, slot] of poseConnections) connectEdge(edges, cards.get(from)!, cards.get(to)!, slot);
        this.graph.nodes.push(...cards.values());
        this.graph.edges.push(...edges);
        this.selection.clear();
        this.selected = cards.get("action")!.id;
        this.save();
        this.render();
        this.stage.scrollTo({ left: x - 25, top: y - 26 });
        this.status.textContent = "已添加姿态流程。选择动作图、绑骨模型和外观图，点击「模型操作台」检查姿态。";
        return;
      }
    }
    this.status.textContent = "当前画布空间不足，请先整理卡片。";
  }

  private addNode(kind: NodeKind): void {
    const shift = (this.graph.nodes.length % 7) * 24;
    const x = Math.min(WIDTH - NODE_WIDTH - 20, this.stage.scrollLeft + 60 + shift);
    const y = Math.min(HEIGHT - 150, this.stage.scrollTop + 245 + shift);
    const node = newNode(kind, x, y);
    this.graph.nodes.push(node);
    this.selection.clear();
    this.selected = node.id;
    this.save();
    this.render();
  }

  private render(): void {
    this.renderNodes();
    this.renderInspector();
    this.refreshRunButton();
  }

  private renderNodes(): void {
    this.layer.replaceChildren();
    for (const node of this.graph.nodes) {
      const definition = definitions[node.kind];
      const card = element("article", "workflow-node");
      card.dataset.id = node.id;
      card.classList.toggle("selected", node.id === this.selected || this.selection.has(node.id));
      card.style.left = `${node.x}px`;
      card.style.top = `${node.y}px`;
      const head = element("div", "workflow-node-head");
      const title = button(titleOf(node), () => void this.openCard(node), "workflow-node-title");
      const move = button("⠿", () => {
        if (!this.selection.has(node.id)) this.setSelected(node.id);
      }, "workflow-node-move");
      move.setAttribute("aria-label", `移动${definition.title}`);
      move.title = "拖动以移动节点";
      move.addEventListener("pointerdown", (event) => this.startMove(event, node));
      head.append(title, move);
      card.append(head);

      const ports = element("div", "workflow-ports");
      const slots = inputSlots(node.kind);
      if (slots.length > 1) ports.classList.add("multi");
      const inputs = element("div", "workflow-inputs");
      for (const slot of slots) {
        const label = node.kind === "poseStudio" ? "可动模型" : slot.label;
        const input = button(label, () => this.finishConnection(node.id, slot.key), "workflow-port input");
        input.dataset.target = node.id;
        input.dataset.slot = slot.key;
        input.dataset.port = slot.ports[0];
        input.setAttribute("aria-label", `${titleOf(node)}输入 · ${label}`);
        input.disabled = this.locked(node.id);
        inputs.append(input);
      }
      if (slots.length) ports.append(inputs);
      if (definition.output) {
        const output = button(node.kind === "poseStudio" ? "姿态图" : PORT_LABELS[definition.output], () => this.beginConnection(node.id), "workflow-port output");
        output.dataset.port = definition.output;
        output.setAttribute("aria-label", `${titleOf(node)}输出 · ${PORT_LABELS[definition.output]}`);
        output.setAttribute("aria-pressed", String(this.connecting === node.id));
        output.addEventListener("pointerdown", (event) => this.startWireDrag(event, node.id));
        ports.append(output);
      }
      const state = this.states.get(node.id);
      const line = button(state?.message || "待运行", () => void this.openCard(node), "workflow-node-state");
      line.dataset.phase = state?.phase ?? "";
      line.title = line.textContent ?? "";
      const footer = element("div", "workflow-node-footer");
      footer.append(line);
      const run = this.activeRun(node.id);
      if (run) footer.append(this.stopButton(run, true));
      card.append(ports, footer);
      this.layer.append(card);
    }
    this.drawWires();
  }

  private renderInspector(): void {
    this.inspector.replaceChildren(element("h2", "", "节点参数"));
    if (this.selection.size) {
      const ids = [...this.selection];
      this.inspector.append(element("p", "", `已框选 ${ids.length} 张卡片`));
      const actions = element("div", "workflow-inspector-actions");
      if (ids.length > 1) this.addArrangeButtons(actions, ids);
      const remove = button("删除选中卡片", () => this.removeNodes(ids));
      remove.disabled = ids.some(id => this.locked(id));
      actions.append(remove);
      this.inspector.append(actions);
      return;
    }
    const node = this.find(this.selected);
    if (!node) {
      this.inspector.append(element("p", "", "点击画布中的节点配置参数。"));
      return;
    }
    const definition = definitions[node.kind];
    if (node.kind !== "image") this.inspector.append(element("strong", "workflow-inspector-title", titleOf(node)));
    const locked = this.locked(node.id);
    const active = this.activeRun(node.id);
    if (active) {
      this.inspector.append(element("p", "workflow-running-message", this.states.get(node.id)?.message ?? "正在执行…"),
        element("p", "", "停止后不再执行后续节点。已提交的云端任务仍可能计费。"));
      if (node.kind === "super") {
        this.inspector.append(element("div", "workflow-super-review"));
        this.renderSuperReview(node.id);
      }
    } else if (locked) {
      this.inspector.append(element("p", "", "正在使用此节点的输入，任务结束后可修改。"));
    }
    if (node.kind === "rig") {
      this.inspector.append(rigField(this.files.get(node.id)?.model, locked, model => {
        if (this.locked(node.id) || !this.find(node.id)) return;
        this.invalidate(node.id);
        if (model) {
          this.files.set(node.id, { model });
          const output = { port: "rig" as const, model };
          this.outputs.set(node.id, output);
          this.rememberImage(node.id, output);
          this.states.set(node.id, { phase: "success", message: model.name });
        } else this.files.delete(node.id);
        this.save();
        this.render();
        if (this.preview.dialog.open) void this.openCard(node);
      }));
    }
    for (const field of definition.fields ?? []) {
      if (node.kind === "generate" && field.key === "geometryQuality" && node.values.quality === "low") continue;
      if (node.kind === "super" && field.key === "prompt") {
        if (node.values.source === "original") {
          const label = element("label", "workflow-field", field.label);
          const prompt = element("textarea", "");
          prompt.rows = 4;
          prompt.maxLength = 1000;
          prompt.disabled = locked;
          prompt.value = node.values.prompt ?? "";
          prompt.placeholder = "例如：补出圆润的后脑，保留原发际线、黄色发束和红色发圈。";
          prompt.addEventListener("change", () => {
            if (this.locked(node.id)) return;
            node.values.prompt = prompt.value.trim();
            this.invalidate(node.id);
            this.save();
            this.renderNodes();
          });
          label.append(prompt, element("small", "", "原图和部件 Mask 用于定位。多个标签共用提示词，分别确认参考图。"));
          this.inspector.append(label);
        }
        continue;
      }
      if (node.kind === "applySuper" && field.key === "superResult") {
        this.renderSuperResultPicker(node, locked);
        continue;
      }
      if (field.key === "parts" || field.key === "part") {
        if (field.key !== "part" || node.values.form === "single") {
          this.renderPartPicker(node, field.key, locked);
        }
        continue;
      }
      if (field.type === "file") {
        this.inspector.append(createImageField({
          label: node.kind === "photo" ? node.values.role : field.label, optional: field.key === "mask", file: this.files.get(node.id)?.[field.key], disabled: locked,
          onChange: file => {
            if (this.locked(node.id)) return;
            const files = this.files.get(node.id) ?? {};
            if (file) files[field.key] = file;
            else delete files[field.key];
            if (Object.keys(files).length) this.files.set(node.id, files);
            else this.files.delete(node.id);
            this.invalidate(node.id);
            if (files.image) this.rememberImage(node.id, { port: "image", image: files.image, mask: files.mask });
            this.save();
            this.renderNodes();
            if (this.preview.dialog.open) void this.openCard(node, undefined, false);
          },
        }));
        continue;
      }
      const label = element("label", "workflow-field", field.label);
      const control = field.type === "select" ? document.createElement("select") : document.createElement("input");
      if (control instanceof HTMLSelectElement) {
        for (const option of field.options ?? []) {
          const labels: Record<string, string> = { true: "开启", false: "关闭", high: "精细高模", low: "快速低模",
            coarse: "少而大", medium: "均衡", fine: "多而细", auto: "自动", detailed: "高质量", standard: "标准",
            ai: "AI 推测多视图", original: "原图＋提示词", model: "渲染当前模型", direct: "直接使用 Mask",
            combined: "多部件组合", merged: "单个合并模型", single: "单部件", parts: "所有部件 ZIP" };
          control.add(new Option(labels[option] ?? option.toUpperCase(), option));
        }
      } else {
        control.type = field.type;
        if (field.type === "number") control.step = "any";
      }
      control.value = node.values[field.key];
      control.disabled = locked;
      control.addEventListener("change", () => {
        if (this.locked(node.id)) return;
        node.values[field.key] = control.value;
        if (node.kind !== "photo") this.invalidate(node.id);
        this.save();
        this.renderNodes();
        if (node.kind === "photo" || (node.kind === "generate" && field.key === "quality") || (node.kind === "export" && field.key === "form") ||
            (node.kind === "super" && field.key === "source")) {
          this.renderInspector();
        }
        if (this.preview.dialog.open) void this.openCard(node, undefined, false);
      });
      label.append(control);
      this.inspector.append(label);
    }
    const slots = inputSlots(node.kind);
    let missing = false;
    const incoming = this.graph.edges.filter(e => e.target === node.id);
    for (const slot of slots) {
      const upstream = incoming.find(edge => slotOf(edge) === slot.key);
      if (upstream) {
        const source = this.find(upstream.source)!;
        const text = slots.length > 1 ? slot.label + " · " + titleOf(source) : "断开上游 · " + titleOf(source);
        const disconnect = button(text, () => {
          this.graph.edges.splice(this.graph.edges.indexOf(upstream), 1);
          this.invalidate(node.id);
          this.save();
          this.render();
          if (this.preview.dialog.open) void this.openCard(node);
        });
        disconnect.title = "断开" + slot.label + "输入";
        if (slots.length > 1) disconnect.classList.add("workflow-disconnect");
        disconnect.disabled = locked;
        this.inspector.append(disconnect);
      } else if (!definition.optionalInput) {
        missing = true;
        this.inspector.append(element("p", "", "请连接" + slot.label + "输入。"));
      }
    }
    const output = this.outputs.get(node.id);
    if (node.kind === "poseLegacy" || node.kind === "poseStudio" || node.kind === "front" || node.kind === "back") {
      if (output?.port === "image") {
        const thumb = element("img", "workflow-pose-output");
        const label = node.kind === "front" ? "前视图" : node.kind === "back" ? "后视图" : "姿态图";
        thumb.alt = label;
        const url = URL.createObjectURL(output.image);
        thumb.onload = thumb.onerror = () => URL.revokeObjectURL(url);
        thumb.src = url;
        this.inspector.append(thumb, button("下载" + label, () => downloadLocal(output.image)));
      }
    }
    const hints: Partial<Record<NodeKind, string>> = {
      poseLegacy: "可接入动作图，也可直接编辑人偶或导入绑骨模型。",
      pose: "根据动作图在本机求解姿态。可动模型接入「模型操作台」后可继续调整。",
      poseStudio: "调整骨骼与镜头。确认后输出姿态图，关闭只保留本机草稿。",
      front: "外观图决定角色，姿态图决定动作。运行会上传这两张图片并消耗 Tripo 积分。",
      back: "用同一张外观图和已生成的前视图生成后视图。运行会消耗 Tripo 积分。",
      multiview: "确认前后视图后，Tripo 将生成带贴图的 GLB。可接入基模预览或继续分割。",
    };
    if (hints[node.kind]) this.inspector.append(element("p", "", hints[node.kind]));
    if (output && "model" in output && output.port === "posed") {
      this.inspector.append(button("下载可动 GLB", () => downloadLocal(output.model)));
    }
    if (output?.port === "base") {
      const link = element("a", "workflow-button workflow-download", "下载 GLB");
      link.href = modelUrl(output.project);
      link.download = "model.glb";
      this.inspector.append(link);
    }
    if (output && output.port !== "image" && output.project) {
      this.inspector.append(element("small", "workflow-file-name", `输出项目 ${output.project.slice(0, 8)}`));
    }
    const actions = element("div", "workflow-inspector-actions");
    const run = button("运行此节点", () => void this.run(node.id), "workflow-button workflow-primary");
    const remove = button("删除节点", () => this.removeNode(node.id));
    run.disabled = !this.canRun(node.id) || missing;
    remove.disabled = locked;
    if (!this.preview.dialog.open) actions.append(button(node.kind === "poseStudio" || node.kind === "poseLegacy" ? "编辑姿态" : "查看卡片", () => void this.openCard(node)));
    actions.append(active ? this.stopButton(active) : run, remove);
    this.inspector.append(actions);
  }

  private renderSuperReview(id: string): void {
    const slot = this.inspector.querySelector<HTMLElement>(".workflow-super-review");
    const project = this.pending.get(id);
    const reference = this.references.get(id);
    if (!slot) return;
    if (!project || !reference) {
      slot.replaceChildren();
      delete slot.dataset.reference;
      return;
    }
    if (slot.dataset.reference === reference.id) return;
    slot.dataset.reference = reference.id;
    const heading = element("strong", "", `${reference.label} · 补全四视图`);
    const picture = element("img", "");
    picture.alt = `${reference.label}的正面、左侧、背面、右侧视图`;
    const fullSize = element("a", "workflow-review-link", "查看原尺寸四视图");
    fullSize.href = superReferenceUrl(project, reference.id);
    fullSize.target = "_blank";
    fullSize.rel = "noopener";
    const note = element("p", "", "上排为正面、左侧，下排为背面、右侧。请检查轮廓后再生成 3D。");
    const approve = button(reference.approved ? "参考图已确认" : "确认并生成 3D", async () => {
      approve.disabled = true;
      try {
        await approveSuperReference(project, reference.id);
        approve.textContent = "参考图已确认";
      } catch (error) {
        note.textContent = error instanceof Error ? error.message : String(error);
        approve.disabled = false;
      }
    }, "workflow-button workflow-primary");
    approve.disabled = true;
    picture.addEventListener("load", () => {
      const run = this.activeRun(id);
      approve.disabled = reference.approved || !run || run.controller.signal.aborted;
    });
    picture.addEventListener("error", () => { note.textContent = "四视图加载失败，请重新打开此卡片。"; });
    picture.src = superReferenceUrl(project, reference.id);
    slot.replaceChildren(heading, picture, fullSize, note, approve);
  }

  private renderSuperResultPicker(node: WorkflowNode, locked: boolean): void {
    const label = element("label", "workflow-field", "替换结果");
    const select = element("select", "");
    const edge = this.graph.edges.find(({ target }) => target === node.id);
    const output = this.outputs.get(edge?.source ?? "");
    select.add(new Option("应用本批全部结果", ""));
    select.disabled = true;
    label.append(select);
    this.inspector.append(label);
    if (output?.port !== "super") return;
    const ids = new Set(output.results ?? [output.result]);
    void getProject(output.project).then(snap => {
      if (!select.isConnected) return;
      for (const item of snap.super_completions ?? []) {
        if (ids.has(item.id)) select.add(new Option(item.label, item.id));
      }
      const value = node.values.superResult ?? "";
      if (value && !ids.has(value)) select.add(new Option("上次选择已失效，请重新选择", value));
      select.value = value;
      select.disabled = locked;
    }).catch(() => {
      select.options[0].text = "无法读取补全结果";
    });
    select.addEventListener("change", () => {
      if (this.locked(node.id)) return;
      node.values.superResult = select.value;
      this.invalidate(node.id);
      this.save();
      this.renderNodes();
    });
  }

  private renderPartPicker(node: WorkflowNode, key: "part" | "parts", locked: boolean): void {
    const single = key === "part";
    const picker = element("fieldset", "workflow-part-picker");
    picker.disabled = locked;
    picker.append(element("legend", "", single ? "选择部件（单选）" : "选择部件（可多选）"));
    const note = element("small", "", "正在读取部件标签…");
    note.setAttribute("role", "status");
    picker.append(note);
    this.inspector.append(picker);
    const edge = this.graph.edges.find(({ target }) => target === node.id);
    const upstream = this.connectedModel(this.find(edge?.source ?? null));
    if (upstream?.port !== "model") {
      note.textContent = "连接并运行上游分割模型后即可选择部件。";
      return;
    }
    const project = upstream.project;
    picker.dataset.project = project;
    void getProject(project).then(snap => {
      if (!picker.isConnected) return;
      const options = partOptions(snap);
      if (!options.length) {
        note.textContent = "上游模型暂无可选部件。";
        return;
      }
      const selected = new Set<string>();
      let stale = false;
      for (const value of (node.values[key] ?? "").split(/[,，]/).map(value => value.trim()).filter(Boolean)) {
        try {
          for (const name of resolveParts(snap, value)) selected.add(name);
        } catch {
          stale = true;
        }
      }
      const chips = element("div", "workflow-part-chips");
      const applySelection = () => {
        stale = false;
        node.values[key] = [...selected].join(",");
        const previous = this.outputs.get(node.id);
        this.invalidate(node.id);
        this.save();
        this.renderNodes();
        refresh();
        if (this.preview.dialog.open && this.selected === node.id) {
          if (previous && previous.port !== "image" && previous.project !== project) void this.openCard(node);
          else this.preview.setPartSelection(project, selected, node.kind === "preview" && node.values.isolate === "true");
        }
      };
      const toggleAll = button("全选", () => {
        if (this.locked(node.id)) return;
        if (selected.size === options.length) selected.clear();
        else for (const { name } of options) selected.add(name);
        applySelection();
      });
      const refresh = () => {
        toggleAll.textContent = selected.size === options.length ? "清空选择" : "全选";
        note.textContent = stale || (single && selected.size > 1) ? "已保存的选择需要更新，请重新点选标签。" :
          `已选 ${selected.size} 项${node.kind === "merge" ? " · 至少选择两项" : ""}`;
        for (const chip of chips.querySelectorAll("button")) {
          chip.setAttribute("aria-pressed", String(selected.has(chip.dataset.part ?? "")));
        }
      };
      const labelCounts = new Map<string, number>();
      for (const { label } of options) labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
      for (const { name, label } of options) {
        const chip = button(labelCounts.get(label) === 1 ? label : `${label} · ${name}`, () => {
          if (this.locked(node.id)) return;
          const wasSelected = selected.has(name);
          if (single) selected.clear();
          if (wasSelected) selected.delete(name);
          else selected.add(name);
          applySelection();
        });
        chip.dataset.part = name;
        chip.title = name;
        chips.append(chip);
      }
      if (node.kind === "super") picker.append(toggleAll);
      picker.append(chips);
      refresh();
    }).catch(() => {
      if (picker.isConnected) note.textContent = "无法读取部件标签，请重新打开卡片。";
    });
  }

  private async openCard(node: WorkflowNode, input?: NodeOutput, refreshInspector = true, strict = false): Promise<void> {
    this.setSelected(node.id);
    const upstream = this.graph.edges.find(({ target }) => target === node.id);
    const source = upstream && this.find(upstream.source);
    if (node.kind === "poseStudio" || node.kind === "poseLegacy") {
      if (this.locked(node.id)) return;
      const result = source && this.outputs.get(source.id);
      const rig = result && "model" in result ? result : undefined;
      if (node.kind === "poseStudio" && !rig) {
        if (!source) this.status.textContent = "请先连接「图片摆姿态」或「绑骨模型输入」。";
        else if (source.kind === "pose" || source.kind === "rig") await this.run(node.id, undefined, true);
        return;
      }
      const photo = rig ? rig.photo : result?.port === "image" ? result.image : source && this.files.get(source.id)?.image;
      if (source && !photo && !rig) {
        this.status.textContent = "请先选择上游参考图或运行上游节点。";
        return;
      }
      const image = await openPoseDialog(this.root, node.id, photo, undefined, rig);
      if (image && !this.locked(node.id) && this.find(node.id)) {
        this.invalidate(node.id);
        this.cacheRecoveredImage(node.id, { port: "image", image }, "姿态已确认");
        this.save();
        this.render();
        this.status.textContent = "姿态已确认，可将图像输出连接到下游节点。";
      }
      return;
    }
    this.preview.parameters.append(this.inspector);
    let output = this.outputs.get(node.id);
    if ((node.kind === "image" || node.kind === "photo") && this.files.get(node.id)?.image) {
      output = { port: "image", image: this.files.get(node.id)!.image };
    } else if (node.kind === "project" && !output) {
      const id = node.values.project?.match(/[a-f0-9]{32}/i)?.[0];
      if (id) output = { port: "model", project: id };
    }
    const incoming = input ?? this.connectedModel(source);
    const previewNode = node.kind.startsWith("preview");
    let exposed = output ?? (definitions[node.kind].slots ? undefined : incoming);
    if (!exposed && source?.kind === "project") {
      const id = source.values.project?.match(/[a-f0-9]{32}/i)?.[0];
      if (id) exposed = { port: "model", project: id };
    }
    if (node.kind === "dovetail") {
      const model = exposed ?? this.connectedModel(source);
      const project = model?.port === "model" || model?.port === "base" ? model.project : undefined;
      if (upstream && !project) {
        const text = `等待「${source ? definitions[source.kind].title : "上游节点"}」输出模型。可运行此节点执行上游链路。`;
        await this.preview.show(definitions.dovetail.title, node.kind, node.values, undefined, text);
        this.renderInspector();
        return;
      }
      try {
        const pending = this.preview.showDovetail(node.id, project);
        if (refreshInspector) this.renderInspector();
        await pending;
      } catch (error) {
        if (strict) throw error;
      }
      return;
    }
    const state = this.states.get(node.id);
    const message = output ? "此节点的结果" : exposed ?
      (previewNode ? "连接的模型结果" : "当前显示上游输入，此节点尚无结果") :
      state?.message ?? "此节点还没有可预览的结果";
    const editMask = node.kind === "imageMask" && output?.port === "image" && output.mask ? (file: File, labels: Record<string, string>) => {
      if (this.outputs.get(node.id) !== output) return;
      if (this.locked(node.id)) {
        this.status.textContent = "当前任务正在使用此 Mask，请先停止任务再修改。";
        return;
      }
      this.invalidate(node.id);
      const edited = { ...output, mask: file, maskLabels: labels };
      this.outputs.set(node.id, edited);
      this.rememberImage(node.id, edited);
      this.states.set(node.id, { phase: "success", message: "Mask 已合并" });
      this.save();
      this.renderNodes();
      this.status.textContent = "已更新 Mask。后续节点会使用新的色块和标签。";
      void this.openCard(node);
    } : undefined;
    const hasPicker = definitions[node.kind].fields?.some(field => field.key === "parts" || (field.key === "part" && node.values.form === "single"));
    const pickPart = hasPicker && node.kind !== "preview" ? (project: string, name: string) => {
      if (this.selected !== node.id || this.locked(node.id)) return false;
      const chip = this.inspector.querySelector<HTMLButtonElement>(
        `.workflow-part-picker[data-project="${CSS.escape(project)}"] button[data-part="${CSS.escape(name)}"]`);
      chip?.click();
      return Boolean(chip);
    } : undefined;
    const saveView = node.kind === "preview" ? (changes: NodeValues) => {
      if (this.selected !== node.id || this.locked(node.id) ||
          Object.entries(changes).every(([key, value]) => node.values[key] === value)) return;
      Object.assign(node.values, changes);
      this.save();
      this.renderInspector();
    } : undefined;
    const pending = this.preview.show(definitions[node.kind].title, node.kind, node.values, exposed, message, Boolean(input), editMask, pickPart, saveView);
    if (refreshInspector) this.renderInspector();
    await pending;
  }

  private connectedModel(node?: WorkflowNode): NodeOutput | undefined {
    const visited = new Set<string>();
    while (node && !visited.has(node.id)) {
      visited.add(node.id);
      const result = this.outputs.get(node.id);
      if (result) return result;
      if (node.kind === "project") {
        const id = node.values.project?.match(/[a-f0-9]{32}/i)?.[0];
        return id ? { port: "model", project: id } : undefined;
      }
      if (node.kind !== "preview" && node.kind !== "previewBase") return undefined;
      const edge = this.graph.edges.find(({ target }) => target === node?.id);
      node = edge && this.find(edge.source);
    }
    return undefined;
  }

  private removeNode(id: string): void {
    this.removeNodes([id]);
  }

  private removeNodes(ids: string[]): void {
    if (ids.some(id => this.locked(id))) return;
    if (this.preview.dialog.open) this.preview.dialog.close();
    const removed = new Set(ids);
    const visited = new Set<string>();
    for (const id of removed) {
      this.preview.removeDovetail(id);
      if (["poseStudio", "poseLegacy"].includes(this.find(id)?.kind ?? "")) void removeDraft(id).catch(() => {});
      this.invalidate(id, visited);
      this.files.delete(id);
    }
    this.graph.edges = this.graph.edges.filter((edge) => !removed.has(edge.source) && !removed.has(edge.target));
    this.graph.nodes = this.graph.nodes.filter((node) => !removed.has(node.id));
    if (this.connecting && removed.has(this.connecting)) this.connecting = null;
    this.menu.hidden = true;
    this.selection.clear();
    this.selected = null;
    this.save();
    this.render();
    this.stage.focus({ preventScroll: true });
    this.status.textContent = `已删除 ${removed.size} 张卡片。`;
  }

  private invalidate(id: string, visited = new Set<string>()): void {
    if (visited.has(id)) return;
    visited.add(id);
    this.outputs.delete(id);
    const image = this.images.get(id);
    if (image) void deleteImage(image).catch(() => {});
    this.images.delete(id);
    this.pending.delete(id);
    this.states.delete(id);
    for (const edge of this.graph.edges) {
      if (edge.source === id) this.invalidate(edge.target, visited);
    }
  }

  private startMove(event: PointerEvent, node: WorkflowNode): void {
    if (event.button !== 0) return;
    if (!this.selection.has(node.id)) this.setSelected(node.id);
    const handle = event.currentTarget as HTMLElement;
    handle.setPointerCapture(event.pointerId);
    const selected = this.selection.has(node.id) ? this.selection : new Set([node.id]);
    const moving = [...this.layer.querySelectorAll<HTMLElement>(".workflow-node")].flatMap((element) => {
      const item = this.find(element.dataset.id ?? null);
      return item && selected.has(item.id) ? [{ item, element, x: item.x, y: item.y }] : [];
    });
    const minX = 16 - Math.min(...moving.map(({ x }) => x));
    const maxX = WIDTH - NODE_WIDTH - 16 - Math.max(...moving.map(({ x }) => x));
    const minY = 16 - Math.min(...moving.map(({ y }) => y));
    const maxY = HEIGHT - 140 - Math.max(...moving.map(({ y }) => y));
    const move = (point: PointerEvent) => {
      const dx = Math.max(minX, Math.min(maxX, point.clientX - event.clientX));
      const dy = Math.max(minY, Math.min(maxY, point.clientY - event.clientY));
      for (const { item, element, x, y } of moving) {
        item.x = x + dx;
        item.y = y + dy;
        element.style.left = `${item.x}px`;
        element.style.top = `${item.y}px`;
      }
      this.drawWires();
    };
    const stop = () => {
      handle.removeEventListener("pointermove", move);
      this.save();
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("lostpointercapture", stop, { once: true });
  }

  private startWireDrag(event: PointerEvent, id: string): void {
    if (event.button !== 0) return;
    const move = (point: PointerEvent) => {
      if (point.pointerId !== event.pointerId) return;
      if (!this.wirePointer && Math.hypot(point.clientX - event.clientX, point.clientY - event.clientY) < 6) return;
      const bounds = this.surface.getBoundingClientRect();
      this.connecting = id;
      this.wirePointer = { x: point.clientX - bounds.left, y: point.clientY - bounds.top };
      this.drawWires();
    };
    const stop = (point: PointerEvent) => {
      if (point.pointerId !== event.pointerId) return;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      if (!this.wirePointer) return;
      const element = document.elementFromPoint(point.clientX, point.clientY);
      const target = element?.closest<HTMLElement>("[data-target]")?.dataset;
      if (point.type === "pointerup" && (element === this.surface || element === this.layer)) {
        this.openLinkMenu(id, point);
        return;
      }
      this.wirePointer = null;
      if (point.type === "pointerup" && target?.target) this.finishConnection(target.target, target.slot);
      else {
        this.connecting = null;
        this.renderNodes();
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
  }

  private openLinkMenu(id: string, point: PointerEvent): void {
    const source = this.find(id);
    const type = source && definitions[source.kind].output;
    if (!source || !type || !this.wirePointer) return;
    const at = this.wirePointer;
    this.menu.replaceChildren(element("strong", "workflow-link-heading", `连接 ${PORT_LABELS[type]}`));
    this.menu.classList.add("workflow-link-menu");
    const ancestors = this.ancestors(id);
    const options = this.graph.nodes.flatMap(node => {
      if (this.locked(node.id) || ancestors.has(node.id) ||
          this.graph.edges.some(e => e.target === node.id && e.source === id)) return [];
      return inputSlots(node.kind).filter(s => s.ports.includes(type) &&
        !this.graph.edges.some(e => e.target === node.id && slotOf(e) === s.key)).map(slot => ({ node, slot }));
    });
    if (options.length) {
      this.menu.append(element("span", "workflow-link-caption", "连接现有节点"));
      for (const { node, slot } of options) {
        const label = titleOf(node) + (definitions[node.kind].slots ? " · " + slot.label : "");
        this.menu.append(button(label, () => {
          this.closeMenu();
          this.connecting = id;
          this.finishConnection(node.id, slot.key);
        }));
      }
    }
    this.menu.append(element("span", "workflow-link-caption", "新建并连接"));
    for (const [kind, definition] of Object.entries(definitions)) {
      if (kind === "poseLegacy") continue;
      for (const slot of inputSlots(kind as NodeKind).filter(s => s.ports.includes(type))) {
        this.menu.append(button(definition.title + (definition.slots ? " · " + slot.label : ""), () => {
          this.closeMenu();
          const x = Math.max(16, Math.min(WIDTH - NODE_WIDTH - 16, at.x));
          const y = Math.max(16, Math.min(HEIGHT - 140, at.y - PORT_Y));
          const node = newNode(kind as NodeKind, x, y);
          this.graph.nodes.push(node);
          this.connecting = id;
          this.finishConnection(node.id, slot.key);
        }));
      }
    }
    this.status.textContent = "请选择要连接的节点，或按 Esc 取消。";
    this.positionMenu(point.clientX, point.clientY);
  }

  private beginConnection(id: string): void {
    this.connecting = this.connecting === id ? null : id;
    this.status.textContent = this.connecting ? "选择同类型输入端口完成连线。" : "已取消连线。";
    for (const port of this.layer.querySelectorAll<HTMLButtonElement>(".workflow-port.output")) {
      port.setAttribute("aria-pressed", String(port.closest<HTMLElement>(".workflow-node")?.dataset.id === this.connecting));
    }
    this.drawWires();
  }

  private finishConnection(id: string, slot?: string): void {
    if (this.locked(id)) return;
    const source = this.find(this.connecting);
    const target = this.find(id);
    this.setSelected(id);
    if (!source || !target) {
      this.status.textContent = "先选择一个输出端口。";
      return;
    }
    try {
      if (!connectEdge(this.graph.edges, source, target, slot)) {
        this.connecting = null;
        this.renderNodes();
        return;
      }
    } catch (error) {
      this.status.textContent = error instanceof Error ? error.message : "连线失败";
      this.connecting = null;
      this.renderNodes();
      return;
    }
    this.connecting = null;
    this.status.textContent = "节点已连接。";
    this.invalidate(id);
    this.save();
    this.render();
  }

  private drawWires(): void {
    if (this.scheduleFrame) return;
    this.scheduleFrame = requestAnimationFrame(() => {
      this.scheduleFrame = 0;
      const ctx = this.wires.getContext("2d");
      if (!ctx) return;
      ctx.clearRect(0, 0, WIDTH, HEIGHT);
      const line = (source: WorkflowNode, endX: number, endY: number, active: boolean) => {
        const x = source.x + NODE_WIDTH;
        const y = source.y + PORT_Y + (definitions[source.kind].slots ? 8 : 0);
        const curve = Math.max(55, Math.abs(endX - x) * 0.46);
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.bezierCurveTo(x + curve, y, endX - curve, endY, endX, endY);
        ctx.strokeStyle = active ? "#c4e9aa" : "#79986f";
        ctx.lineWidth = active ? 3 : 2;
        ctx.stroke();
      };
      for (const edge of this.graph.edges) {
        const source = this.find(edge.source);
        const target = this.find(edge.target);
        if (!source || !target) continue;
        const slots = inputSlots(target.kind);
        const offset = slots.length > 1 ? 8 + (slots.findIndex(s => s.key === slotOf(edge)) - .5) * SLOT_GAP : 0;
        line(source, target.x, target.y + PORT_Y + offset, edge.source === this.selected || edge.target === this.selected);
      }
      const source = this.find(this.connecting);
      if (source && this.wirePointer) line(source, this.wirePointer.x, this.wirePointer.y, true);
    });
  }

  private rememberImage(id: string, output: LocalOutput): void {
    const key = this.images.get(id) ?? crypto.randomUUID().replaceAll("-", "");
    this.images.set(id, key);
    void saveImage(key, output).catch(() => {
      if (this.images.get(id) !== key) return;
      this.images.delete(id);
      this.save();
      this.status.textContent = "浏览器未能保存图像，刷新后可从任务记录恢复生成结果。";
    });
  }

  private async restoreImage(id: string, key: string): Promise<void> {
    const output = await loadImage(key).catch(() => undefined);
    const node = this.find(id);
    if (!node || this.images.get(id) !== key) return;
    if (!output) {
      this.images.delete(id);
      this.status.textContent = "未找到本地图片缓存，请重新选择参考图或从任务记录恢复 Mask。";
      return;
    }
    if (output.port !== definitions[node.kind].output) return;
    if (node.kind === "rig" && "model" in output) this.files.set(id, { model: output.model });
    if ((node.kind === "image" || node.kind === "photo") && output.port === "image") {
      this.files.set(id, { image: output.image, ...(output.mask ? { mask: output.mask } : {}) });
    }
    this.outputs.set(id, output);
    this.states.set(id, { phase: "success", message: "已完成" });
    this.refreshControls();
    if (this.selected === id) this.renderInspector();
  }

  private async openHistory(taskId?: string): Promise<void> {
    const dialog = element("dialog", "workflow-agent-dialog workflow-history");
    const header = element("header", "");
    const list = element("div", "workflow-history-list", "正在读取本机任务…");
    const note = element("p", "", "恢复只读取已有任务，不会重新提交。停止本地任务后，云端仍可能计费。");
    const refresh = async () => {
      try {
        const records = await recentProjects();
        if (!dialog.open) return;
        if (taskId) records.sort((a, b) => Number(b.id === taskId) - Number(a.id === taskId));
        list.replaceChildren();
        if (!records.length) list.textContent = "暂无本机任务。";
        for (const item of records) {
          const row = element("div", "workflow-history-row");
          row.classList.toggle("highlighted", taskId === item.id);
          const info = element("div", "");
          const labels = { base: "基模", model: "分割模型", image: "图像 Mask", front: "角色前视图", back: "角色后视图" };
          const phase = { running: item.stopping ? "正在停止" : item.progress + "%", success: "已完成", failed: "失败", cancelled: "已停止" };
          const date = new Date(item.updated * 1000).toLocaleString("zh-CN", { hour12: false });
          info.append(element("strong", "", labels[item.output] + " · " + phase[item.status]),
            element("small", "", date + " · " + item.id.slice(0, 8)),
            element("span", "", item.message || item.stage));
          row.append(info);
          const existing = this.graph.nodes.find(n => this.pending.get(n.id) === item.id || this.outputs.get(n.id)?.project === item.id);
          if (existing || item.status === "success" || (item.status === "running" && !item.stopping)) {
            const target = existing ?? this.recoveryTarget(item);
            row.append(button(existing ? "定位卡片" : target ? "恢复至卡片" : "添加到画布", () => {
              dialog.close();
              this.recoverRecord(item, existing, target);
            }));
          } else if (item.has_input && (item.status === "failed" || item.status === "cancelled")) {
            const restore = button("恢复输入", async () => {
              restore.disabled = true;
              try {
                await this.restoreInputsOnly(item, dialog);
              } catch (error) {
                note.textContent = "恢复输入失败。" + String(error);
                restore.disabled = false;
              }
            });
            row.append(restore);
          }
          if (item.status === "running" && !item.stopping) {
            const stop = button("停止", async () => {
              stop.disabled = true;
              try {
                const run = existing && this.activeRun(existing.id);
                if (run) run.controller.abort();
                else await cancelProject(item.id);
                await refresh();
              } catch (error) {
                note.textContent = "停止请求失败，请重试。" + String(error);
                stop.disabled = false;
              }
            }, "workflow-button workflow-stop");
            row.append(stop);
          }
          list.append(row);
        }
      } catch (error) {
        list.textContent = "读取任务记录失败。" + String(error);
      }
    };
    header.append(element("h2", "", "任务记录"), button("刷新", () => void refresh()), button("关闭", () => dialog.close()));
    dialog.append(header, note, list);
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    this.root.append(dialog);
    dialog.showModal();
    await refresh();
  }

  private recoveryTarget(item: TaskRecord): WorkflowNode | undefined {
    if (item.output === "front" || item.output === "back") return undefined;
    const kind = item.output === "base" ? "generate" : item.output === "image" ? "imageMask" : "project";
    const candidates = this.graph.nodes.filter(n => n.kind === kind && !this.outputs.has(n.id) &&
      !this.locked(n.id) && (kind !== "project" || n.values.project === item.id));
    return candidates.find(n => n.id === this.selected) ?? (candidates.length === 1 ? candidates[0] : undefined);
  }

  private async restoreInputsOnly(item: TaskRecord, dialog: HTMLDialogElement): Promise<void> {
    const snap = await getProject(item.id);
    const [image, mask] = await Promise.all([
      readProjectImage(item.id), snap.input_mask_path ? readProjectImage(item.id, true) : undefined,
    ]);
    if (!dialog.open) return;
    const upstream = (node?: WorkflowNode) => this.find(this.graph.edges.find(e => e.target === node?.id)?.source ?? null);
    let target = this.recoveryTarget(item);
    const source = upstream(target);
    let maskNode = source?.kind === "imageMask" ? source : undefined;
    let reference = maskNode ? upstream(maskNode) : source;
    // Never replace another branch's reference or edited Mask when recovering an older job.
    if (!target || reference?.kind !== "image" || Boolean(maskNode && !mask) ||
        [reference, maskNode].some(n => n && (this.locked(n.id) || this.files.has(n.id) || this.outputs.has(n.id) || this.images.has(n.id)))) {
      const group = this.placeInputBranch(Boolean(mask), item.output === "image" ? "imageMask" : "generate");
      reference = group[0];
      maskNode = mask ? group[1] : undefined;
      target = group.at(-1)!;
      this.graph.nodes.push(...group);
      group.slice(1).forEach((node, i) => this.graph.edges.push({ source: group[i].id, target: node.id }));
    }
    const input = { port: "image" as const, image, ...(!maskNode && mask ? { mask, maskLabels: snap.input_mask_labels } : {}) };
    this.files.set(reference.id, input.mask ? { image, mask: input.mask } : { image });
    this.cacheRecoveredImage(reference.id, input, "已恢复参考图");
    if (maskNode && mask) {
      this.cacheRecoveredImage(maskNode.id, { port: "image", image, mask, maskLabels: snap.input_mask_labels }, "已恢复 Mask");
    }
    this.states.set(target.id, { phase: item.status === "cancelled" ? "cancelled" : "failed", message: item.message || "未完成" });
    dialog.close();
    this.setSelected(target.id);
    this.stage.scrollTo({ left: Math.max(0, reference.x - 40), top: Math.max(0, reference.y - 60) });
    this.save();
    this.render();
    this.status.textContent = (mask ? "已恢复参考图和 Mask" : "已恢复参考图") + "。请检查节点参数，尚未重新提交。";
  }

  private placeInputBranch(mask: boolean, target: NodeKind): WorkflowNode[] {
    const kinds: NodeKind[] = mask ? ["image", "imageMask", target] : ["image", target];
    for (let y = 40; y < HEIGHT - 140; y += 150) {
      for (let x = 30; x + (kinds.length - 1) * 260 + NODE_WIDTH < WIDTH; x += 260) {
        const nodes = kinds.map((kind, i) => newNode(kind, x + i * 260, y));
        if (nodes.every(n => !this.graph.nodes.some(other =>
          Math.abs(other.x - n.x) < NODE_WIDTH + 15 && Math.abs(other.y - n.y) < 135))) return nodes;
      }
    }
    throw new Error("画布空间不足，请先整理卡片。");
  }

  private cacheRecoveredImage(id: string, output: Extract<NodeOutput, { port: "image" }>, message: string): void {
    this.outputs.set(id, output);
    this.rememberImage(id, output);
    this.states.set(id, { phase: "success", message });
  }

  private recoverRecord(item: TaskRecord, existing?: WorkflowNode, target?: WorkflowNode): void {
    let node = existing ?? target;
    if (!node) {
      const kind = item.output === "front" || item.output === "back" ? item.output :
        item.output === "base" ? "baseProject" : item.output === "image" ? "imageMask" : "project";
      this.addNode(kind);
      node = this.find(this.selected)!;
      if (kind === "baseProject" || kind === "project") node.values.project = item.id;
    }
    this.setSelected(node.id);
    if (!existing && !this.locked(node.id)) {
      this.pending.set(node.id, item.id);
      this.save();
      void this.run(node.id, item.id);
    }
    this.stage.scrollTo({ left: Math.max(0, node.x - 80), top: Math.max(0, node.y - 80) });
    this.render();
    this.status.textContent = "已定位「" + definitions[node.kind].title + "」 · " + item.id.slice(0, 8);
  }

  private async recoverInputs(node: WorkflowNode, project: string): Promise<void> {
    if (definitions[node.kind].slots) return;
    const upstream = (id: string) => this.find(this.graph.edges.find(e => e.target === id)?.source ?? null);
    const source = upstream(node.id);
    if (!source || this.images.has(source.id) || this.outputs.has(source.id) || this.pending.has(source.id)) return;
    if (source.kind !== "image" && source.kind !== "imageMask") return;
    const snap = await getProject(project);
    const [image, mask] = await Promise.all([
      readProjectImage(project), snap.input_mask_path ? readProjectImage(project, true) : undefined,
    ]);
    if (this.pending.get(node.id) !== project) return;
    const reference = source.kind === "imageMask" ? upstream(source.id) : source;
    if (reference?.kind === "image" && !this.images.has(reference.id) && !this.files.has(reference.id)) {
      const input = { port: "image" as const, image, ...(reference === source && mask ? { mask } : {}) };
      this.files.set(reference.id, input.mask ? { image, mask: input.mask } : { image });
      this.cacheRecoveredImage(reference.id, input, "已恢复参考图");
    }
    if (source.kind === "imageMask" && mask && !this.images.has(source.id) && !this.pending.has(source.id)) {
      const output = { port: "image" as const, image, mask, maskLabels: snap.input_mask_labels };
      this.cacheRecoveredImage(source.id, output, "已恢复 Mask");
    }
    this.save();
    this.refreshControls();
  }

  private activeRun(id: string): Run | undefined {
    return [...this.runs].find(run => run.current === id);
  }

  private locked(id: string): boolean {
    return [...this.runs].some(run => run.locked.has(id));
  }

  private ancestors(id: string): Set<string> {
    return upstreamIds(this.graph.edges, id);
  }

  private canRun(id: string): boolean {
    return ![...this.ancestors(id)].some(source => this.locked(source) && (source === id || !this.outputs.has(source)));
  }

  private stopButton(run: Run, compact = false): HTMLButtonElement {
    const stop = button(compact ? "停止" : "停止任务", () => run.controller.abort(),
      compact ? "workflow-stop workflow-stop-inline" : "workflow-button workflow-stop");
    stop.title = "停止本次运行和后续节点。已提交的云端任务仍可能计费。";
    stop.disabled = run.controller.signal.aborted;
    return stop;
  }

  private refreshRunButton(): void {
    const n = this.runs.size;
    this.runButton.textContent = !n ? "运行工作流" : n > 1 ? "停止全部（" + n + "）" :
      [...this.runs][0].workflow ? "停止工作流" : "停止任务";
    this.runButton.title = n ? "停止本地执行，已提交的云端任务仍可能计费。" : "";
    this.runButton.classList.toggle("workflow-stop", n > 0);
    this.runButton.classList.toggle("workflow-primary", !n);
    this.runButton.disabled = !this.graph.nodes.length || (n > 0 && [...this.runs].every(run => run.controller.signal.aborted));
  }

  private refreshControls(): void {
    this.refreshRunButton();
    this.renderNodes();
    // Never rebuild an unrelated parameter form while the user is typing into it.
    if (this.selection.size || !this.inspector.contains(document.activeElement) ||
        this.activeRun(this.selected ?? "") || !this.inspector.querySelector("input:focus,select:focus,textarea:focus")) {
      this.renderInspector();
    }
  }

  private progress(id: string, message: string): void {
    this.states.set(id, { phase: "running", message });
    const line = this.layer.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"] .workflow-node-state`);
    if (line) line.textContent = line.title = message;
    const detail = this.inspector.querySelector(".workflow-running-message");
    if (detail && this.selected === id) detail.textContent = message;
  }

  private async run(id?: string, resume?: string, localOnly = false): Promise<void> {
    if (!resume && (id ? !this.canRun(id) : this.runs.size > 0)) return;
    if (id && !this.find(id)) return;
    if (id && !resume && ["poseStudio", "poseLegacy"].includes(this.find(id)!.kind) && this.outputs.has(id)) {
      return this.openCard(this.find(id)!);
    }
    if (id && !resume) {
      try {
        const branch = pendingBranch(this.graph.nodes, this.graph.edges, id, key => this.outputs.has(key));
        for (const node of branch) {
          if (localOnly && !["photo", "image", "rig", "pose", "poseStudio"].includes(node.kind))
            throw Error("打开操作台前，请先运行上游的「" + titleOf(node) + "」。");
          const files = this.files.get(node.id);
          if ((node.kind === "photo" || node.kind === "image") && !files?.image)
            throw Error("请先在「" + titleOf(node) + "」中选择图片。");
          if (node.kind === "rig" && !files?.model)
            throw Error("请在「绑骨模型输入」中导入 GLB / FBX，或使用标准人偶。");
        }
      } catch (error) {
        this.status.textContent = error instanceof Error ? error.message : String(error);
        return;
      }
      this.invalidate(id);
      // A manually started branch takes ownership of its work. The workflow
      // must not retry a stopped or failed manual task when it reaches it.
      for (const other of this.runs) {
        if (!other.workflow) continue;
        const path = this.ancestors(id);
        for (const queued of other.queue) {
          if (path.has(queued) || this.ancestors(queued).has(id)) other.queue.delete(queued);
        }
      }
      this.save();
    }
    const run: Run = {
      controller: new AbortController(), locked: new Set(), workflow: !id,
      queue: new Set(id ? [id] : this.graph.nodes.map(node => node.id)),
    };
    const { signal } = run.controller;
    this.runs.add(run);
    this.status.textContent = resume ? "正在恢复任务进度…" : "正在执行，可继续操作其他卡片。";
    signal.addEventListener("abort", () => {
      if (run.current) this.progress(run.current, "正在停止…");
      this.refreshControls();
    }, { once: true });
    const visiting = new Set<string>();
    const runNode = async (node: WorkflowNode): Promise<NodeOutput | undefined> => {
      signal.throwIfAborted();
      if (this.outputs.has(node.id)) return this.outputs.get(node.id);
      if (visiting.has(node.id)) throw new Error("工作流中存在循环");
      visiting.add(node.id);
      const definition = definitions[node.kind];
      const inputs: Record<string, NodeOutput> = {};
      if (!resume) {
        const slots = inputSlots(node.kind);
        const incoming = slots.map(slot => {
          const edge = this.graph.edges.find(e => e.target === node.id && slotOf(e) === slot.key);
          const source = edge && this.find(edge.source);
          if ((!source || !slot.ports.includes(definitions[source.kind].output!)) && !definition.optionalInput)
            throw Error(definition.title + " · 请连接" + slot.label);
          return { slot, source };
        });
        for (const { slot, source } of incoming) {
          if (!source) continue;
          const result = await runNode(source);
          if (!result || !slot.ports.includes(result.port)) throw Error("上游未输出" + slot.label);
          inputs[slot.key] = result;
        }
      }
      const input = inputs.input;
      signal.throwIfAborted();
      run.current = node.id;
      let latest = "";
      let appliedView = false;
      const report = (message: string, reference?: SuperReference) => {
        if (signal.aborted) return;
        if (node.kind === "super") {
          if (reference) this.references.set(node.id, reference);
          else this.references.delete(node.id);
          if (this.selected === node.id) this.renderSuperReview(node.id);
        }
        latest = message;
        this.progress(node.id, message);
      };
      this.states.set(node.id, { phase: "running", message: resume ? "正在恢复…" : "正在执行…" });
      this.refreshControls();
      try {
        let output: NodeOutput | undefined;
        if (resume) {
          const [result] = await Promise.all([
            resumeTask(node.kind, resume, report, signal),
            this.recoverInputs(node, resume).catch(() => {
              this.status.textContent = "未能恢复参考图，仍可查看任务结果。";
            }),
          ]);
          output = result;
        } else {
          const task = { signal, started: (project: string) => {
            this.pending.set(node.id, project);
            this.save();
          } };
          if (definition.slots || node.kind === "poseStudio" || node.kind === "poseLegacy") {
            output = await runPoseCard(this.root, node, inputs, report, task);
          } else if (node.kind === "rig") {
            const model = this.files.get(node.id)?.model;
            if (!model) throw Error("请导入绑骨 GLB / FBX，或使用标准人偶");
            output = { port: "rig", model };
          } else if (node.kind === "dovetail") {
            await this.openCard(node, input, true, true);
          } else {
            output = await executeNode(node.kind, node.values, this.files.get(node.id) ?? {}, input, {
              ...this.host,
              agent: (project, message) => this.host.agent(project, message, async (action) => {
                signal.throwIfAborted();
                await this.openCard(node, { port: "model", project: project.id }, true, true);
                signal.throwIfAborted();
                const status = this.preview.applyViewAction(project.id, action);
                appliedView = true;
                return status;
              }),
              preview: () => (id !== node.id && this.graph.edges.some(edge => edge.source === node.id)) ||
                (this.preview.dialog.open && this.selected !== node.id)
                ? Promise.resolve() : this.openCard(node, input),
            }, report, task);
          }
        }
        signal.throwIfAborted();
        this.pending.delete(node.id);
        this.outputs.set(node.id, output);
        if (output && (output.port === "image" || "model" in output)) this.rememberImage(node.id, output);
        const showDetail = node.kind === "agent" || node.kind === "export" || node.kind === "super";
        this.states.set(node.id, { phase: "success", message: output?.port === "posed" ? output.report ?? "已摆姿" : showDetail ? latest || "已完成" : "已完成" });
        this.save();
        run.current = undefined;
        if (output && node.kind !== "poseLegacy" && node.kind !== "poseStudio" && !appliedView && !node.kind.startsWith("preview") && this.preview.dialog.open && this.selected === node.id) {
          void this.openCard(node);
        }
        return output;
      } catch (error) {
        const project = this.pending.get(node.id);
        const stopped = signal.aborted || (error instanceof DOMException && error.name === "AbortError");
        let message = error instanceof Error ? error.message : String(error);
        if (stopped) {
          message = "已停止";
          if (signal.aborted && project) {
            try {
              const reply = await cancelProject(project);
              if (reply.status === "success") message = "任务已完成，可从任务记录恢复";
            } catch {
              message = "已停止等待，未确认后台停止，请查看任务记录";
            }
          }
        }
        this.pending.delete(node.id);
        this.save();
        this.states.set(node.id, { phase: stopped ? "cancelled" : "failed", message });
        throw new Error(definition.title + " · " + message);
      } finally {
        this.references.delete(node.id);
        visiting.delete(node.id);
      }
    };
    try {
      for (const target of run.queue) {
        run.queue.delete(target);
        signal.throwIfAborted();
        const node = this.find(target);
        if (!node || this.outputs.has(target)) continue;
        run.locked.clear();
        if (!resume && !this.canRun(target)) throw new Error("此分支正在独立运行，请稍后继续。");
        run.locked = this.ancestors(target);
        await runNode(node);
      }
      this.status.textContent = resume ? "已恢复任务结果。" : id ? "节点运行完成。" : "工作流运行完成。";
    } catch (error) {
      this.status.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      this.runs.delete(run);
      this.refreshControls();
    }
  }
}
