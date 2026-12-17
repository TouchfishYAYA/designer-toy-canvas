import "./style.css";
import {
  completeProject,
  createProject,
  exportAndDownload,
  getProject,
  getSettings,
  instructCanvas,
  maskCandidateUrl,
  maskChat,
  maskUrl,
  mergeParts,
  modelUrl,
  recolorProject,
  resegmentProject,
  retryParts,
  superComplete,
  applySuperResult,
  superArtifactUrl,
  saveApiKey,
  saveOpenAISettings,
  saveProxy,
  saveDovetail,
  segmentWithMask,
  subscribeProject,
  smartUvProject,
  textureProject,
  texturedModelUrl,
  uvPreviewUrl,
  type CanvasAction,
  type PartInfo,
  type ProjectSnapshot,
  type SegmentRound,
  type SuperPlacement,
} from "./api";
import { Viewer } from "./Viewer";
import { WorkflowCanvas } from "./WorkflowCanvas";
import { resolveParts, type PreviewRequest } from "./workflowNodes";
import { MaskViewer } from "./MaskViewer";
import { editGeometry, type Edit } from "./dovetail/engine";
import { keySpec, keyVertices, KEY_TRIANGLES, type KeyParams } from "./dovetail/geometry";

const $ = <T extends HTMLElement = HTMLElement>(id: string): T =>
  document.getElementById(id) as T;

const viewer = new Viewer($("viewport"));
const maskViewer = new MaskViewer($("mask-viewport"), $("mask-view-status"));
maskViewer.onSelect = (names) => viewer.setSelection(names);
$("mask-view-clear").addEventListener("click", () => viewer.select(null));

const fileInput = $<HTMLInputElement>("file-input");
const dropzone = $("dropzone");
const dropPreview = $<HTMLImageElement>("drop-preview");
const maskFileInput = $<HTMLInputElement>("mask-file-input");
const maskDropzone = $("mask-dropzone");
const maskInputPreview = $<HTMLImageElement>("mask-input-preview");
const maskFileClear = $<HTMLButtonElement>("mask-file-clear");
const hintInput = $<HTMLInputElement>("hint-input");
const granularity = $<HTMLSelectElement>("granularity");
const granularityRow = $("granularity-row");
const maskModeHint = $("mask-mode-hint");
const faceLimit = $<HTMLInputElement>("face-limit");
const faceLimitHint = $("face-limit-hint");
const qualityToggle = $("quick-choices");
const initialTexture = $<HTMLInputElement>("initial-texture");
const initialTextureOptions = $("initial-texture-options");
const initialTextureQuality = $<HTMLSelectElement>("initial-texture-quality");
const initialTexturePbr = $<HTMLInputElement>("initial-texture-pbr");
const startBtn = $<HTMLButtonElement>("start-btn");
const creationSettings = $("creation-settings");
const maskUpload = $("mask-upload");
const uploadCard = $("upload-card");
const actionBar = $("action-bar");
const completeBtn = $<HTMLButtonElement>("complete-btn");
const finishBtn = $<HTMLButtonElement>("finish-btn");
const viewTools = $("view-tools");
const explodeSlider = $<HTMLInputElement>("explode");
const explodeVal = $("explode-val");
const recolorBtn = $<HTMLButtonElement>("recolor-btn");
const textureBtn = $<HTMLButtonElement>("texture-btn");
const smartUvBtn = $<HTMLButtonElement>("smart-uv-btn");
const uvPreviewBtn = $<HTMLButtonElement>("uv-preview-btn");
const gridBtn = $<HTMLButtonElement>("grid-btn");
const wireBtn = $<HTMLButtonElement>("wire-btn");
const lightingBtn = $<HTMLButtonElement>("lighting-btn");
const resetBtn = $<HTMLButtonElement>("reset-btn");
const resegmentBtn = $<HTMLButtonElement>("resegment-btn");
const exportBtn = $<HTMLButtonElement>("export-btn");
const phaseCopy = $("phase-copy");
const labelsBar = $("labels-bar");
const labelChips = $("label-chips");
const maskThumb = $<HTMLImageElement>("mask-thumb");
const partCard = $("part-card");
const partName = $("part-name");
const partMeta = $("part-meta");
const partSwatch = $("part-swatch");
const isolateBtn = $<HTMLButtonElement>("isolate-btn");
const mergeBtn = $<HTMLButtonElement>("merge-btn");
const retryBtn = $<HTMLButtonElement>("retry-btn");
const superBtn = $<HTMLButtonElement>("super-complete-btn");
const superHistory = document.createElement("button");
superHistory.className = "ghost small";
superHistory.textContent = "超级补全结果";
superHistory.hidden = true;
actionBar.appendChild(superHistory);
let superSubmitting = false;
const progressOverlay = $("progress-overlay");
const progressFill = $("progress-fill");
const progressMessage = $("progress-message");
const progressError = $("progress-error");
const progressAction = $<HTMLButtonElement>("progress-action");

let projectId: string | null = null;
let snapshot: ProjectSnapshot | null = null;
let unsubscribe: (() => void) | null = null;
let sourceFile: File | null = null;
let maskFile: File | null = null;
let loadedKey: string | null = null;
let loadingModel: Promise<unknown> | null = null;
let mergesKey: string | null = null;
let merging = false;
let recolorNonce = 0;
let renderedLabels = "";
const chipParts = new Map<HTMLButtonElement, string[]>();
let hasKey = false;
let hasOpenAI = false;
let dovetailBusy = false;
const rightPanels = $("right-panels");
const keyPanel = $("key-panel");
const cutButton = $<HTMLButtonElement>("dovetail-cut-btn");
const keyButton = $<HTMLButtonElement>("dovetail-key-btn");

function selectedCut() {
  const round = snapshot ? activeRound(snapshot) : null;
  return round?.revisions.find(rev => rev.name === snapshot?.active_revision)?.dovetail_cuts?.find(cut =>
    !cut.keyed && viewer.selection.size === 2 && viewer.selection.has(cut.a) && viewer.selection.has(cut.b));
}

function closeKeyPanel(): void {
  keyPanel.hidden = true;
  viewer.showKeyPreview(null);
  explodeSlider.disabled = dovetailBusy;
}

function cancelCut(): void {
  viewer.endCut();
  $("cut-guide").hidden = !dovetailBusy;
  updateDovetailButtons();
}

function updateDovetailButtons(): void {
  const round = snapshot ? activeRound(snapshot) : null;
  const unavailable = !round || snapshot?.status === "running" || Boolean(loadingModel);
  const cut = selectedCut();
  rightPanels.hidden = !round || viewer.selection.size === 0;
  if (viewer.cuttingPart && (unavailable || viewer.selection.size !== 1 || !viewer.selection.has(viewer.cuttingPart))) {
    viewer.endCut(); $("cut-guide").hidden = !dovetailBusy;
  }
  if (!keyPanel.hidden && (unavailable || !cut) && !dovetailBusy) closeKeyPanel();
  const busy = unavailable || dovetailBusy;
  cutButton.disabled = busy || viewer.selection.size !== 1;
  cutButton.classList.toggle("active", Boolean(viewer.cuttingPart));
  cutButton.textContent = viewer.cuttingPart ? "取消切割" : "切割";
  keyButton.disabled = busy || !cut;
  keyButton.classList.toggle("active", !keyPanel.hidden);
  keyButton.setAttribute("aria-expanded", String(!keyPanel.hidden));
  $("dovetail-hint").hidden = !keyPanel.hidden || !$("cut-guide").hidden;
  $<HTMLButtonElement>("key-close").disabled = dovetailBusy;
  $<HTMLFieldSetElement>("key-fields").disabled = dovetailBusy;
  let validKey = false;
  if (!keyPanel.hidden && cut) {
    try { keySpec(cut, keyParams()); validKey = true; } catch { /* Keep invalid input disabled. */ }
  }
  $<HTMLButtonElement>("key-apply").disabled = busy || !validKey;
  explodeSlider.disabled = dovetailBusy || !keyPanel.hidden || Boolean(viewer.cuttingPart);
}

function keyParams(): KeyParams {
  const value = (name: string) => $<HTMLInputElement>(`key-${name}`).valueAsNumber;
  return { scale: value("scale"), height: value("height"), taper: value("taper"), gap: value("gap") / 100,
    x: value("x"), y: value("y"), flip: $<HTMLInputElement>("key-flip").checked };
}

function updateKeyPreview(): void {
  const cut = selectedCut();
  if (keyPanel.hidden || !cut || dovetailBusy) return;
  try {
    const spec = keySpec(cut, keyParams());
    viewer.showKeyPreview(keyVertices(spec), KEY_TRIANGLES);
    $("key-note").textContent = "应用后保存为项目新版本。";
    $("key-note").classList.remove("error");
    $<HTMLButtonElement>("key-apply").disabled = false;
  } catch (error) {
    viewer.showKeyPreview(null);
    $("key-note").textContent = error instanceof Error ? error.message : String(error);
    $("key-note").classList.add("error");
    $<HTMLButtonElement>("key-apply").disabled = true;
  }
}

async function runDovetail(edit: Edit): Promise<void> {
  if (!snapshot || dovetailBusy || snapshot.status === "running") return;
  const base = snapshot, names = [...viewer.selection];
  const meshes = viewer.selectedGeometry();
  if (edit.type === "cut" ? names.length !== 1 : !selectedCut()) return;
  const pair = selectedCut();
  dovetailBusy = true;
  viewer.endCut(); viewer.showKeyPreview(null); viewer.interactionLocked = true;
  for (const id of ["action-bar", "labels-bar", "part-card", "mask-view-panel"]) $(id).inert = true;
  $("cut-guide").hidden = false;
  $("cut-cancel").hidden = true;
  $("cut-guide-text").textContent = edit.type === "cut" ? "正在检查网格、封闭开口并切割…" : "正在生成凸榫与凹槽…";
  updateDovetailButtons();
  let failureMessage = "";
  try {
    const result = await editGeometry(meshes, pair ? [pair] : [], edit);
    $("cut-guide-text").textContent = "正在保存新版本…";
    const saved = await saveDovetail(base, names, result.meshes, result.cuts);
    closeKeyPanel();
    if (projectId === base.id) {
      await renderState(saved);
      viewer.setSelection(result.meshes.map(mesh => mesh.name));
    }
    const repairNote = result.repairedHoles ? `已自动封闭 ${result.repairedHoles} 处开口。` : "";
    toast(repairNote + (edit.type === "cut" ? "已切成两块，可点击「增加 Key」设置燕尾榫" : "燕尾榫已保存，可拖动分离滑块查看"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failureMessage = message;
    toast(message);
  } finally {
    dovetailBusy = false; viewer.interactionLocked = false;
    for (const id of ["action-bar", "labels-bar", "part-card", "mask-view-panel"]) $(id).inert = false;
    $("cut-guide").hidden = true; $("cut-cancel").hidden = false;
    renderPartCard();
    if (!keyPanel.hidden) updateKeyPreview();
    if (!keyPanel.hidden && failureMessage) {
      $("key-note").textContent = failureMessage; $("key-note").classList.add("error");
    }
  }
}

viewer.onCutPlane = (normal, origin, tangent) => void runDovetail({ type: "cut", normal, origin, tangent });
viewer.onCutError = toast;
cutButton.addEventListener("click", () => {
  if (viewer.cuttingPart) { cancelCut(); return; }
  const name = [...viewer.selection][0];
  if (!name || dovetailBusy) return;
  closeKeyPanel();
  for (const pop of document.querySelectorAll<HTMLElement>(".pop")) pop.hidden = true;
  viewer.beginCut(name);
  $("cut-guide-text").textContent = "在模型上拖线切割 · 右键调整视角 · Esc 取消";
  $("cut-guide").hidden = false;
  explodeSlider.value = "0"; explodeVal.textContent = "0%";
  updateDovetailButtons();
});
$("cut-cancel").addEventListener("click", cancelCut);
keyButton.addEventListener("click", () => {
  if (!selectedCut() || dovetailBusy) return;
  if (!keyPanel.hidden) {
    closeKeyPanel();
    renderPartCard();
    return;
  }
  cancelCut();
  for (const pop of document.querySelectorAll<HTMLElement>(".pop")) pop.hidden = true;
  viewer.setExplode(0); explodeSlider.value = "0"; explodeVal.textContent = "0%";
  keyPanel.hidden = false;
  updateDovetailButtons(); updateKeyPreview();
});
$("key-close").addEventListener("click", () => {
  closeKeyPanel();
  renderPartCard();
  keyButton.focus();
});
$("key-fields").addEventListener("input", updateKeyPreview);
$("key-apply").addEventListener("click", () => void runDovetail({ type: "key", params: keyParams() }));
window.addEventListener("keydown", event => {
  if (event.key === "Escape" && !dovetailBusy) { cancelCut(); closeKeyPanel(); renderPartCard(); }
});

type WorkbenchPhase = "create" | "forging" | "explore" | "finish";

function derivePhase(snap: ProjectSnapshot | null): WorkbenchPhase {
  if (!snap) return "create";
  if (snap.status === "running" && !snap.active_round) return "forging";
  if (snap.active_revision) return "finish";
  return snap.active_round ? "explore" : "create";
}

function renderPhase(phase: WorkbenchPhase): void {
  document.documentElement.dataset.phase = phase;
  const nodePhase = phase === "forging" ? "create" : phase;
  for (const node of document.querySelectorAll<HTMLElement>("[data-phase-node]")) {
    const order = ["create", "explore", "finish"];
    const index = order.indexOf(node.dataset.phaseNode ?? "");
    const activeIndex = order.indexOf(nodePhase);
    node.classList.toggle("active", node.dataset.phaseNode === nodePhase);
    node.classList.toggle("done", index < activeIndex);
  }
  phaseCopy.textContent = {
    create: "投一张图，拆出你的模型",
    forging: "正在把灵感铸造成模型",
    explore: "拖动模型，查看每一个部件",
    finish: "你的资产已准备就绪",
  }[phase];
}

function toast(message: string): void {
  progressError.textContent = message;
  progressError.hidden = false;
  progressOverlay.hidden = false;
  progressOverlay.classList.add("pill");
  setTimeout(() => {
    if (snapshot?.status !== "running") {
      progressOverlay.hidden = true;
      progressOverlay.classList.remove("pill");
    }
    progressError.hidden = true;
  }, 4200);
}

function toggleActionPop(target: HTMLElement): void {
  const shouldOpen = target.hidden;
  for (const pop of document.querySelectorAll<HTMLElement>(".pop")) pop.hidden = true;
  target.hidden = !shouldOpen;
  agentBtn.setAttribute("aria-expanded", String(!agentPop.hidden));
}

const refinePop = $("refine-pop");
const viewPop = $("view-pop");
const agentPop = $("canvas-agent-pop");
const agentBtn = $<HTMLButtonElement>("canvas-agent-btn");
const agentInput = $<HTMLInputElement>("canvas-agent-input");
const agentSend = $<HTMLButtonElement>("canvas-agent-send");
const agentStatus = $("canvas-agent-status");

$<HTMLButtonElement>("refine-btn").addEventListener("click", () => {
  toggleActionPop(refinePop);
});
$<HTMLButtonElement>("view-btn").addEventListener("click", () => {
  toggleActionPop(viewPop);
});
agentBtn.addEventListener("click", () => {
  toggleActionPop(agentPop);
  if (!agentPop.hidden) agentInput.focus();
});

async function perform(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error));
  }
}

// ---------------- 状态渲染 ----------------

function activeRound(snap: ProjectSnapshot): SegmentRound | null {
  return snap.rounds.find((round) => round.name === snap.active_round) ?? null;
}

function currentParts(snap: ProjectSnapshot): PartInfo[] {
  const round = activeRound(snap);
  if (!round) return [];
  const revision = round.revisions.find((rev) => rev.name === snap.active_revision);
  const parts = revision?.parts ?? round.parts;
  if (!round.part_merges?.length) return parts;

  const grouped = new Set(round.part_merges.flatMap((group) => group.part_names));
  const groupNames = new Set(round.part_merges.map(group => group.name));
  const visible = parts.filter((part) => !grouped.has(part.name) && !groupNames.has(part.name));
  const viewerParts = new Map(viewer.parts.map(({ name, mesh }) => [name, mesh.geometry]));
  for (const { name, color } of round.part_merges) {
    const geometry = viewerParts.get(name);
    if (!geometry) continue;
    const vertices = geometry.getAttribute("position").count;
    visible.push({ name, color: color ?? null, vertices, faces: (geometry.index?.count ?? vertices) / 3 });
  }
  return visible;
}

function canvasPartLabels(round: SegmentRound): Map<string, string> {
  const partNames = new Set(viewer.parts.map((part) => part.name));
  const aliases = new Map(Object.entries(round.part_labels ?? {}));
  const labels = (round.prompt ?? "")
    .split(",")
    .map((label) => label.trim())
    .filter(Boolean);
  const labelByNodeName = new Map(labels.map((label) => [label.replace(/\s+/g, "_"), label]));
  const originalLabel = (name: string): string => {
    const cutName = /^(.*)__cut_\d+_([AB])$/.exec(name);
    if (cutName) return `${originalLabel(cutName[1])} · ${cutName[2]}`;
    const numbered = /^tripo_part_(\d+)$/.exec(name);
    return aliases.get(name) ?? labelByNodeName.get(name) ?? (numbered ? `部件 ${Number(numbered[1]) + 1}` : name);
  };
  const mergedLabels = new Map(round.part_merges?.map(({ name, label, part_names }) => [
    name, label ?? [...new Set(part_names.map(originalLabel))].join(" and "),
  ]));
  const labelsByPart = new Map<string, string>();
  for (const label of labels) {
    for (const name of partNames) {
      if (aliases.get(name) === label || name === label || name === label.replace(/\s+/g, "_")) {
        labelsByPart.set(name, label);
      }
    }
  }
  for (const name of [...partNames].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))) {
    if (labelsByPart.has(name)) continue;
    labelsByPart.set(name, mergedLabels.get(name) ?? originalLabel(name));
  }
  return labelsByPart;
}

function renderLabels(snap: ProjectSnapshot): void {
  const round = activeRound(snap);
  const showMask = Boolean(round?.mask_image);
  $("mask-view-panel").hidden = !showMask;
  $("app").classList.toggle("has-mask-view", showMask);
  const grouped = new Set(round?.part_merges?.flatMap((group) => group.part_names));
  const maskParts = (round?.parts ?? []).filter((part) => !grouped.has(part.name));
  const revision = round?.revisions.find(rev => rev.name === snap.active_revision);
  for (const [name, source] of Object.entries(revision?.dovetail_sources ?? {})) {
    if (maskParts.some(part => part.name === name)) continue;
    const color = round?.parts.find(part => part.name === source)?.color
      ?? round?.part_merges?.find(group => group.name === source)?.color ?? null;
    maskParts.push({ name, color, vertices: 0, faces: 0 });
  }
  for (const group of round?.part_merges ?? []) {
    const sourceColor = group.part_names.map((name) => round?.parts.find((part) => part.name === name)?.color).find(Boolean);
    maskParts.push({ name: group.name, color: group.color ?? sourceColor ?? null, vertices: 0, faces: 0 });
  }
  const availableNames = new Set(viewer.parts.map((part) => part.name));
  const selectableParts = maskParts.filter((part) => availableNames.has(part.name));
  const maskKey = JSON.stringify([snap.id, round?.name, round?.mask_image, selectableParts]);
  void maskViewer.load(showMask ? maskUrl(snap.id) : null, maskKey, selectableParts);
  maskViewer.setSelection(viewer.selection);
  if (!round) {
    labelsBar.hidden = true;
    return;
  }
  labelsBar.hidden = false;
  maskThumb.src = round.mask_image && projectId ? maskUrl(projectId) : "";
  ($("mask-thumb-btn") as HTMLButtonElement).hidden = !round.mask_image;
  const partsByLabel = new Map<string, string[]>();
  for (const [name, label] of canvasPartLabels(round)) {
    const names = partsByLabel.get(label);
    if (names) names.push(name);
    else partsByLabel.set(label, [name]);
  }

  const key = JSON.stringify([...partsByLabel]);
  if (key === renderedLabels) return;
  renderedLabels = key;
  labelChips.replaceChildren();
  chipParts.clear();
  for (const [label, names] of partsByLabel) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "label-chip";
    chip.textContent = label;
    chipParts.set(chip, names);
    updateChipSelection(chip, names);
    chip.addEventListener("click", (event) => {
      const additive = event.ctrlKey || event.shiftKey;
      const allSelected = names.every((name) => viewer.selection.has(name));
      if (!additive) {
        viewer.setSelection(allSelected && viewer.selection.size === names.length ? [] : names);
        return;
      }
      const selection = new Set(viewer.selection);
      for (const name of names) {
        if (allSelected) selection.delete(name);
        else selection.add(name);
      }
      viewer.setSelection(selection);
    });
    labelChips.appendChild(chip);
  }
}

function updateChipSelection(chip: HTMLButtonElement, names: string[]): void {
  const count = names.filter((name) => viewer.selection.has(name)).length;
  chip.setAttribute("aria-pressed", count === names.length ? "true" : count ? "mixed" : "false");
}

function renderPartCard(): void {
  updateDovetailButtons();
  const count = viewer.selection.size;
  if (!snapshot || !count) {
    partCard.hidden = true;
    return;
  }
  partCard.hidden = false;
  const parts = currentParts(snapshot).filter((part) => viewer.selection.has(part.name));
  const vertices = parts.reduce((total, part) => total + part.vertices, 0);
  const faces = parts.reduce((total, part) => total + part.faces, 0);
  partMeta.textContent = parts.length === count ? `${vertices.toLocaleString()} 顶点 · ${faces.toLocaleString()} 面` : "";
  partSwatch.hidden = count > 1;
  const chip = [...chipParts].find(([, names]) => names.length === count && names.every((name) => viewer.selection.has(name)))?.[0];
  if (count > 1) {
    partName.textContent = chip ? `${chip.textContent} · ${count} 个网格` : `已选 ${count} 个部件`;
  } else {
    const name = viewer.selection.values().next().value;
    partName.textContent = labelChips.querySelector('[aria-pressed="true"], [aria-pressed="mixed"]')?.textContent ?? name ?? "";
    const color = parts[0]?.color;
    partSwatch.style.background = color
      ? `rgb(${color[0]}, ${color[1]}, ${color[2]})`
      : viewer.parts.find((part) => part.name === name)?.vertexColorCss ?? "rgb(128, 128, 128)";
  }
  // Tripo 允许直接对 mesh/segment 结果指定部件补全，无需先整体补全。
  retryBtn.hidden = count !== 1 || !snapshot.active_round;
  retryBtn.disabled = snapshot.status === "running" || parts.length !== count;
  const edited = activeRound(snapshot)?.revisions.find(rev => rev.name === snapshot?.active_revision)?.dovetail_sources ?? {};
  if ([...viewer.selection].some(name => name in edited)) {
    retryBtn.disabled = true;
    retryBtn.title = "切割后的部件不属于原 Tripo 补全任务，请使用切割面板继续编辑";
  } else retryBtn.title = "";
  retryBtn.textContent = snapshot.active_revision
    ? "重补此部件"
    : "补全此部件";
  mergeBtn.hidden = count < 2;
  superBtn.hidden = true;
  superBtn.disabled = superSubmitting || snapshot.status === "running" || parts.length !== count || !activeRound(snapshot)?.mask_image;
  mergeBtn.disabled = merging || snapshot.status === "running" || parts.length !== count;
  isolateBtn.textContent = viewer.isIsolated ? "退出隔离" : "隔离查看";
}

viewer.onSelect = () => {
  maskViewer.setSelection(viewer.selection);
  for (const [chip, names] of chipParts) updateChipSelection(chip, names);
  renderPartCard();
  updateKeyPreview();
  if (!exportPop.hidden) syncExportNote();
};

viewer.onExplodeChanged = (t) => {
  explodeSlider.value = String(Math.round(t * 100));
  explodeVal.textContent = `${Math.round(t * 100)}%`;
};

function friendlyFailure(raw: string | null | undefined): {
  title: string;
  detail: string;
  action: "network" | "dismiss" | null;
  actionLabel: string;
} {
  const text = (raw ?? "未知错误").trim();
  if (/ConnectTimeout|ConnectError|无法连接 Tripo|主域名不可达/i.test(text)) {
    return {
      title: "连不上 Tripo",
      detail: "网络到 Tripo 不通。打开代理或填写本机代理地址后再试。",
      action: "network",
      actionLabel: "检查网络",
    };
  }
  if (/Invalid API key|密钥/i.test(text)) {
    return {
      title: "API Key 无效",
      detail: "请在左上角重新填写对应站点的 Tripo Key。",
      action: "network",
      actionLabel: "更新密钥",
    };
  }
  // 只保留首句，避免长异常盖住视口。
  const short = text.split(/[（(]/)[0].trim().slice(0, 120) || "任务失败";
  return { title: "任务失败", detail: short, action: "dismiss", actionLabel: "知道了" };
}

function renderProgress(snap: ProjectSnapshot): void {
  // 已有可看的模型时收成小胶囊，避免全屏遮罩把工作台压暗。
  const compact = Boolean(snap.active_round || snap.status === "failed");
  if (snap.status === "running") {
    progressOverlay.hidden = false;
    progressOverlay.classList.toggle("pill", compact);
    progressFill.style.width = `${snap.progress}%`;
    const stageLabel: Record<string, string> = {
      upload: "正在读取灵感",
      generate: "正在铸造形体",
      segment: "正在解锁部件",
      mask: "正在绘制拆分图",
      complete: "正在补全模型",
      texture: "正在赋予材质",
      uv: "正在重展 UV",
    };
    progressMessage.textContent = `${stageLabel[snap.stage] ?? snap.message ?? "处理中"} · ${snap.progress}%`;
    progressError.hidden = true;
    progressAction.hidden = true;
  } else if (snap.status === "failed") {
    // Mask 失败已在对话流里给出错误气泡与重试，不再重复弹全局提示。
    const inChat = snap.mask_chat?.messages?.some((m) => m.role === "error");
    progressOverlay.hidden = Boolean(inChat && compact);
    progressOverlay.classList.toggle("pill", compact);
    const fail = friendlyFailure(snap.error);
    progressMessage.textContent = fail.title;
    progressError.textContent = fail.detail;
    progressError.hidden = false;
    if (fail.action) {
      progressAction.hidden = false;
      progressAction.textContent = fail.actionLabel;
      progressAction.onclick = () => {
        progressOverlay.hidden = true;
        if (fail.action === "network") openSettings();
      };
    } else {
      progressAction.hidden = true;
    }
  } else {
    progressOverlay.hidden = true;
    progressAction.hidden = true;
  }
}

async function renderState(snap: ProjectSnapshot): Promise<void> {
  snapshot = snap;
  uploadCard.hidden = true;
  const phase = derivePhase(snap);
  renderPhase(phase);
  renderProgress(snap);
  renderMaskChat(snap);
  renderSuperResults(snap);

  const completed = Boolean(snap.active_revision);
  // 分割完成即可导出，未补全的部件切口仍敞开。
  exportBtn.disabled = !snap.active_round;
  exportBtn.hidden = !snap.active_round;

  // 还没有任何分割成果时只留进度/错误提示；已有成果则即使本轮失败也照常展示模型。
  if (!snap.active_round) {
    uploadCard.hidden = snap.status !== "failed" && snap.status !== "cancelled";
    actionBar.hidden = true;
    updateDovetailButtons();
    renderLabels(snap);
    if (snap.generation && snap.status === "success") {
      const key = `${snap.id}:base`;
      if (loadedKey !== key) {
        loadedKey = key;
        loadingModel = viewer.load(modelUrl(snap.id));
      }
      const model = loadingModel;
      if (model) {
        try {
          await model;
        } catch (error) {
          if (loadedKey === key) loadedKey = null;
          toast(error instanceof Error ? error.message : String(error));
        } finally {
          if (loadingModel === model) loadingModel = null;
        }
      }
    }
    return;
  }

  const round = activeRound(snap);
  const revision = round?.revisions.find((rev) => rev.name === snap.active_revision);
  // 补全后看修订的贴图；未补全时看分割轮次自身的贴图
  const textured = Boolean(revision ? revision.textured_glb : round?.textured_glb);
  const modelKey = completed
    ? `rev:${snap.active_round}:${snap.active_revision}:${recolorNonce}:${textured ? "tex" : ""}`
    : `round:${snap.active_round}:${textured ? "tex" : ""}`;
  const activeModelKey = `${snap.id}:${modelKey}`;
  const key = `${activeModelKey}:${JSON.stringify(round?.part_merges ?? [])}`;
  if (key !== loadedKey && projectId) {
    const preserveView = activeModelKey === mergesKey || (["super", "dovetail"].includes(revision?.completion_mode ?? "") && mergesKey?.startsWith(`${snap.id}:`) === true);
    // A placed result is previewed assembled; do not retain exploded offsets on apply.
    if (revision?.completion_mode === "super" && activeModelKey !== mergesKey) {
      viewer.setExplode(0);
      explodeSlider.value = "0";
      explodeVal.textContent = "0%";
    }
    loadedKey = key;
    mergesKey = activeModelKey;
    viewer.select(null);
    labelsBar.hidden = true;
    // 已生成贴图时展示贴图模型，否则展示顶点色装配结果
    loadingModel = viewer.load(
      textured ? texturedModelUrl(projectId) : modelUrl(projectId),
      preserveView,
    );
  }
  const model = loadingModel;
  if (model) {
    try {
      await model;
    } catch (error) {
      if (snapshot !== snap) return;
      loadedKey = null;
      toast(error instanceof Error ? error.message : String(error));
      return;
    } finally {
      if (loadingModel === model) loadingModel = null;
    }
    if (snapshot !== snap) return;
  }

  renderLabels(snap);
  const busy = snap.status === "running";
  updateDovetailButtons();
  actionBar.hidden = false;
  completeBtn.hidden = completed;
  completeBtn.disabled = busy;
  finishBtn.hidden = !completed;
  finishBtn.disabled = busy;
  viewTools.hidden = false;
  recolorBtn.hidden = !completed || textured; // 贴图视图下顶点色不可见，隐藏换色
  textureBtn.hidden = false; // 分割完成即可贴图，不必等补全
  textureBtn.disabled = busy;
  textureBtn.textContent = textured ? "重新贴图" : "生成贴图";
  const uvTarget = revision ?? round;
  const hasUv = Boolean(uvTarget?.smart_uv_glb);
  const hasUvPreview = Boolean(uvTarget?.uv_render);
  smartUvBtn.hidden = false;
  smartUvBtn.disabled = busy;
  smartUvBtn.textContent = hasUv ? "重新展 UV" : "智能 UV";
  uvPreviewBtn.hidden = !hasUvPreview;
  uvPreviewBtn.disabled = busy;
  resegmentBtn.disabled = busy;
  maskChatBtn.disabled = busy;
  renderPartCard();
}

function receiveSnapshot(snap: ProjectSnapshot): void {
  if (snap.id !== projectId) return;
  void renderState(snap);
}

function openProject(id: string): void {
  projectId = id;
  if (!agentPop.hidden) toggleActionPop(agentPop);
  agentStatus.textContent = "";
  history.replaceState(null, "", `?project=${encodeURIComponent(id)}`);
  maskChatKey = "";
  maskChatMsgs.innerHTML = "";
  maskChatPanel.hidden = true;
  unsubscribe?.();
  unsubscribe = subscribeProject(id, receiveSnapshot, () => {
    progressMessage.textContent = "状态连接正在重连…";
  });
}

// ---------------- 上传与开始 ----------------

function syncUploadMode(): void {
  startBtn.disabled = !sourceFile;
  const guided = Boolean(maskFile);
  hintInput.hidden = guided;
  hintInput.disabled = guided;
  granularityRow.hidden = guided;
  granularity.disabled = guided;
  maskModeHint.hidden = !guided;
  $("creation-flow-hint").textContent = guided
    ? "根据原图建模，再按你提供的分割图拆分部件。"
    : "先用 OpenAI 从原图生成 Mask，再交给 Tripo 拆分模型。";
  maskFileClear.hidden = !guided;
  startBtn.textContent = guided ? "按分割图开始创造" : "开始创造";
}

fileInput.addEventListener("change", () => {
  sourceFile = fileInput.files?.[0] ?? null;
  if (sourceFile) {
    dropPreview.src = URL.createObjectURL(sourceFile);
    dropPreview.hidden = false;
    dropzone.classList.add("has-file");
  }
  syncUploadMode();
});

dropzone.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropzone.classList.add("dragging");
});
dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragging"));
dropzone.addEventListener("drop", (e) => {
  e.preventDefault();
  dropzone.classList.remove("dragging");
  const file = e.dataTransfer?.files?.[0];
  if (file) {
    const dt = new DataTransfer();
    dt.items.add(file);
    fileInput.files = dt.files;
    fileInput.dispatchEvent(new Event("change"));
  }
});

function useMaskFile(file: File | null): void {
  maskFile = file;
  if (file) {
    maskInputPreview.src = URL.createObjectURL(file);
    maskInputPreview.hidden = false;
    maskDropzone.classList.add("has-file");
  } else {
    maskFileInput.value = "";
    maskInputPreview.removeAttribute("src");
    maskInputPreview.hidden = true;
    maskDropzone.classList.remove("has-file");
  }
  syncUploadMode();
}

maskFileInput.addEventListener("change", () => {
  useMaskFile(maskFileInput.files?.[0] ?? null);
});

maskDropzone.addEventListener("dragover", (e) => {
  e.preventDefault();
  maskDropzone.classList.add("dragging");
});
maskDropzone.addEventListener("dragleave", () => maskDropzone.classList.remove("dragging"));
maskDropzone.addEventListener("drop", (e) => {
  e.preventDefault();
  maskDropzone.classList.remove("dragging");
  const file = e.dataTransfer?.files?.[0];
  if (file) useMaskFile(file);
});
maskFileClear.addEventListener("click", () => useMaskFile(null));

let modelQuality: "high" | "low" = "high";
const faceLimits = { high: 100000, low: 10000 };

function syncFaceLimit(): void {
  const low = modelQuality === "low";
  faceLimit.min = low ? "50" : "1000";
  faceLimit.max = low ? "20000" : "1500000";
  faceLimit.step = low ? "50" : "1000";
  faceLimit.value = String(faceLimits[modelQuality]);
  faceLimitHint.textContent = low
    ? "P 系列 face_limit：50–20000，面数越低拓扑越干净但细节越少。"
    : "H 系列 face_limit：1,000–1,500,000；游戏资产推荐 50,000–100,000。";
}

faceLimit.addEventListener("input", () => {
  faceLimits[modelQuality] = Number(faceLimit.value);
});

initialTexture.addEventListener("change", () => {
  initialTextureOptions.hidden = !initialTexture.checked;
});

qualityToggle.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-quality]");
  if (!btn) return;
  faceLimits[modelQuality] = Number(faceLimit.value);
  modelQuality = btn.dataset.quality as "high" | "low";
  for (const b of qualityToggle.querySelectorAll("button")) {
    b.classList.toggle("active", b === btn);
  }
  syncFaceLimit();
});

syncFaceLimit();

$("open-creation-settings").addEventListener("click", () => {
  creationSettings.hidden = !creationSettings.hidden;
});
$("open-mask-upload").addEventListener("click", () => {
  maskUpload.hidden = !maskUpload.hidden;
  if (!maskUpload.hidden) maskFileInput.click();
});

startBtn.addEventListener("click", () => void perform(async () => {
  if (!sourceFile) return;
  await refreshSettings();
  if (!hasKey) {
    openSettings();
    return;
  }
  if (!maskFile && !hasOpenAI) {
    void openOpenAISettings();
    return;
  }
  startBtn.disabled = true;
  const id = await createProject(sourceFile, {
    hint: hintInput.value.trim() || undefined,
    granularity: granularity.value,
    quality: modelQuality,
    faceLimit: Number(faceLimit.value),
    maskImage: maskFile ?? undefined,
    generateTexture: initialTexture.checked,
    texturePbr: initialTexturePbr.checked,
    textureQuality: initialTextureQuality.value as "standard" | "detailed",
  });
  openProject(id);
  receiveSnapshot(await getProject(id));
}));

// ---------------- 补全 / 重补 / 换色 ----------------

completeBtn.addEventListener("click", () => void perform(async () => {
  if (!projectId) return;
  completeBtn.disabled = true;
  await completeProject(projectId);
}));

finishBtn.addEventListener("click", () => exportBtn.click());

retryBtn.addEventListener("click", () => void perform(async () => {
  if (!projectId || viewer.selection.size !== 1) return;
  await retryParts(projectId, [...viewer.selection]);
  partCard.hidden = true;
}));

const superOverlay = $("super-overlay");
const superResults = $<HTMLSelectElement>("super-results");
const superShowOthers = $<HTMLButtonElement>("super-show-others");
let superViewer: Viewer | null = null;
let superResultsKey = "";
let superPlacementKey = "";
let superLoadedViewKey = "";
let superPreviewRequest = 0;
let superPreviewTimer = 0;
let superPreviewReady = false;
const superPlacementFields = $<HTMLFieldSetElement>("super-placement");
const placementInputs = (kind: string) => [...superPlacementFields.querySelectorAll<HTMLInputElement>(`[data-placement="${kind}"]`)];
const defaultPlacement = (): SuperPlacement => ({ offset: [0, 0, 0], rotation: [0, 0, 0], scale: 1 });

function readSuperPlacement(): SuperPlacement {
  for (const input of superPlacementFields.querySelectorAll<HTMLInputElement>("input")) {
    if (!input.checkValidity() || !Number.isFinite(input.valueAsNumber)) throw new Error("请填写有效的位置、角度和大小数值");
  }
  return {
    offset: placementInputs("offset").map(input => input.valueAsNumber / 100) as [number, number, number],
    rotation: placementInputs("rotation").map(input => input.valueAsNumber) as [number, number, number],
    scale: $<HTMLInputElement>("super-scale").valueAsNumber / 100,
  };
}

function writeSuperPlacement(value: SuperPlacement): void {
  placementInputs("offset").forEach((input, i) => { input.value = String(value.offset[i] * 100); });
  placementInputs("rotation").forEach((input, i) => { input.value = String(value.rotation[i]); });
  $<HTMLInputElement>("super-scale").value = String(value.scale * 100);
  updatePlacementOutputs();
}

function updatePlacementOutputs(): void {
  for (const input of superPlacementFields.querySelectorAll<HTMLInputElement>("input")) {
    const output = input.nextElementSibling;
    if (!(output instanceof HTMLOutputElement)) continue;
    output.value = `${input.value}${input.id === "super-scale" || input.dataset.placement === "offset" ? "%" : "°"}`;
  }
}

async function showSuperResult(preserveView = false): Promise<void> {
  if (!projectId || !superResults.value) return;
  window.clearTimeout(superPreviewTimer);
  const requestId = ++superPreviewRequest;
  superPreviewReady = false;
  superOverlay.hidden = false;
  const image = superArtifactUrl(projectId, superResults.value, "image");
  $<HTMLImageElement>("super-image").src = image;
  const result = snapshot?.super_completions?.find(item => item.id === superResults.value);
  $("super-comparison").hidden = !result?.comparison;
  if (result?.comparison) {
    $<HTMLImageElement>("super-comparison-image").src = superArtifactUrl(projectId, superResults.value, "comparison");
    $("super-comparison-info").textContent = `估计投影轮廓交并比（IoU）：${(result.comparison.iou * 100).toFixed(1)}%`;
    $<HTMLAnchorElement>("super-comparison-source").href = superArtifactUrl(projectId, superResults.value, "comparison-source");
    $<HTMLAnchorElement>("super-comparison-report").href = superArtifactUrl(projectId, superResults.value, "comparison-report");
  }
  $("super-comparison-error").hidden = !result?.comparison_error;
  $("super-comparison-error").textContent = result?.comparison_error ?? "";
  $("super-crop-download").hidden = !result?.crop_json;
  $<HTMLAnchorElement>("super-crop-download").href = superArtifactUrl(projectId, superResults.value, "crop");
  const canPlace = result?.round_name === snapshot?.active_round;
  superPlacementFields.disabled = !canPlace;
  superShowOthers.disabled = !canPlace;
  $("super-input-caption").textContent = result?.view_source === "original"
    ? "实际建模输入：按 Mask 抠图后居中加白边；位置请看下方原图坐标对照"
    : "历史结果的建模输入";
  $("super-input-alignment").hidden = result?.view_source !== "original";
  if (result?.view_source === "original") {
    $<HTMLImageElement>("super-input-alignment-image").src = superArtifactUrl(projectId, result.id, "input-alignment");
    $<HTMLAnchorElement>("super-input-original-download").href = superArtifactUrl(projectId, result.id, "input-original");
    $<HTMLAnchorElement>("super-input-transform-download").href = superArtifactUrl(projectId, result.id, "input-transform");
    $<HTMLAnchorElement>("super-alignment-download").href = superArtifactUrl(projectId, result.id, "alignment-report");
    $("super-alignment-download").hidden = !canPlace;
  }
  $<HTMLAnchorElement>("super-image-download").href = image;
  $<HTMLAnchorElement>("super-raw-model-download").href = superArtifactUrl(projectId, superResults.value, "model");
  $("super-model-download").hidden = !canPlace;
  $("super-error").hidden = true;
  const revision = snapshot ? activeRound(snapshot)?.revisions.find(rev => rev.name === snapshot?.active_revision) : null;
  const placementKey = `${projectId}:${superResults.value}:${snapshot?.active_revision}`;
  if (superPlacementKey !== placementKey) {
    writeSuperPlacement(revision?.super_result_id === superResults.value ? revision.alignment?.placement ?? defaultPlacement() : defaultPlacement());
    superPlacementKey = placementKey;
  }
  $<HTMLButtonElement>("super-apply").disabled = true;
  $("super-apply").textContent = "更新预览…";
  superViewer ??= new Viewer($("super-viewport"));
  try {
    const placement = readSuperPlacement();
    $<HTMLAnchorElement>("super-model-download").href = superArtifactUrl(projectId, superResults.value, "placed", placement);
    const artifact = canPlace ? (superShowOthers.getAttribute("aria-pressed") === "true" ? "scene" : "placed") : "model";
    // Both visibility modes share the assembled scene's camera framing.
    const viewKey = `${placementKey}:${canPlace ? "scene" : "model"}`;
    let keepCamera = preserveView && superLoadedViewKey === viewKey;
    if (!keepCamera && artifact === "placed") {
      await superViewer.load(superArtifactUrl(projectId, superResults.value, "scene", placement));
      if (requestId !== superPreviewRequest) return;
      keepCamera = true;
    }
    const model = superArtifactUrl(projectId, superResults.value, artifact, placement);
    await superViewer.load(model, keepCamera);
    if (requestId !== superPreviewRequest) return;
    superLoadedViewKey = viewKey;
    superPreviewReady = true;
    const applied = revision?.super_result_id === superResults.value
      && JSON.stringify(revision.alignment?.placement) === JSON.stringify(placement)
      && (result?.view_source !== "original" || revision.alignment?.automatic?.version === 1);
    $<HTMLButtonElement>("super-apply").disabled = !canPlace || applied || snapshot?.status === "running";
    $("super-apply").textContent = !canPlace ? "请切换到对应分割轮次" : applied ? "已应用到场景" : "应用到场景";
  } catch (error) {
    if (requestId !== superPreviewRequest) return;
    $("super-apply").textContent = "应用到场景";
    $("super-error").textContent = error instanceof Error ? error.message : String(error);
    $("super-error").hidden = false;
  }
}

function queueSuperPreview(): void {
  superPreviewReady = false;
  ++superPreviewRequest;
  $<HTMLButtonElement>("super-apply").disabled = true;
  superShowOthers.setAttribute("aria-pressed", "true");
  superShowOthers.textContent = "隐藏其他部件";
  window.clearTimeout(superPreviewTimer);
  superPreviewTimer = window.setTimeout(() => void showSuperResult(true), 250);
}
superPlacementFields.addEventListener("input", () => {
  updatePlacementOutputs();
  queueSuperPreview();
});
$("super-placement-reset").addEventListener("click", () => {
  writeSuperPlacement(defaultPlacement());
  queueSuperPreview();
});

function renderSuperResults(snap: ProjectSnapshot): void {
  const results = snap.super_completions ?? [];
  superHistory.hidden = true;
  const key = `${snap.id}:${results.map(item => item.id).join(",")}`;
  if (key === superResultsKey) return;
  superResultsKey = key;
  superResults.replaceChildren(...results.map((item, index) => new Option(`${index + 1}. ${item.label}`, item.id)));
  if (results.length) superResults.value = results[results.length - 1].id;
}

superBtn.addEventListener("click", () => void perform(async () => {
  if (!snapshot || viewer.selection.size !== 1 || superSubmitting || snapshot.status === "running") return;
  superSubmitting = true;
  renderPartCard();
  try {
    await superComplete(snapshot, [...viewer.selection]);
    if (projectId) receiveSnapshot(await getProject(projectId));
  } finally {
    superSubmitting = false;
    renderPartCard();
  }
}));
superHistory.addEventListener("click", () => void showSuperResult());
superResults.addEventListener("change", () => void showSuperResult());
superShowOthers.addEventListener("click", () => {
  const enabled = superShowOthers.getAttribute("aria-pressed") !== "true";
  superShowOthers.setAttribute("aria-pressed", String(enabled));
  superShowOthers.textContent = enabled ? "隐藏其他部件" : "显示其他部件";
  void showSuperResult(true);
});
$("super-close").addEventListener("click", () => {
  window.clearTimeout(superPreviewTimer);
  ++superPreviewRequest;
  superOverlay.hidden = true;
});
$("super-apply").addEventListener("click", () => void perform(async () => {
  if (!projectId || !superResults.value || !superPreviewReady) return;
  const button = $<HTMLButtonElement>("super-apply");
  button.disabled = true;
  superPlacementFields.disabled = true;
  superResults.disabled = true;
  superShowOthers.disabled = true;
  try {
    const updated = await applySuperResult(projectId, superResults.value, readSuperPlacement());
    superOverlay.hidden = true;
    await renderState(updated);
  } finally {
    button.disabled = false;
    superPlacementFields.disabled = false;
    superResults.disabled = false;
    superShowOthers.disabled = false;
  }
}));

mergeBtn.addEventListener("click", () => void perform(async () => {
  if (!snapshot || merging || viewer.selection.size < 2) return;
  merging = true;
  mergeBtn.disabled = true;
  try {
    const result = await mergeParts(snapshot, [...viewer.selection]);
    if (result.project.id !== projectId) return;
    await renderState(result.project);
    if (projectId === result.project.id && !loadingModel) viewer.select(result.part_name);
  } finally {
    merging = false;
    renderPartCard();
  }
}));

recolorBtn.addEventListener("click", () => void perform(async () => {
  if (!projectId) return;
  recolorBtn.disabled = true;
  try {
    await recolorProject(projectId);
    recolorNonce += 1;
    if (snapshot?.active_revision) {
      mergesKey = `${projectId}:rev:${snapshot.active_round}:${snapshot.active_revision}:${recolorNonce}:`;
      loadedKey = `${mergesKey}:${JSON.stringify(activeRound(snapshot)?.part_merges ?? [])}`;
    }
    await viewer.load(modelUrl(projectId), true);
    if (snapshot) renderLabels(snapshot);
    renderPartCard();
  } finally {
    recolorBtn.disabled = false;
  }
}));

// ---------------- 视图工具 ----------------

function setExplodePercent(percent: number): void {
  viewer.setExplode(percent / 100);
  explodeSlider.value = String(percent);
  explodeVal.textContent = `${percent}%`;
}

explodeSlider.addEventListener("input", () => setExplodePercent(Number(explodeSlider.value)));
$("assemble-view").addEventListener("click", () => {
  setExplodePercent(0);
  viewer.setIsolation(false);
  renderPartCard();
});

resetBtn.addEventListener("click", () => {
  viewer.reset();
  isolateBtn.textContent = "隔离查看";
});

function setGridVisible(visible: boolean): void {
  viewer.setGridVisible(visible);
  gridBtn.classList.toggle("active", visible);
}

function setWireframe(visible: boolean): void {
  viewer.setWireframe(visible);
  wireBtn.classList.toggle("active", visible);
}

gridBtn.addEventListener("click", () => setGridVisible(!viewer.gridVisible));
wireBtn.addEventListener("click", () => setWireframe(!viewer.wireframe));

async function runCanvasAction(snap: ProjectSnapshot, command: CanvasAction): Promise<string> {
  switch (command.action) {
    case "reply":
      return command.message;
    case "explode":
      setExplodePercent(command.percent);
      return `分离程度已设为 ${command.percent}%`;
    case "reset":
      viewer.reset();
      return "已重置视角";
    case "grid":
      setGridVisible(command.visible);
      return command.visible ? "已显示辅助网格" : "已隐藏辅助网格";
    case "wireframe":
      setWireframe(command.visible);
      return command.visible ? "已显示网格线" : "已隐藏网格线";
    case "show_all":
      viewer.setIsolation(false);
      renderPartCard();
      return "已显示全部部件";
    case "select":
    case "isolate": {
      const available = new Set(viewer.parts.map(({ name }) => name));
      if (command.names.some((name) => !available.has(name))) {
        throw new Error("当前画布找不到指定部件，请重试");
      }
      viewer.setSelection(command.names);
      viewer.setIsolation(command.action === "isolate");
      renderPartCard();
      return command.action === "isolate" ? "已隔离指定部件" : "已选中指定部件";
    }
  }

  if (snap.status === "running") throw new Error("有任务正在运行，请稍候");
  switch (command.action) {
    case "complete":
      if (snap.active_revision) return "当前模型已补全";
      await completeProject(snap.id);
      return "已提交模型补全";
    case "smart_uv":
      await smartUvProject(snap.id);
      return "已提交智能 UV";
    case "texture":
      await textureProject(snap.id, { pbr: command.pbr, quality: command.quality });
      return "已提交贴图任务";
    case "resegment":
      await resegmentProject(snap.id, { granularity: command.granularity, hint: command.hint ?? undefined });
      return "已提交重新分割";
    case "generate_mask":
      await maskChat(snap.id, command.message);
      maskChatPanel.hidden = false;
      return "已提交 Mask 生成，可在对话调 Mask 面板查看候选";
    case "apply_mask":
      await segmentWithMask(snap.id);
      return "已提交 Mask 重新分割";
  }
}

$<HTMLFormElement>("canvas-agent-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const message = agentInput.value.trim();
  const snap = snapshot;
  const round = snap && activeRound(snap);
  const modelKey = loadedKey;
  if (!message || agentSend.disabled) return;
  if (!snap || !round || snap.id !== projectId || !modelKey || loadingModel) {
    agentStatus.textContent = "请等待模型加载";
    return;
  }
  const parts = Array.from(canvasPartLabels(round), ([name, label]) => ({ name, label }));
  agentSend.disabled = true;
  agentStatus.textContent = "正在理解指令…";
  try {
    const command = await instructCanvas(snap.id, message, parts, [...viewer.selection]);
    const current = snapshot;
    if (projectId !== snap.id) return;
    if (!current || current.id !== snap.id || loadedKey !== modelKey || loadingModel) {
      throw new Error("画布内容已更新，请重新发送指令");
    }
    const status = await runCanvasAction(current, command);
    if (projectId !== snap.id) return;
    agentStatus.textContent = status;
    if (command.action !== "reply" && agentInput.value.trim() === message) agentInput.value = "";
  } catch (error) {
    if (projectId === snap.id) agentStatus.textContent = error instanceof Error ? error.message : String(error);
  } finally {
    agentSend.disabled = false;
  }
});

const lightingPop = $("lighting-pop");
const hdriEnabled = $<HTMLInputElement>("hdri-enabled");
const hdriIntensity = $<HTMLInputElement>("hdri-intensity");
const hdriRotation = $<HTMLInputElement>("hdri-rotation");
const hdriExposure = $<HTMLInputElement>("hdri-exposure");

lightingBtn.addEventListener("click", () => {
  toggleActionPop(lightingPop);
});

hdriEnabled.addEventListener("change", () => {
  viewer.setHdriEnabled(hdriEnabled.checked);
  lightingBtn.classList.toggle("active", hdriEnabled.checked);
});

hdriIntensity.addEventListener("input", () => {
  const value = Number(hdriIntensity.value);
  viewer.setHdriIntensity(value / 100);
  $("hdri-intensity-val").textContent = `${value}%`;
});

hdriRotation.addEventListener("input", () => {
  const degrees = Number(hdriRotation.value);
  viewer.setHdriRotation(degrees * Math.PI / 180);
  $("hdri-rotation-val").textContent = `${degrees}°`;
});

hdriExposure.addEventListener("input", () => {
  const value = Number(hdriExposure.value);
  viewer.setExposure(value / 100);
  $("hdri-exposure-val").textContent = `${value}%`;
});

const texturePop = $("texture-pop");
const textureQuality = $<HTMLSelectElement>("texture-quality");
const texturePbr = $<HTMLInputElement>("texture-pbr");

smartUvBtn.addEventListener("click", () => void perform(async () => {
  if (!projectId) return;
  viewPop.hidden = true;
  smartUvBtn.disabled = true;
  await smartUvProject(projectId);
}));

uvPreviewBtn.addEventListener("click", () => {
  if (!projectId) return;
  viewPop.hidden = true;
  openMaskOverlay(uvPreviewUrl(projectId), `${projectId.slice(0, 8)}_uv.webp`);
});

textureBtn.addEventListener("click", () => {
  toggleActionPop(texturePop);
});

$("texture-cancel").addEventListener("click", () => {
  texturePop.hidden = true;
});

$("texture-confirm").addEventListener("click", () => void perform(async () => {
  if (!projectId) return;
  texturePop.hidden = true;
  textureBtn.disabled = true;
  await textureProject(projectId, {
    pbr: texturePbr.checked,
    quality: textureQuality.value,
  });
}));

isolateBtn.addEventListener("click", () => {
  viewer.toggleIsolation();
  renderPartCard();
});

$("part-close").addEventListener("click", () => viewer.select(null));

// ---------------- 对话调 Mask ----------------

const maskChatBtn = $<HTMLButtonElement>("mask-chat-btn");
const maskChatPanel = $("mask-chat-panel");
const maskChatMsgs = $("mask-chat-msgs");
const maskChatInput = $<HTMLInputElement>("mask-chat-input");
const maskChatSend = $<HTMLButtonElement>("mask-chat-send");
const maskChatApply = $<HTMLButtonElement>("mask-chat-apply");
let maskChatKey = "";

maskChatBtn.addEventListener("click", () => {
  if (!hasOpenAI) {
    void openOpenAISettings();
    return;
  }
  refinePop.hidden = true;
  maskChatPanel.hidden = !maskChatPanel.hidden;
  if (!maskChatPanel.hidden) maskChatInput.focus();
});
$("mask-chat-close").addEventListener("click", () => {
  maskChatPanel.hidden = true;
});

function renderMaskChat(snap: ProjectSnapshot): void {
  const chat = snap.mask_chat;
  const running = snap.status === "running";
  const generating = running && snap.stage === "mask";
  maskChatSend.disabled = running;
  maskChatApply.disabled = running || !chat?.candidates;
  if (!projectId) return;
  // 生成中/刚失败时强制展开面板，否则占位气泡与错误重试按钮会被藏起来。
  if (generating || chat?.messages?.some((m) => m.role === "error")) {
    maskChatPanel.hidden = false;
  }
  const messages = chat?.messages ?? [];
  // 生成中的进度文案也参与 key，占位气泡才能跟着阶段刷新。
  const key = generating
    ? `gen:${messages.length}:${snap.message}:${snap.progress}`
    : `${messages.length}:${chat?.candidates ?? 0}`;
  if (key === maskChatKey) return;
  maskChatKey = key;
  maskChatMsgs.innerHTML = "";
  for (const msg of messages) {
    const bubble = document.createElement("div");
    bubble.className = `mask-msg ${msg.role}`;
    const text = document.createElement("p");
    text.textContent = msg.text;
    bubble.appendChild(text);
    if (msg.candidate) {
      const img = document.createElement("img");
      img.src = maskCandidateUrl(projectId, msg.candidate);
      img.alt = `Mask 第 ${msg.candidate} 版`;
      img.title = "点击放大";
      // 图片高度要等加载完才确定，否则先滚到底会把最新一版 Mask 挤到可视区外。
      img.addEventListener("load", () => {
        maskChatMsgs.scrollTop = maskChatMsgs.scrollHeight;
      });
      img.addEventListener("click", () => {
        openMaskOverlay(img.src, `mask_candidate_${msg.candidate}.png`);
      });
      bubble.appendChild(img);
    }
    if (msg.role === "error" && msg.retry) {
      const retryText = msg.retry;
      const retry = document.createElement("button");
      retry.className = "mask-retry";
      retry.textContent = "重试";
      retry.addEventListener("click", () => void perform(async () => {
        if (!projectId) return;
        retry.disabled = true;
        await maskChat(projectId, retryText, true);
      }));
      bubble.appendChild(retry);
    }
    maskChatMsgs.appendChild(bubble);
  }
  if (generating) {
    const bubble = document.createElement("div");
    bubble.className = "mask-msg assistant pending";
    const text = document.createElement("p");
    text.textContent = `${snap.message || "生成中"} · ${snap.progress}%`;
    bubble.appendChild(text);
    maskChatMsgs.appendChild(bubble);
  }
  maskChatMsgs.scrollTop = maskChatMsgs.scrollHeight;
}

maskChatSend.addEventListener("click", () => void perform(async () => {
  if (!projectId) return;
  const message = maskChatInput.value.trim();
  if (!message) return;
  maskChatInput.value = "";
  maskChatSend.disabled = true;
  await maskChat(projectId, message);
}));

maskChatInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !maskChatSend.disabled) maskChatSend.click();
});

maskChatApply.addEventListener("click", () => void perform(async () => {
  if (!projectId) return;
  maskChatApply.disabled = true;
  await segmentWithMask(projectId);
}));

// ---------------- 重新分割 ----------------

const resegPop = $("resegment-pop");

resegmentBtn.addEventListener("click", () => {
  const round = snapshot ? activeRound(snapshot) : null;
  $<HTMLInputElement>("reseg-hint").value = round?.hint ?? "";
  $<HTMLSelectElement>("reseg-granularity").value = round?.granularity ?? "medium";
  toggleActionPop(resegPop);
});

$("reseg-cancel").addEventListener("click", () => {
  resegPop.hidden = true;
});

$("reseg-confirm").addEventListener("click", () => void perform(async () => {
  if (!projectId) return;
  resegPop.hidden = true;
  await resegmentProject(projectId, {
    hint: $<HTMLInputElement>("reseg-hint").value.trim() || undefined,
    granularity: $<HTMLSelectElement>("reseg-granularity").value,
  });
}));

// ---------------- 导出模型 ----------------

const exportPop = $("export-pop");
const exportForm = $<HTMLSelectElement>("export-form");
const exportNote = $("export-note");
const exportConfirm = $<HTMLButtonElement>("export-confirm");
let exporting = false;

exportBtn.addEventListener("click", () => {
  toggleActionPop(exportPop);
  syncExportNote();
  // 已生成贴图时提供贴图 GLB 直接下载
  const round = snapshot ? activeRound(snapshot) : null;
  const revision = round?.revisions.find((rev) => rev.name === snapshot?.active_revision);
  const textured = revision ? revision.textured_glb : round?.textured_glb;
  const link = $<HTMLAnchorElement>("textured-download");
  link.hidden = !textured;
  if (textured && projectId) link.href = texturedModelUrl(projectId);
});

exportForm.addEventListener("change", syncExportNote);

function syncExportNote(): void {
  const single = exportForm.value === "single";
  const invalid = single && viewer.selection.size !== 1;
  exportConfirm.disabled = exporting || invalid;
  if (invalid) {
    exportNote.textContent = "单部件导出需要恰好选中一个部件。";
    return;
  }
  const target =
    single
      ? `将导出当前选中部件「${partName.textContent}」。`
      : "导出使用装配位姿与当前视口颜色；分离位移不会写入文件。";
  exportNote.textContent = snapshot?.active_revision
    ? target
    : `${target}当前尚未补全，部件切口仍敞开。`;
}

$("export-cancel").addEventListener("click", () => {
  exportPop.hidden = true;
});

exportConfirm.addEventListener("click", () => void perform(async () => {
  if (!projectId || exporting) return;
  const form = exportForm.value;
  const part = form === "single" && viewer.selection.size === 1 ? viewer.selection.values().next().value : undefined;
  if (form === "single" && part === undefined) {
    syncExportNote();
    return;
  }
  exporting = true;
  exportConfirm.disabled = true;
  exportConfirm.textContent = "导出中…";
  try {
    const warning = await exportAndDownload(
      projectId,
      form,
      $<HTMLSelectElement>("export-format").value,
      part,
    );
    exportPop.hidden = true;
    if (warning) toast(warning);
  } finally {
    exporting = false;
    exportConfirm.textContent = "下载";
    syncExportNote();
  }
}));

// ---------------- mask 放大 / 导出 PNG ----------------

/** 打开 Mask 大图；同步导出链接的地址与文件名。 */
function openMaskOverlay(src: string, filename: string): void {
  $<HTMLImageElement>("mask-full").src = src;
  const link = $<HTMLAnchorElement>("mask-download");
  link.href = src;
  link.setAttribute("download", filename);
  $("mask-overlay").hidden = false;
}

$("mask-thumb-btn").addEventListener("click", () => {
  if (!projectId) return;
  openMaskOverlay(maskUrl(projectId), `${projectId.slice(0, 8)}_mask.png`);
});
$("mask-close").addEventListener("click", () => {
  $("mask-overlay").hidden = true;
});

// ---------------- 使用指南 ----------------

const guideOverlay = $("guide-overlay");

function setGuideOpen(open: boolean): void {
  guideOverlay.hidden = !open;
  if (open) guideOverlay.querySelector(".guide-body")?.scrollTo(0, 0);
}

$("guide-btn").addEventListener("click", () => setGuideOpen(true));
$("guide-close").addEventListener("click", () => setGuideOpen(false));
guideOverlay.addEventListener("click", (e) => {
  if (e.target === guideOverlay) setGuideOpen(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!guideOverlay.hidden) {
    setGuideOpen(false);
  } else if (!openAISettingsOverlay.hidden) {
    closeOpenAISettings();
  } else if (!settingsOverlay.hidden) {
    settingsOverlay.hidden = true;
  } else if (!agentPop.hidden) {
    toggleActionPop(agentPop);
    agentBtn.focus();
  }
});

// ---------------- API Key 设置 ----------------

const settingsOverlay = $("settings-overlay");
document.body.append(settingsOverlay);
const openAISettingsOverlay = $("openai-settings-overlay");
document.body.append(openAISettingsOverlay);
const keyBadge = $<HTMLButtonElement>("key-badge");
const openAIBadge = $<HTMLButtonElement>("openai-badge");
const openAIKeyInput = $<HTMLInputElement>("openai-key-input");
const openAIBaseInput = $<HTMLInputElement>("openai-base-url-input");
const openAIModelInput = $<HTMLInputElement>("openai-model-input");
const openAIImageModelInput = $<HTMLInputElement>("openai-image-model-input");
const openAIStatus = $("openai-settings-status");
const openAISave = $<HTMLButtonElement>("openai-settings-save");
const openAIClear = $<HTMLButtonElement>("openai-key-clear");
const settingsStatus = $("settings-status");
const proxyInput = $<HTMLInputElement>("proxy-input");
const regionInput = $<HTMLSelectElement>("tripo-region");
const keyInput = $<HTMLInputElement>("api-key-input");
const settingsSave = $<HTMLButtonElement>("settings-save");
let activeTripoRegion = "custom";
let savedTripoRegions: string[] = [];

function updateRegionFields(): void {
  const region = regionInput.value;
  const domain = region === "cn" ? "tripo3d.com" : "tripo3d.ai";
  $<HTMLAnchorElement>("tripo-console-link").href = `https://developers.${domain}/en/keys`;
  keyInput.placeholder = savedTripoRegions.includes(region) ? "留空使用本机已保存的密钥" : "输入所选站点的正式 API Key";
}

regionInput.addEventListener("change", updateRegionFields);

async function refreshSettings(): Promise<void> {
  try {
    const settings = await getSettings();
    activeTripoRegion = settings.tripo_region ?? "custom";
    savedTripoRegions = settings.tripo_saved_regions ?? [];
    regionInput.value = activeTripoRegion;
    updateRegionFields();
    hasKey = settings.has_key || settings.mock;
    hasOpenAI = settings.openai_ready || settings.mock;
    maskChatBtn.title = hasOpenAI
      ? "OpenAI 根据上传原图理解部件并生成 Mask"
      : "需在 .env 配置 OPENAI_API_KEY";
    keyBadge.textContent = settings.mock
      ? "本地演示模式"
      : settings.has_key
        ? (activeTripoRegion === "intl" ? "Tripo 国际站" : activeTripoRegion === "cn" ? "Tripo 国内站" : "Tripo 已连接")
        : "设置 API Key";
    keyBadge.classList.toggle("ok", hasKey);
    openAIBadge.textContent = settings.mock ? "OpenAI 演示模式" : settings.openai_has_key ? "OpenAI 已配置" : "OpenAI 未配置";
    openAIBadge.classList.toggle("ok", hasOpenAI);
    $("openai-key-hint").textContent = settings.openai_has_key
      ? `本机已保存 ${settings.openai_key_masked ?? "密钥"}；留空可保留原密钥。`
      : "尚未保存 API Key。";
    openAIClear.disabled = !settings.openai_has_key;
    proxyInput.value = settings.proxy ?? "";
    proxyInput.placeholder = settings.proxy_effective
      ? `当前生效：${settings.proxy_effective}`
      : "http://127.0.0.1:7890";
  } catch {
    keyBadge.textContent = "后端未连接";
    keyBadge.classList.remove("ok");
    openAIBadge.textContent = "OpenAI 状态未知";
    openAIBadge.classList.remove("ok");
    hasKey = false;
    hasOpenAI = false;
  }
}

function openSettings(): void {
  settingsOverlay.hidden = false;
  settingsStatus.textContent = "";
  void refreshSettings();
  regionInput.focus();
}

keyBadge.addEventListener("click", openSettings);
async function openOpenAISettings(): Promise<void> {
  settingsOverlay.hidden = true;
  openAISettingsOverlay.hidden = false;
  openAIStatus.textContent = "";
  openAIKeyInput.value = "";
  try {
    const settings = await getSettings();
    openAIBaseInput.value = settings.openai_base_url ?? "https://api.openai.com/v1";
    openAIModelInput.value = settings.openai_model ?? "gpt-5.5";
    openAIImageModelInput.value = settings.openai_image_model ?? "gpt-image-2.5-sunburst";
    $("openai-key-hint").textContent = settings.openai_has_key
      ? `本机已保存 ${settings.openai_key_masked ?? "密钥"}；留空可保留原密钥。`
      : "尚未保存 API Key。";
    openAIClear.disabled = !settings.openai_has_key;
  } catch (error) {
    openAIStatus.textContent = error instanceof Error ? error.message : String(error);
  }
  openAIKeyInput.focus();
}

function closeOpenAISettings(): void {
  openAIKeyInput.value = "";
  openAISettingsOverlay.hidden = true;
}

openAIBadge.addEventListener("click", () => void openOpenAISettings());
$("openai-settings-close").addEventListener("click", closeOpenAISettings);
openAISettingsOverlay.addEventListener("click", (event) => {
  if (event.target === openAISettingsOverlay) closeOpenAISettings();
});
openAISave.addEventListener("click", () => void (async () => {
  openAISave.disabled = true;
  openAIStatus.textContent = "正在验证并保存…";
  try {
    const settings = await saveOpenAISettings({
      api_key: openAIKeyInput.value.trim(),
      base_url: openAIBaseInput.value.trim(),
      model: openAIModelInput.value.trim(),
      image_model: openAIImageModelInput.value.trim(),
    });
    openAIKeyInput.value = "";
    openAIStatus.textContent = settings.openai_has_key ? "OpenAI 密钥已验证，配置已保存。" : "模型配置已保存；仍需填写 API Key。";
    await refreshSettings();
  } catch (error) {
    openAIStatus.textContent = error instanceof Error ? error.message : String(error);
  } finally {
    openAISave.disabled = false;
  }
})());
openAIClear.addEventListener("click", () => void (async () => {
  openAIClear.disabled = true;
  openAIStatus.textContent = "正在清除密钥…";
  let cleared = false;
  try {
    await saveOpenAISettings({
      api_key: "", clear_key: true,
      base_url: openAIBaseInput.value.trim(),
      model: openAIModelInput.value.trim(),
      image_model: openAIImageModelInput.value.trim(),
    });
    openAIKeyInput.value = "";
    openAIStatus.textContent = "OpenAI 密钥已清除。";
    cleared = true;
    await refreshSettings();
  } catch (error) {
    openAIStatus.textContent = error instanceof Error ? error.message : String(error);
  } finally {
    openAIClear.disabled = cleared;
  }
})());
$("settings-close").addEventListener("click", () => {
  keyInput.value = "";
  settingsOverlay.hidden = true;
});
settingsSave.addEventListener("click", () => void (async () => {
  const region = regionInput.value;
  const key = keyInput.value.trim();
  const switching = region !== activeTripoRegion;
  if (switching && !key && !savedTripoRegions.includes(region)) {
    settingsStatus.textContent = "请填写所选站点的正式 Tripo API Key。";
    keyInput.focus();
    return;
  }
  settingsSave.disabled = true;
  settingsStatus.textContent = "验证中…";
  try {
    await saveProxy(proxyInput.value.trim());
    if (key || switching) {
      const result = await saveApiKey(key, region === "cn" || region === "intl" ? region : undefined);
      settingsStatus.textContent = result.has_key
        ? `已保存${result.balance != null ? ` · 余额 ${result.balance.toFixed(2)}` : ""}`
        : "已清除密钥";
      keyInput.value = "";
    } else {
      settingsStatus.textContent = "代理已保存";
    }
    await refreshSettings();
    if (hasKey) setTimeout(() => (settingsOverlay.hidden = true), 900);
  } catch (error) {
    settingsStatus.textContent = error instanceof Error ? error.message : String(error);
  } finally {
    settingsSave.disabled = false;
  }
})());

// ---------------- 启动 ----------------

const workflowRoot = $("workflow-canvas");
const workflowReturn = $<HTMLButtonElement>("workflow-return");
const workbenchRoot = $("app");
workbenchRoot.inert = true;

function showWorkbench(readOnly = false): void {
  document.body.classList.toggle("workflow-preview-only", readOnly);
  workflowRoot.hidden = true;
  workbenchRoot.inert = false;
  workflowReturn.hidden = false;
}

workflowReturn.addEventListener("click", () => {
  workflowRoot.hidden = false;
  workflowReturn.hidden = true;
  workbenchRoot.inert = true;
  workflowRoot.querySelector<HTMLElement>(".workflow-stage")?.focus();
});

async function loadWorkflowProject(id: string): Promise<ProjectSnapshot> {
  const project = await getProject(id);
  if (!project.active_round && !project.generation) throw new Error("项目没有可预览的模型");
  if (projectId !== id) openProject(id);
  await renderState(project);
  if (!loadedKey?.startsWith(`${id}:`)) throw new Error("加载 3D 模型失败");
  return project;
}

async function previewWorkflowNode(request: PreviewRequest): Promise<void> {
  const snap = await loadWorkflowProject(request.project);
  const values = request.values;
  if (request.kind === "previewCurrentMask") {
    if (!activeRound(snap)?.mask_image) throw new Error("此分割轮次没有 Mask 图");
    openMaskOverlay(maskUrl(snap.id), `${snap.id.slice(0, 8)}_mask.png`);
  } else if (request.kind === "previewMask") {
    if (!request.index) throw new Error("请连接已生成的 Mask 候选");
    openMaskOverlay(maskCandidateUrl(snap.id, request.index), `mask_${request.index}.png`);
  } else if (request.kind === "previewUv") {
    const round = activeRound(snap);
    const result = round?.revisions.find(({ name }) => name === snap.active_revision) ?? round;
    if (!result?.uv_render) throw new Error("此模型没有 UV 预览，请先运行智能 UV 节点");
    openMaskOverlay(uvPreviewUrl(snap.id), `${snap.id.slice(0, 8)}_uv.webp`);
  } else if (request.kind === "previewSuper") {
    if (!snap.super_completions?.some(({ id }) => id === request.result)) throw new Error("超级补全结果不存在");
    superResults.value = request.result!;
    await showSuperResult();
  } else if (request.kind === "preview") {
    const names = resolveParts(snap, values.parts);
    if (values.explode !== undefined) {
      const explode = Number(values.explode);
      if (!Number.isFinite(explode) || explode < 0 || explode > 100) throw new Error("分离程度必须在 0–100 之间");
      const intensity = Number(values.intensity);
      const rotation = Number(values.rotation);
      const exposure = Number(values.exposure);
      if (!Number.isFinite(intensity) || intensity < 0 || intensity > 300 ||
          !Number.isFinite(rotation) || rotation < -180 || rotation > 180 ||
          !Number.isFinite(exposure) || exposure < 30 || exposure > 200) {
        throw new Error("环境光强度需在 0–300%，旋转在 −180–180°，曝光在 30–200%");
      }
      setExplodePercent(explode);
      setGridVisible(values.grid === "true");
      setWireframe(values.wireframe === "true");
      viewer.setSelection(names);
      viewer.setIsolation(values.isolate === "true");
      hdriEnabled.checked = values.hdri === "true";
      hdriEnabled.dispatchEvent(new Event("change"));
      for (const [input, value] of [[hdriIntensity, intensity], [hdriRotation, rotation], [hdriExposure, exposure]] as const) {
        input.value = String(value);
        input.dispatchEvent(new Event("input"));
      }
      renderPartCard();
    }
  }
  showWorkbench(true);
}

const initialProject = new URLSearchParams(location.search).get("project");
new WorkflowCanvas(workflowRoot, initialProject, {
  preview: previewWorkflowNode,
  showProject: showWorkbench,
  openSettings,
  openOpenAISettings: () => void openOpenAISettings(),
  async agent(project, message, showView) {
    const round = activeRound(project);
    if (!round) throw new Error("项目没有可用模型");
    const parts = (round.revisions.find(({ name }) => name === project.active_revision) ?? round).parts;
    const grouped = new Set(round.part_merges?.flatMap(({ part_names }) => part_names));
    const context = [
      ...parts.filter(({ name }) => !grouped.has(name)).map(({ name }) => ({ name, label: round.part_labels?.[name] ?? name })),
      ...(round.part_merges ?? []).map(({ name, label }) => ({ name, label: label ?? name })),
    ];
    const action = await instructCanvas(project.id, message, context, []);
    if (action.action === "reply") return action.message;
    if (showView && ["select", "isolate", "show_all", "reset", "explode", "grid", "wireframe"].includes(action.action)) {
      return showView(action);
    }
    await loadWorkflowProject(project.id);
    const status = await runCanvasAction(project, action);
    if (["select", "isolate", "show_all", "reset", "explode", "grid", "wireframe"].includes(action.action)) showWorkbench(true);
    return status;
  },
});

void (async () => {
  renderPhase("create");
  void refreshSettings();
  if (initialProject) {
    try {
      const snap = await getProject(initialProject);
      if (projectId) return;
      // 失败且无任何分割成果的项目已无内容可恢复，重开只会显示一条过期错误
      if ((snap.status === "failed" || snap.status === "cancelled") && !snap.active_round) {
        history.replaceState(null, "", location.pathname);
        return;
      }
      openProject(initialProject);
      receiveSnapshot(snap);
    } catch {
      history.replaceState(null, "", location.pathname);
    }
  }
})();
