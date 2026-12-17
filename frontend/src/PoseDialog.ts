import { base } from "./workspace";
import type { RigOutput } from "./workflowNodes";
import { readDraft, writeDraft } from "../pose/drafts";

/** The embedded editor has its own Three.js version and WebGL lifetime.
 * Only the explicitly confirmed, clean PNG may become a workflow output. */
export function openPoseDialog(root: HTMLElement, id: string, source?: File, signal?: AbortSignal, rig?: RigOutput) {
  signal?.throwIfAborted();
  const dialog = document.createElement("dialog");
  dialog.className = "node-preview pose-dialog";
  const title = rig ? "模型操作台" : "图片摆姿态";
  dialog.setAttribute("aria-label", title);
  dialog.innerHTML = `<header><h2>${title}</h2><span role="status">正在打开编辑器…</span>
    <button type="button" class="workflow-button">关闭</button></header>`;
  const status = dialog.querySelector("span")!;
  const frame = document.createElement("iframe");
  frame.title = "三维姿态编辑器";
  frame.src = base + "pose/index.html";
  dialog.querySelector("button")!.onclick = () => dialog.close();
  const events = new AbortController();
  const close = () => dialog.close();
  const warn = () => { status.textContent = "草稿保存失败，请及时导出 GLB"; };
  return new Promise<File | undefined>(resolve => {
    let result: File | undefined;
    dialog.onclose = () => {
      events.abort();
      signal?.removeEventListener("abort", close);
      dialog.remove();
      resolve(result);
    };
    signal?.addEventListener("abort", close, { once: true });
    window.addEventListener("message", async event => {
      if (event.origin !== location.origin || event.source !== frame.contentWindow || !dialog.open) return;
      const data = event.data;
      if (data?.type === "pose-ready") {
        const saved = await readDraft(id).catch(() => undefined);
        if (!dialog.open) return;
        if (!saved) warn();
        else status.textContent = saved.draft ? "已读取本机草稿" : "草稿保存在当前浏览器";
        frame.contentWindow?.postMessage({ type: "pose-init", source, rig, ...saved }, location.origin);
      } else if (data?.type === "pose-save") {
        void writeDraft(id, data.draft, data.assets).then(() => {
          status.textContent = "草稿已保存";
        }, warn);
      } else if (data?.type === "pose-confirm" && data.file instanceof File && data.file.type === "image/png") {
        result = data.file;
        close();
      } else if (data?.type === "pose-close") close();
    }, { signal: events.signal });
    root.append(dialog);
    dialog.append(frame);
    dialog.showModal();
  });
}
