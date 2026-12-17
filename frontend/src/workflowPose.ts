import { createMultiview, createPoseView } from "./api";
import { openPoseDialog } from "./PoseDialog";
import { resumeTask, type NodeKind, type NodeOutput, type NodeValues, type RigOutput, type TaskControl } from "./workflowNodes";

export function rigField(current: File | undefined, disabled: boolean, change: (model?: File) => void) {
  const root = document.createElement("div");
  root.className = "workflow-rig";
  root.innerHTML = `<div class="workflow-upload-box">
    <input type="file" hidden accept=".glb,.fbx">
    <button type="button" class="workflow-upload-pick">
      <span class="workflow-upload-prompt">
        <svg aria-hidden="true" width="32" height="32" viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="1.6">
          <circle cx="16" cy="5" r="3"/><path d="M16 8v11m-11-7h22M10 28l6-9 6 9"/>
          <circle cx="5" cy="12" r="2"/><circle cx="27" cy="12" r="2"/><circle cx="16" cy="19" r="2"/>
        </svg><b></b><small>GLB · FBX · 150 MB 以内</small>
      </span></button></div>
    <p class="workflow-file-name"></p><div class="workflow-upload-error" role="alert"></div>
    <button class="workflow-button" type="button">使用标准人偶</button>
    <button class="workflow-button" type="button">移除模型</button>`;
  const input = root.querySelector("input")!;
  const [pick, standard, remove] = root.querySelectorAll("button");
  root.querySelector("b")!.textContent = current ? "点击或拖入更换模型" : "点击或拖入绑骨模型";
  const info = root.querySelector("p")!;
  info.textContent = current?.name ?? "需要带蒙皮的双足骨架，贴图请内嵌。";
  remove.hidden = !current;
  const error = root.querySelector<HTMLElement>("[role=alert]")!;
  const box = root.querySelector(".workflow-upload-box")!;
  const lock = (state: boolean) => { input.disabled = pick.disabled = standard.disabled = remove.disabled = state; };
  lock(disabled);
  async function load(file?: File) {
    if (pick.disabled) return;
    lock(true);
    error.textContent = "";
    info.textContent = "正在检查骨架和蒙皮…";
    try {
      if (file && !/\.(glb|fbx)$/i.test(file.name)) throw Error("请选择 GLB 或 FBX 文件");
      if (file && file.size > 150 * 1024 ** 2) throw Error("模型不能超过 150 MB");
      const { normalizeRig } = await import("../pose/fit");
      const model = await normalizeRig(file);
      if (root.isConnected) change(model);
    } catch (e) {
      error.textContent = e instanceof Error ? e.message : "模型导入失败";
      info.textContent = current?.name ?? "";
    } finally { lock(disabled); }
  }
  pick.onclick = () => input.click();
  input.onchange = () => {
    const file = input.files?.[0];
    input.value = "";
    if (file) void load(file);
  };
  standard.onclick = () => void load();
  remove.onclick = () => change();
  box.addEventListener("dragover", e => {
    e.preventDefault();
    if (!pick.disabled) box.classList.add("dragging");
  });
  box.addEventListener("dragleave", () => box.classList.remove("dragging"));
  box.addEventListener("drop", e => {
    e.preventDefault();
    box.classList.remove("dragging");
    const files = (e as DragEvent).dataTransfer?.files;
    if (files?.length === 1) void load(files[0]);
    else error.textContent = "每次请拖入一个模型";
  });
  return root;
}

function reviewViews(root: HTMLElement, front: File, back: File, signal: AbortSignal) {
  signal.throwIfAborted();
  const dialog = document.createElement("dialog");
  dialog.className = "workflow-view-review";
  dialog.setAttribute("aria-label", "确认前后视图");
  dialog.innerHTML = `<h2>确认前后视图</h2>
    <p>检查角色外观、动作和比例是否一致。确认后会向 Tripo 提交两张图片并消耗建模积分。</p>
    <div><figure><img alt="前视图"><figcaption>前视图</figcaption></figure>
    <figure><img alt="后视图"><figcaption>后视图</figcaption></figure></div>
    <form method="dialog"><button class="workflow-button" value="cancel" autofocus>返回调整</button>
    <button class="workflow-button workflow-primary" value="ok" disabled>确认并生成模型</button></form>`;
  const urls = [front, back].map(f => URL.createObjectURL(f));
  const images = [...dialog.querySelectorAll("img")];
  images.forEach((image, i) => image.src = urls[i]);
  const cancel = () => dialog.close("cancel");
  return new Promise<boolean>(resolve => {
    signal.addEventListener("abort", cancel, { once: true });
    dialog.onclose = () => {
      signal.removeEventListener("abort", cancel);
      urls.forEach(url => URL.revokeObjectURL(url));
      dialog.remove();
      resolve(dialog.returnValue === "ok");
    };
    root.append(dialog);
    dialog.showModal();
    void Promise.all(images.map(i => i.decode())).then(() => {
      dialog.querySelector<HTMLButtonElement>('[value="ok"]')!.disabled = false;
    }, () => { dialog.querySelector("p")!.textContent = "无法预览图片，请返回检查输入。"; });
  });
}

export async function runPoseCard(root: HTMLElement, node: { id: string; kind: NodeKind; values: NodeValues },
  inputs: Record<string, NodeOutput>, progress: (message: string) => void, task: TaskControl): Promise<NodeOutput> {
  const { signal } = task;
  function photo(key: string) {
    const value = inputs[key];
    if (value?.port !== "image") throw Error("请连接所需图片");
    return value.image;
  }
  function rig(key: string): RigOutput {
    const value = inputs[key];
    if (!value || !("model" in value)) throw Error("请连接绑骨模型或可动模型");
    return value;
  }
  if (node.kind === "pose") {
    const { fitAction } = await import("../pose/fit");
    return fitAction(photo("action"), rig("rig").model, node.values.profile === "卡通短肢", signal, progress);
  }
  if (node.kind === "poseStudio" || node.kind === "poseLegacy") {
    const source = node.kind === "poseStudio" ? rig("input") : undefined;
    progress("等待确认姿态图…");
    const image = await openPoseDialog(root, node.id, source ? source.photo : inputs.input && photo("input"), signal, source);
    if (!image) throw new DOMException("未确认姿态图", "AbortError");
    return { port: "image", image };
  }
  let id: string;
  if (node.kind === "front" || node.kind === "back") {
    progress("提交 Tripo 图像任务…");
    id = await createPoseView(node.kind, photo("appearance"), photo(node.kind === "front" ? "pose" : "front"),
      node.values.analysis === "Tripo 增强分析");
  } else if (node.kind === "multiview") {
    const faces = Number(node.values.faces);
    if (!Number.isInteger(faces) || faces < 1000 || faces > 1500000) throw Error("面数上限应在 1,000 到 1,500,000 之间");
    const front = photo("front"), back = photo("back");
    progress("等待检查前后视图…");
    if (!await reviewViews(root, front, back, signal)) throw new DOMException("未确认前后视图", "AbortError");
    signal.throwIfAborted();
    id = await createMultiview(front, back, faces);
  } else throw Error("未知姿态节点");
  task.started(id);
  return resumeTask(node.kind, id, progress, signal);
}
