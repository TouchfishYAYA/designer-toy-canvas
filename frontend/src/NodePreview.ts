import { base } from "./workspace";
import { getProject, maskChatImage, maskCandidateUrl, maskUrl, modelUrl, readMaskCandidate, texturedModelUrl, uvPreviewUrl, type CanvasAction, type ProjectSnapshot } from "./api";
import { Viewer } from "./Viewer";
import { MaskEditor } from "./MaskEditor";
import { partOptions, resolveParts, type NodeKind, type NodeOutput, type NodeValues } from "./workflowNodes";

export class NodePreview {
  readonly dialog = document.createElement("dialog");
  readonly parameters = document.createElement("div");
  private readonly title = document.createElement("h2");
  private readonly status = document.createElement("p");
  private readonly viewport = document.createElement("div");
  private readonly picture = document.createElement("img");
  private readonly tools = document.createElement("div");
  private readonly partLabels = document.createElement("div");
  private readonly studio = document.createElement("div");
  private readonly maskEditor = new MaskEditor();
  private readonly maskChatPanel = document.createElement("section");
  private readonly maskChatContext = document.createElement("p");
  private readonly maskChatMessages = document.createElement("div");
  private readonly maskChatInput = document.createElement("input");
  private readonly maskChatStatus = document.createElement("p");
  private readonly maskChatSend = document.createElement("button");
  private maskChatProject?: string;
  private maskChatMask?: File;
  private maskChatLabels: Record<string, string> = {};
  private maskChatContextId?: string;
  private maskChatBase?: File;
  private maskChatBaseLabels: Record<string, string> = {};
  private maskChatBaseUrl?: string;
  private maskChatApply?: (file: File, labels: Record<string, string>, source?: "chat") => void;
  private maskChatPoll = 0;
  private maskChatRenderKey = "";
  private readonly editors = new Map<string, { frame: HTMLIFrameElement; project?: string; ready: Promise<void>; stop(): void; failed?: boolean }>();
  private readonly explode = document.createElement("input");
  private readonly explodeValue = document.createElement("output");
  private readonly grid: HTMLButtonElement;
  private readonly wire: HTMLButtonElement;
  private readonly isolate: HTMLButtonElement;
  private readonly showAll: HTMLButtonElement;
  private readonly hdri = document.createElement("input");
  private readonly lighting = new Map<string, HTMLInputElement>();
  private changeView?: (changes: NodeValues) => void;
  private viewer?: Viewer;
  private displayedProject?: string;
  private imageUrl?: string;
  private version = 0;

  constructor() {
    this.dialog.className = "node-preview";
    this.title.id = "node-preview-title";
    this.dialog.setAttribute("aria-labelledby", this.title.id);
    this.status.setAttribute("role", "status");
    this.viewport.className = "node-preview-viewport";
    this.picture.alt = "节点图像结果";
    this.picture.addEventListener("error", () => {
      if (!this.picture.hidden) this.status.textContent = "无法加载此节点的图像结果";
    });
    this.tools.className = "node-preview-tools";
    this.partLabels.className = "node-preview-tools";
    this.partLabels.setAttribute("aria-label", "部件标签");
    this.partLabels.hidden = true;
    this.studio.className = "node-preview-studio";
    this.studio.hidden = true;
    this.maskChatPanel.className = "mask-editor-chat";
    this.maskChatPanel.hidden = true;
    this.maskChatContext.className = "mask-editor-chat-context";
    this.maskChatMessages.className = "mask-editor-chat-messages";
    this.maskChatInput.type = "text";
    this.maskChatInput.maxLength = 1000;
    this.maskChatInput.placeholder = "如：把衣袖和衣身分开";
    this.maskChatInput.setAttribute("aria-label", "描述如何修改 Mask");
    this.maskChatSend.type = "submit";
    this.maskChatSend.className = "workflow-button workflow-primary";
    this.maskChatSend.textContent = "发送";
    this.maskChatStatus.setAttribute("role", "status");
    const chatForm = document.createElement("form");
    chatForm.append(this.maskChatInput, this.maskChatSend);
    chatForm.addEventListener("submit", (event) => {
      event.preventDefault();
      void this.sendMaskChat();
    });
    this.maskChatPanel.append(this.maskChatContext, this.maskChatMessages, chatForm, this.maskChatStatus);
    this.maskEditor.root.append(this.maskChatPanel);
    this.maskEditor.chat.addEventListener("click", () => {
      this.maskChatPanel.hidden = !this.maskChatPanel.hidden;
      this.maskEditor.root.classList.toggle("chat-open", !this.maskChatPanel.hidden);
      if (!this.maskChatPanel.hidden && this.maskChatProject) {
        this.maskChatInput.focus();
        this.maskChatPanel.scrollIntoView({ block: "nearest" });
        void this.pollMaskChat(this.maskChatProject, this.version);
      }
    });
    this.explode.type = "range";
    this.explode.min = "0";
    this.explode.max = "100";
    this.explode.value = "0";
    this.explode.setAttribute("aria-label", "模型分离程度");
    this.syncExplode(0);
    this.explode.addEventListener("input", () => {
      const value = this.explode.valueAsNumber / 100;
      this.viewer?.setExplode(value);
      this.syncExplode(value);
    });
    this.explode.addEventListener("change", () => this.changeView?.({ explode: this.explode.value }));
    const assemble = this.button("装配视图", () => {
      this.viewer?.setExplode(0);
      this.viewer?.setIsolation(false);
      this.syncExplode(0);
      this.syncToolState();
      this.changeView?.({ explode: "0", isolate: "false" });
    });
    const reset = this.button("重置视角", () => {
      this.viewer?.reset();
      this.changeView?.({ explode: "0", isolate: "false", parts: "" });
    });
    this.wire = this.button("网格线", () => {
      const viewer = this.viewer;
      if (!viewer) return;
      viewer.setWireframe(!viewer.wireframe);
      this.syncToolState();
      this.changeView?.({ wireframe: String(viewer.wireframe) });
    });
    this.grid = this.button("辅助网格", () => {
      const viewer = this.viewer;
      if (!viewer) return;
      viewer.setGridVisible(!viewer.gridVisible);
      this.syncToolState();
      this.changeView?.({ grid: String(viewer.gridVisible) });
    });
    this.isolate = this.button("隔离选中", () => {
      this.viewer?.toggleIsolation();
      this.syncToolState();
      this.changeView?.({ isolate: String(Boolean(this.viewer?.isIsolated)) });
    });
    this.showAll = this.button("显示全部", () => {
      this.viewer?.setIsolation(false);
      this.syncToolState();
      this.changeView?.({ isolate: "false" });
    });
    const navigation = document.createElement("div");
    navigation.className = "node-preview-tools node-preview-navigation";
    navigation.setAttribute("role", "group");
    navigation.setAttribute("aria-label", "相机和鼠标操作");
    const rotate = this.button("旋转模式", () => setMode("orbit"));
    const select = this.button("选择模式", () => setMode("select"));
    const setMode = (mode: "select" | "orbit") => {
      this.viewer?.setPointerMode(mode);
      rotate.setAttribute("aria-pressed", String(mode === "orbit"));
      select.setAttribute("aria-pressed", String(mode === "select"));
    };
    select.setAttribute("aria-pressed", "true");
    rotate.setAttribute("aria-pressed", "false");
    this.viewport.addEventListener("viewer-ready", () => setMode("select"));
    navigation.append(select, rotate);
    for (const [label, view] of [["立体", "perspective"], ["正视", "front"], ["顶视", "top"], ["适配", "fit"]] as const) {
      navigation.append(this.button(label, () => this.viewer?.alignCamera(view)));
    }
    const hint = document.createElement("small");
    hint.textContent = "左键点击或框选部件 · 右键旋转 · 中键平移 · 滚轮缩放";
    navigation.append(hint);
    const slider = document.createElement("label");
    slider.append("分离", this.explode, this.explodeValue);
    this.tools.append(navigation, assemble, slider, this.wire, this.grid, this.isolate, this.showAll, reset, this.lightingControls());
    const head = document.createElement("header");
    head.append(this.title, this.button("关闭", () => this.dialog.close()));
    const result = document.createElement("section");
    result.className = "node-preview-result";
    result.append(this.status, this.viewport, this.picture, this.maskEditor.root, this.tools, this.partLabels, this.studio);
    const body = document.createElement("div");
    body.className = "node-preview-body";
    body.append(result, this.parameters);
    this.dialog.append(head, body);
    this.dialog.addEventListener("close", () => {
      ++this.version;
      this.clearImage();
    });
  }

  private lightingControls(): HTMLElement {
    const details = document.createElement("details");
    details.className = "node-preview-lighting";
    const summary = document.createElement("summary");
    summary.textContent = "环境光与曝光";
    const controls = document.createElement("div");
    const enabled = document.createElement("label");
    this.hdri.type = "checkbox";
    enabled.append(this.hdri, "启用环境光");
    this.hdri.addEventListener("change", () => {
      this.viewer?.setHdriEnabled(this.hdri.checked);
      this.changeView?.({ hdri: String(this.hdri.checked) });
    });
    controls.append(enabled);
    for (const [key, title, min, max, unit] of [
      ["intensity", "强度", 0, 300, "%"], ["rotation", "旋转", -180, 180, "°"], ["exposure", "曝光", 30, 200, "%"],
    ] as const) {
      const input = document.createElement("input");
      const output = document.createElement("output");
      input.type = "range";
      input.min = String(min);
      input.max = String(max);
      input.setAttribute("aria-label", title);
      const label = document.createElement("label");
      label.append(title, input, output);
      this.lighting.set(key, input);
      input.addEventListener("input", () => {
        const value = input.valueAsNumber;
        if (key === "intensity") this.viewer?.setHdriIntensity(value / 100);
        else if (key === "rotation") this.viewer?.setHdriRotation(value * Math.PI / 180);
        else this.viewer?.setExposure(value / 100);
        output.textContent = `${value}${unit}`;
      });
      input.addEventListener("change", () => this.changeView?.({ [key]: input.value }));
      controls.append(label);
    }
    details.append(summary, controls);
    return details;
  }

  private syncToolState(): void {
    const viewer = this.viewer;
    if (!viewer) return;
    this.wire.setAttribute("aria-pressed", String(viewer.wireframe));
    this.grid.setAttribute("aria-pressed", String(viewer.gridVisible));
    this.isolate.setAttribute("aria-pressed", String(viewer.isIsolated));
    this.isolate.disabled = !viewer.selection.size;
    this.showAll.disabled = !viewer.isIsolated;
  }

  private syncExplode(value: number): void {
    this.explode.value = String(Math.round(value * 100));
    this.explodeValue.textContent = `${this.explode.value}%`;
  }

  private button(label: string, action: () => void): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.className = "workflow-button";
    button.addEventListener("click", action);
    return button;
  }

  private clearImage(): void {
    this.changeView = undefined;
    this.displayedProject = undefined;
    if (this.imageUrl) URL.revokeObjectURL(this.imageUrl);
    this.imageUrl = undefined;
    this.picture.removeAttribute("src");
    this.picture.hidden = true;
    this.maskEditor.root.hidden = true;
    this.maskChatPanel.hidden = true;
    this.maskEditor.root.classList.remove("chat-open");
    this.maskChatProject = undefined;
    this.maskChatMask = undefined;
    this.maskChatContextId = undefined;
    this.maskChatBase = undefined;
    this.maskChatBaseLabels = {};
    if (this.maskChatBaseUrl) URL.revokeObjectURL(this.maskChatBaseUrl);
    this.maskChatBaseUrl = undefined;
    this.maskChatApply = undefined;
    this.maskChatRenderKey = "";
    this.partLabels.hidden = true;
  }

  async show(title: string, kind: NodeKind, values: NodeValues, result: NodeOutput | undefined, description: string, strict = false,
    editMask?: (file: File, labels: Record<string, string>, source?: "chat") => void,
    pickPart?: (project: string, name: string) => boolean,
    onViewChange?: (changes: NodeValues) => void): Promise<void> {
    const version = ++this.version;
    this.studio.hidden = true;
    this.title.textContent = title;
    this.status.textContent = description;
    this.clearImage();
    this.viewport.hidden = this.tools.hidden = true;
    if (!this.dialog.open) this.dialog.showModal();
    if (!result) return;
    if (result.port === "image") {
      if (kind === "imageMask" && result.mask && editMask) {
        try {
          await this.maskEditor.load(result.mask, result.maskLabels, editMask, () => this.version === version);
          if (this.version !== version) return;
          this.maskChatProject = result.project;
          this.maskChatMask = result.mask;
          this.maskChatLabels = result.maskLabels ?? {};
          this.maskChatContextId = result.maskChatContextId;
          this.maskChatBase = result.maskChatBase;
          this.maskChatBaseLabels = result.maskChatBaseLabels ?? {};
          this.maskChatBaseUrl = this.maskChatBase ? URL.createObjectURL(this.maskChatBase) : undefined;
          this.maskChatContext.textContent = Object.keys(this.maskChatLabels).length
            ? `当前 Mask 标签：${Object.keys(this.maskChatLabels).join("、")}。后续对话以当前 Mask 为准。`
            : "后续对话以当前 Mask 图像为准。";
          this.maskChatApply = editMask;
          this.maskEditor.chat.hidden = !result.project;
          return;
        } catch (error) {
          if (this.version !== version) return;
          this.status.textContent = `Mask 编辑器加载失败：${error instanceof Error ? error.message : String(error)}`;
        }
      }
      this.imageUrl = URL.createObjectURL(kind === "imageMask" ? result.mask ?? result.image : result.image);
      this.showImage(this.imageUrl);
      return;
    }

    try {
      if ("model" in result) {
        this.imageUrl = URL.createObjectURL(result.model);
        this.status.textContent = result.report ?? result.model.name;
        this.viewport.hidden = false;
        const viewer = this.viewer ??= new Viewer(this.viewport);
        viewer.onSelect = () => {};
        await viewer.load(this.imageUrl);
        return;
      }
      const snap = await getProject(result.project);
      if (version !== this.version) return;
      const round = snap.rounds.find(({ name }) => name === snap.active_round);
      const revision = round?.revisions.find(({ name }) => name === snap.active_revision);
      const active = revision ?? round;
      this.status.textContent = [description, snap.message, round?.name, revision?.name, active && `${active.parts.length} 个部件`].filter(Boolean).join(" · ");
      if (kind === "previewCurrentMask") {
        if (!round?.mask_image) throw new Error("此轮次没有分割 Mask");
        this.showImage(maskUrl(snap.id));
        return;
      }
      if (kind === "previewUv") {
        if (!active?.uv_render) throw new Error("此模型没有 UV 图，请先运行智能 UV");
        this.showImage(uvPreviewUrl(snap.id));
        return;
      }
      if (result.port === "mask") {
        this.showImage(maskCandidateUrl(snap.id, result.candidate));
        return;
      }
      const url = active?.textured_glb ? texturedModelUrl(snap.id) : modelUrl(snap.id);
      this.viewport.hidden = false;
      const viewer = this.viewer ??= new Viewer(this.viewport);
      viewer.onSelect = () => {};
      viewer.onExplodeChanged = (value) => this.syncExplode(value);
      await viewer.load(url);
      if (version !== this.version) return;
      this.displayedProject = snap.id;
      this.viewport.dispatchEvent(new Event("viewer-ready"));
      const explode = kind === "preview" ? Number(values.explode) : 0;
      viewer.setExplode(Number.isFinite(explode) ? Math.max(0, Math.min(100, explode)) / 100 : 0);
      this.syncExplode(viewer.explode);
      viewer.setGridVisible(kind === "preview" && values.grid === "true");
      viewer.setWireframe(kind === "preview" && values.wireframe === "true");
      viewer.onSelect = () => {};
      const selection = (values.parts ?? values.part ?? "").split(/[,，]/).flatMap(value => {
        try {
          return resolveParts(snap, value);
        } catch {
          return [];
        }
      });
      viewer.setSelection(selection);
      viewer.setIsolation(kind === "preview" && values.isolate === "true");
      this.partLabels.replaceChildren();
      if (round && result.port === "model") {
        const labels = new Map(partOptions(snap).map(({ name, label }) => [name, label]));
        const chips = viewer.parts.map(({ name }, index) => {
          const chip = this.button(labels.get(name) ?? `部件 ${index + 1}`, () => {
            if (!pickPart?.(snap.id, name)) viewer.select(name, true);
          });
          chip.title = name;
          this.partLabels.append(chip);
          return { name, chip };
        });
        viewer.onSelect = () => {
          for (const { name, chip } of chips) chip.setAttribute("aria-pressed", String(viewer.selection.has(name)));
          this.syncToolState();
          this.changeView?.({ parts: [...viewer.selection].join(","), isolate: String(viewer.isIsolated) });
        };
        viewer.onSelect();
        this.partLabels.hidden = !chips.length;
      } else {
        viewer.onSelect = () => {};
      }
      this.hdri.checked = kind !== "preview" || values.hdri !== "false";
      viewer.setHdriEnabled(this.hdri.checked);
      for (const [key, input] of this.lighting) {
        input.value = kind === "preview" && values[key]?.trim() ? values[key] : key === "rotation" ? "0" : "100";
        input.dispatchEvent(new Event("input"));
      }
      this.syncToolState();
      this.changeView = onViewChange;
      this.tools.hidden = false;
    } catch (error) {
      if (version === this.version) this.status.textContent = error instanceof Error ? error.message : String(error);
      if (strict) throw error;
    }
  }

  private async sendMaskChat(message = this.maskChatInput.value.trim(), retry = false): Promise<void> {
    const project = this.maskChatProject;
    const mask = this.maskChatMask;
    const version = this.version;
    if (!project || !mask || !message || this.maskChatSend.disabled) return;
    this.maskChatSend.disabled = true;
    this.maskChatStatus.textContent = "正在提交 Mask 修改…";
    try {
      await maskChatImage(project, mask, this.maskChatLabels, message, retry, this.maskChatContextId);
      if (this.version !== version) return;
      this.maskChatInput.value = "";
      await this.pollMaskChat(project, version);
    } catch (error) {
      if (this.version === version) this.maskChatStatus.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      if (this.version === version) this.maskChatSend.disabled = false;
    }
  }

  private async pollMaskChat(project: string, version: number): Promise<void> {
    const poll = ++this.maskChatPoll;
    try {
      while (this.version === version && !this.maskChatPanel.hidden && poll === this.maskChatPoll) {
        const snap = await getProject(project);
        if (this.version !== version || this.maskChatPanel.hidden || poll !== this.maskChatPoll) return;
        this.renderMaskChat(snap, version);
        if (snap.status !== "running") return;
        await new Promise<void>(resolve => setTimeout(resolve, 1000));
      }
    } catch (error) {
      if (this.version === version) this.maskChatStatus.textContent = error instanceof Error ? error.message : String(error);
    }
  }

  private renderMaskChat(snap: ProjectSnapshot, version: number): void {
    const running = snap.status === "running";
    const messages = (snap.mask_chat?.messages ?? []).filter(message =>
      !this.maskChatContextId || message.context_id === this.maskChatContextId);
    this.maskChatSend.disabled = running;
    this.maskChatStatus.textContent = running
      ? `${snap.message} · ${snap.progress}%`
      : snap.status === "failed" && messages.some(message => message.role === "error")
        ? snap.error ?? "Mask 修改失败" : "";
    const key = JSON.stringify([this.maskChatContextId, messages]);
    if (key === this.maskChatRenderKey) {
      for (const button of this.maskChatMessages.querySelectorAll<HTMLButtonElement>("button[data-apply-mask]")) button.disabled = running;
      return;
    }
    this.maskChatRenderKey = key;
    this.maskChatMessages.replaceChildren();
    if (this.maskChatContextId && this.maskChatBaseUrl) {
      const base = document.createElement("div");
      base.className = "mask-msg assistant";
      const text = document.createElement("p");
      text.textContent = `合并后的 Mask · ${Object.keys(this.maskChatBaseLabels).join("、")}`;
      const image = document.createElement("img");
      image.src = this.maskChatBaseUrl;
      image.alt = "合并后的 Mask，当前对话的起点";
      base.append(text, image);
      this.maskChatMessages.append(base);
    }
    for (const message of messages) {
      const bubble = document.createElement("div");
      bubble.className = `mask-msg ${message.role}`;
      const text = document.createElement("p");
      text.textContent = message.text.replace("用此 Mask 重新分割", "用此 Mask 更新节点");
      bubble.append(text);
      if (message.candidate) {
        const image = document.createElement("img");
        image.src = maskCandidateUrl(snap.id, message.candidate);
        image.alt = `Mask 第 ${message.candidate} 版`;
        const apply = document.createElement("button");
        apply.type = "button";
        apply.className = "workflow-button workflow-primary";
        apply.dataset.applyMask = "";
        apply.textContent = "用此 Mask 更新节点";
        apply.disabled = running;
        apply.addEventListener("click", async () => {
          apply.disabled = true;
          try {
            const mask = await readMaskCandidate(snap.id, message.candidate!);
            if (this.version === version) this.maskChatApply?.(mask, message.label_colors ?? {}, "chat");
          } catch (error) {
            if (this.version === version) this.maskChatStatus.textContent = error instanceof Error ? error.message : String(error);
            apply.disabled = false;
          }
        });
        bubble.append(image, apply);
      }
      if (message.role === "error" && message.retry) {
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "workflow-button";
        retry.textContent = "重试";
        retry.addEventListener("click", () => void this.sendMaskChat(message.retry, true));
        bubble.append(retry);
      }
      this.maskChatMessages.append(bubble);
    }
    this.maskChatMessages.scrollTop = this.maskChatMessages.scrollHeight;
  }

  setPartSelection(project: string, names: Iterable<string>, isolate: boolean): void {
    if (this.displayedProject !== project || !this.viewer) return;
    this.viewer.setSelection(names);
    this.viewer.setIsolation(isolate);
    this.syncToolState();
  }

  applyViewAction(project: string, command: CanvasAction): string {
    const viewer = this.viewer;
    if (!viewer || this.displayedProject !== project) throw new Error("卡片模型未就绪");
    let message: string;
    switch (command.action) {
      case "explode":
        viewer.setExplode(command.percent / 100);
        this.syncExplode(viewer.explode);
        message = `分离程度已设为 ${command.percent}%`;
        break;
      case "grid":
        viewer.setGridVisible(command.visible);
        message = command.visible ? "已显示辅助网格" : "已隐藏辅助网格";
        break;
      case "wireframe":
        viewer.setWireframe(command.visible);
        message = command.visible ? "已显示网格线" : "已隐藏网格线";
        break;
      case "select":
      case "isolate":
        if (command.names.some(name => !viewer.parts.some(part => part.name === name))) {
          throw new Error("当前卡片找不到指定部件");
        }
        viewer.setSelection(command.names);
        viewer.setIsolation(command.action === "isolate");
        message = command.action === "isolate" ? "已隔离指定部件" : "已选中指定部件";
        break;
      case "show_all":
        viewer.setIsolation(false);
        message = "已显示全部部件";
        break;
      case "reset":
        viewer.reset();
        message = "已重置视角";
        break;
      default:
        throw new Error("该指令不是预览操作");
    }
    this.syncToolState();
    return message;
  }

  async showDovetail(id: string, project?: string): Promise<void> {
    const version = ++this.version;
    this.title.textContent = "切割与燕尾榫";
    this.status.textContent = project ? "正在加载上游模型…" : "正在打开切割编辑器…";
    this.viewport.hidden = this.tools.hidden = true;
    this.clearImage();
    this.studio.hidden = false;
    if (!this.dialog.open) this.dialog.showModal();

    let editor = this.editors.get(id);
    if (editor && (editor.project !== project || editor.failed)) {
      this.removeDovetail(id);
      editor = undefined;
    }
    if (!editor) {
      const frame = document.createElement("iframe");
      frame.title = "划线切割与燕尾榫编辑器";
      const url = new URL(base + "dovetail/index.html", location.origin);
      url.searchParams.set("embed", "workflow");
      if (project) url.searchParams.set("project", project);
      const controller = new AbortController();
      const ready = new Promise<void>((resolve, reject) => {
        const timer = window.setTimeout(() => controller.abort("几何编辑器加载超时"), 60_000);
        controller.signal.addEventListener("abort", () => {
          window.clearTimeout(timer);
          reject(new Error(controller.signal.reason));
        }, { once: true });
        window.addEventListener("message", (event: MessageEvent) => {
          if (event.origin !== location.origin || event.source !== frame.contentWindow || event.data?.type !== "dovetail-ready") return;
          window.clearTimeout(timer);
          if (event.data.error) controller.abort(String(event.data.error));
          else {
            resolve();
            controller.abort();
          }
        }, { signal: controller.signal });
      });
      editor = { frame, project, ready, stop: () => controller.abort("编辑器已关闭") };
      this.editors.set(id, editor);
      frame.src = url.href;
      this.studio.append(frame);
    }
    for (const item of this.editors.values()) item.frame.hidden = item !== editor;
    try {
      await editor.ready;
      if (version === this.version) {
        this.status.textContent = project ? "上游模型已加载。在模型上拖动划线，切割后可添加燕尾榫。" : "可用圆柱试切，或导入本地模型。";
      }
    } catch (error) {
      editor.failed = true;
      if (version === this.version) this.status.textContent = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  removeDovetail(id: string): void {
    const editor = this.editors.get(id);
    if (!editor) return;
    editor.stop();
    editor.frame.remove();
    this.editors.delete(id);
  }

  private showImage(url: string): void {
    this.picture.src = url;
    this.picture.hidden = false;
  }
}
