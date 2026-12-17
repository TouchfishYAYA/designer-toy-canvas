import * as T from "three";
import { Editor } from "./editor";
import { detectAction } from "./fit";
import type { RigOutput } from "../src/workflowNodes";
import { FULL_CROP, drawReferenceCrop } from "./src/lib/imagePose/reference";
import { hashBytes } from "./src/lib/imagePose/schema";
import { applyParameters } from "./src/three/imagePose/solver";
import { mannequin } from "./mannequin";
import type { Frame, PoseAssets, PoseDraft } from "./drafts";
import { createImageField } from "../src/WorkflowImageField";

const el = <E extends HTMLElement = HTMLButtonElement>(id: string) => document.getElementById(id) as E;
const picker = el<HTMLSelectElement>("joint");
const profile = el<HTMLSelectElement>("profile");
const modelInput = el<HTMLInputElement>("model");
const crop = { ...FULL_CROP };
const send = (type: string, data: object = {}) => parent.postMessage({ type, ...data }, location.origin);
let editor: Editor;
let assets: PoseAssets;
let upstream: File | undefined;
let sourceHash: string | undefined;
let confirmed: Frame | undefined;
let busy = true;
let linkedRig = false;
let cropVersion = 0;
let cropBitmap: ImageBitmap | undefined;
const photo = () => upstream ?? assets.photo;

function status(text: string, error = false) {
  el("status").classList.toggle("error", error);
  el("status").textContent = text;
}
function update() {
  if (!editor || !assets) return;
  const label = (key: string) => Array.from(picker.options).find(o => o.value === key)?.text;
  el("move").disabled = !editor.canMove;
  el("rotate").disabled = el("reset").disabled = !editor.selected || editor.pinned;
  el("pin").disabled = !editor.canPin;
  el("pin").textContent = editor.pinned ? "解除固定" : "固定位置";
  el("move").setAttribute("aria-pressed", String(editor.canMove && editor.giz.mode === "translate"));
  el("rotate").setAttribute("aria-pressed", String(!!editor.selected && !editor.pinned && editor.giz.mode === "rotate"));
  el("undo").disabled = !editor.history.length;
  el("redo").disabled = !editor.future.length;
  el("baseline").disabled = !editor.baseline;
  el("detect").disabled = !photo();
  el("help").textContent = editor.pinned ? "此关节已固定，解锁后可移动。" :
    !editor.selected ? "点击圆点选择关节，拖动空白处旋转视角。" :
    editor.giz.mode === "rotate" ? "沿彩色弧线拖动，调整局部旋转。点击空白处取消选择。" :
    "拖中心点自由移动，拖箭头沿轴移动。手腕、脚踝会带动整条肢体。";
  el("pins").textContent = editor.pins.size ? "已固定 " + [...editor.pins.keys()].map(label).join("、") : "";
  el("notes").textContent = editor.notices.join(" ");
  el("model-name").textContent = el("model-name").title = assets.name;
  el("default").hidden = linkedRig || assets.name === "标准人偶";
}
function persist(files = false) {
  if (busy || !editor?.model || !assets) return;
  const draft: PoseDraft = {
    current: editor.state()!, baseline: editor.baseline, notices: editor.notices,
    pins: [...editor.pins].map(([key, p]) => [key, p.toArray()]),
    crop, profile: profile.value, sourceHash, confirmed,
  };
  send("pose-save", { draft, assets: files ? assets : undefined });
  update();
}

async function run(action: () => Promise<void>) {
  if (busy) return;
  busy = true;
  el("studio").inert = true;
  try {
    await action();
  } catch (e) {
    status(e instanceof Error ? e.message : "操作失败，请重试。", true);
  } finally {
    busy = false;
    el("studio").inert = false;
    update();
  }
}
function download(blob: Blob, name: string) {
  const a = document.createElement("a");
  a.download = name;
  a.href = URL.createObjectURL(blob);
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
}
function show(id: string, blob?: Blob) {
  const img = el<HTMLImageElement>(id);
  img.parentElement!.hidden = !blob;
  if (img.src) URL.revokeObjectURL(img.src);
  img.removeAttribute("src");
  if (blob) img.src = URL.createObjectURL(blob);
}
function resetDetection() {
  editor.notices = [];
  editor.baseline = undefined;
  assets.detected = undefined;
  assets.report = undefined;
  show("detected");
}
function drawCrop() {
  if (!cropBitmap) return;
  drawReferenceCrop(el<HTMLCanvasElement>("cropped").getContext("2d")!, cropBitmap,
    cropBitmap.width, cropBitmap.height, crop);
}
async function loadCrop() {
  const file = photo(), version = ++cropVersion;
  cropBitmap?.close();
  cropBitmap = undefined;
  el("crop").hidden = true;
  if (!file) return;
  try {
    const image = await createImageBitmap(file, { imageOrientation: "from-image" });
    if (version !== cropVersion) return image.close();
    cropBitmap = image;
    drawCrop();
    el("crop").hidden = false;
  } catch { status("无法预览动作图，请检查文件。", true); }
}
function renderPhoto() {
  el("photo").replaceChildren(createImageField({
    label: upstream ? "上游动作图" : "动作图", optional: !upstream, file: photo(), disabled: !!upstream,
    onChange(file) {
      assets.photo = file;
      resetDetection();
      Object.assign(crop, FULL_CROP);
      for (const slider of document.querySelectorAll<HTMLInputElement>("#margins input")) slider.value = "0";
      void loadCrop();
      status(file ? "可先裁剪到目标角色，再识别姿态。" : "已移除动作图，可继续手动调整。");
      persist(true);
    },
  }));
  for (const edge of Object.keys(crop) as (keyof typeof crop)[]) {
    const slider = document.createElement("input");
    slider.type = "range";
    slider.max = "45";
    slider.value = String(Math.round(crop[edge] * 100));
    slider.oninput = () => {
      crop[edge] = Number(slider.value) / 100;
      drawCrop();
    };
    slider.onchange = () => { resetDetection(); persist(true); };
    const label = document.createElement("label");
    label.append(({ left: "左", right: "右", top: "上", bottom: "下" })[edge], slider);
    el("margins").append(label);
  }
  void loadCrop();
}

async function recognize() {
  const file = photo();
  if (!file) return;
  status("正在本机识别姿态，首次加载可能需要一些时间…");
  const { report, hash, overlay, description } = await detectAction(file, crop);
  editor.fit(report, hash, profile.value === "cartoon");
  assets.detected = overlay;
  show("detected", overlay);
  el("report").textContent = assets.report = description;
  status(description + "，已应用姿态。请检查遮挡和朝向。");
}

async function loadModel(file?: File, saved?: PoseAssets) {
  if (file && !/\.(glb|fbx)$/i.test(file.name)) throw Error("请选择绑骨 GLB 或 FBX。");
  if (file && file.size > 150 * 1024 ** 2) throw Error("模型不能超过 150 MB。");
  status("正在检查骨架和蒙皮…");
  await editor.load(saved?.model ?? file ?? await mannequin());
  if (!file && !saved) {
    applyParameters(editor.model!.rig, {});
    editor.frame();
  }
  confirmed = undefined;
  assets = saved ?? { model: editor.model!.blob, name: file?.name ?? "标准人偶", photo: assets?.photo };
  show("snapshot", saved?.snapshot);
  show("detected", saved?.detected);
  el("report").textContent = saved?.report ?? "";
  status("模型已就绪。选择关节调整，或从动作图识别。");
}
function changeModel(file?: File) {
  void run(async () => {
    await loadModel(file);
  }).then(() => persist(true));
}

function bind() {
  modelInput.onchange = () => {
    const file = modelInput.files?.[0];
    modelInput.value = "";
    if (file) changeModel(file);
  };
  const pick = el("import");
  pick.onclick = () => modelInput.click();
  pick.ondragover = e => { e.preventDefault(); pick.classList.add("dragging"); };
  pick.ondragleave = () => pick.classList.remove("dragging");
  pick.ondrop = e => {
    e.preventDefault();
    pick.classList.remove("dragging");
    const files = e.dataTransfer?.files;
    if (files?.length === 1) changeModel(files[0]);
    else status("每次请拖入一个模型。", true);
  };
  el("default").onclick = () => changeModel();
  el("detect").onclick = () => void run(recognize).then(() => persist(true));
  profile.onchange = () => persist();
  el("move").onclick = () => { editor.mode("translate"); update(); };
  el("rotate").onclick = () => { editor.mode("rotate"); update(); };
  el("undo").onclick = () => editor.undo();
  el("redo").onclick = () => editor.undo(true);
  el("pin").onclick = () => editor.pin();
  el("frame").onclick = () => editor.frame();
  for (const op of ["reset", "baseline", "mirror"]) el(op).onclick = () => editor.modify(op);
  for (const item of document.querySelectorAll<HTMLButtonElement>("[data-view]"))
    item.onclick = () => editor.orient(item.dataset.view!);
  el("camera").onclick = () => confirmed && editor.restore(confirmed, false);
  el("restore").onclick = () => {
    if (!confirmed) return;
    editor.remember(editor.state()!.pose);
    editor.restore(confirmed);
    editor.select("");
  };
  el("png").onclick = () => void run(async () => download(await editor.snapshot(), "pose.png"));
  el("export").onclick = () => void run(async () => download(editor.export(), "pose.glb"));
  el("confirm").onclick = () => void run(async () => {
    const shot = await editor.snapshot();
    confirmed = editor.state();
    assets.snapshot = shot;
    busy = false;
    persist(true);
    send("pose-confirm", { file: new File([shot], "pose.png", { type: "image/png" }) });
  });
  window.addEventListener("keydown", e => {
    if (e.key === "Escape") send("pose-close");
    if (busy || !(e.ctrlKey || e.metaKey) || !["z", "y"].includes(e.key.toLowerCase())) return;
    e.preventDefault();
    editor.undo(e.shiftKey || e.key.toLowerCase() === "y");
  });
}
async function init(data: { source?: File; rig?: RigOutput; assets?: PoseAssets; draft?: PoseDraft }) {
  editor = new Editor(el<HTMLCanvasElement>("canvas"), picker, () => persist(), update);
  upstream = data.source;
  sourceHash = upstream && await hashBytes(await upstream.arrayBuffer());
  const rig = data.rig;
  linkedRig = !!rig;
  if (rig) {
    sourceHash = (sourceHash ?? "") + ":" + await hashBytes(await rig.model.arrayBuffer());
    el("import").hidden = true;
    document.querySelector(".sources section p")!.textContent = "使用上游骨架。更换角色请回到绑骨模型输入。";
  }
  const saved = rig && data.draft?.sourceHash !== sourceHash ? undefined : data.draft;
  await loadModel(rig?.model, saved ? data.assets : undefined);
  if (saved && data.assets) {
    editor.restore(saved.current);
    for (const [name, p] of saved.pins) editor.pins.set(name, new T.Vector3().fromArray(p));
    editor.select("");
    profile.value = saved.profile;
    if (sourceHash === saved.sourceHash) {
      editor.notices = saved.notices;
      editor.baseline = saved.baseline;
      confirmed = saved.confirmed;
      Object.assign(crop, saved.crop);
      status("已恢复本机姿态草稿。");
    } else {
      resetDetection();
      assets.snapshot = undefined;
      show("snapshot");
      status("动作图已变化，已保留手动姿态。请重新识别或确认。");
    }
  } else if (rig?.port === "posed") {
    editor.baseline = editor.state()!.pose;
    editor.notices = rig.notices ?? [];
    profile.value = rig.cartoon ? "cartoon" : "human";
    assets.detected = rig.overlay;
    assets.report = rig.report;
    el("report").textContent = rig.report ?? "";
    show("detected", rig.overlay);
    status("已载入上游姿态。调整关节和镜头后，确认输出姿态图。");
  }
  bind();
  renderPhoto();
  busy = false;
  el("studio").inert = false;
  persist(true);
}
el("studio").inert = true;
window.addEventListener("dragover", e => e.preventDefault());
window.addEventListener("drop", e => e.preventDefault());
window.addEventListener("message", function start(event) {
  if (event.source !== parent || event.origin !== location.origin || event.data?.type !== "pose-init") return;
  window.removeEventListener("message", start);
  void init(event.data).catch(e => status("无法打开编辑器 · " + e.message, true));
});
send("pose-ready");
