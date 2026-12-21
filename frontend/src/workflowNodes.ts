import {
  applySuperResult, completeProject, createImageMask, createProject, exportAndDownload, forkProject, getProject, readMaskCandidate, readPoseView,
  maskChat, mergeParts, recolorProject, resegmentProject, retryParts, segmentWithMask, segmentWithUploadedMask, smartUvProject,
  readProjectImage, superComplete, textureProject, type CanvasAction, type ModelQuality, type ProjectSnapshot, type SuperReference, type SuperViewSource,
} from "./api";

export type Port = "image" | "rig" | "posed" | "base" | "model" | "mask" | "super";
type Field = {
  key: string;
  label: string;
  type: "text" | "file" | "number" | "select";
  options?: readonly string[];
  initial?: string;
};
type Definition = {
  title: string;
  group: string;
  input?: Port;
  slots?: Record<string, { label: string; port: Port }>;
  additionalInputs?: readonly Port[];
  optionalInput?: boolean;
  output?: Port;
  fields?: Field[];
};

const text = (key: string, label: string): Field => ({ key, label, type: "text" });
const number = (key: string, label: string, initial: string): Field => ({ key, label, type: "number", initial });
const select = (key: string, label: string, ...options: string[]): Field =>
  ({ key, label, type: "select", options, initial: options[0] });
const file = (key: string, label: string): Field => ({ key, label, type: "file" });
const parts = text("parts", "选择部件");
const granularity = select("granularity", "分割粒度", "medium", "coarse", "fine");

export const PORT_LABELS: Record<Port, string> = { image: "图像", rig: "绑骨模型", posed: "可动模型", base: "基模", model: "分割模型", mask: "Mask 候选", super: "超级补全" };
const imageSlot = (label: string) => ({ label, port: "image" as const });
export const NODES = {
  image: { title: "参考图", group: "输入", output: "image", fields: [file("image", "参考图"), file("mask", "分割图")] },
  photo: { title: "图片输入", group: "输入", output: "image", fields: [
    select("role", "图片用途", "通用图片", "动作图", "外观图", "前视图", "后视图"), file("image", "图片"),
  ] },
  rig: { title: "绑骨模型输入", group: "输入", output: "rig" },
  pose: { title: "图片摆姿态", group: "姿态建模", output: "posed", slots: {
    action: imageSlot("动作图"), rig: { port: "rig", label: "绑骨模型" },
  }, fields: [select("profile", "拟合比例", "标准人体", "卡通短肢")] },
  poseStudio: { title: "模型操作台", group: "姿态建模", input: "posed", additionalInputs: ["rig"], output: "image" },
  front: { title: "生成前视图", group: "姿态建模", output: "image", slots: {
    pose: imageSlot("姿态图"), appearance: imageSlot("外观图"),
  }, fields: [select("analysis", "外观与动作分析", "标准生成", "Tripo 增强分析")] },
  back: { title: "生成后视图", group: "姿态建模", output: "image", slots: {
    front: imageSlot("前视图"), appearance: imageSlot("外观图"),
  } },
  multiview: { title: "Tripo 多视图建模", group: "姿态建模", output: "base", slots: {
    front: imageSlot("前视图"), back: imageSlot("后视图"),
  }, fields: [number("faces", "面数上限", "1500000")] },
  poseLegacy: { title: "姿态编辑（旧版）", group: "姿态建模", input: "image", optionalInput: true, output: "image" },
  imageMask: { title: "图像生成 Mask", group: "建模", input: "image", output: "image", fields: [
    { ...text("message", "划分描述"), initial: "按要独立制作的前景部件划分，每个部件使用不同纯色，背景与前景分开。" },
  ] },
  project: { title: "已有项目", group: "输入", output: "model", fields: [text("project", "项目 ID 或链接")] },
  baseProject: { title: "已有基模", group: "输入", output: "base", fields: [text("project", "项目 ID 或链接")] },
  generate: { title: "图片生成基模", group: "建模", input: "image", output: "base", fields: [
    select("quality", "模型质量", "high", "low"), text("faces", "面数上限（留空使用默认值）"),
    number("seed", "建模随机种子（可选）", ""), select("autoSize", "自动估算尺寸（米）", "false", "true"),
    select("geometryQuality", "高模几何细节", "standard", "detailed"),
  ] },
  segment: { title: "智能分割", group: "建模", input: "base", output: "model", fields: [granularity, text("hint", "分割提示")] },
  segmentUploaded: { title: "按图像 Mask 分割", group: "建模", input: "base", output: "model" },
  resegment: { title: "重新分割", group: "建模", input: "model", output: "model", fields: [granularity, text("hint", "分割提示")] },
  mask: { title: "对话生成 Mask", group: "建模", input: "model", output: "mask", fields: [text("message", "分割描述")] },
  applyMask: { title: "应用 Mask 分割", group: "建模", input: "mask", output: "model" },
  complete: { title: "补全模型", group: "建模", input: "model", output: "model" },
  retry: { title: "部件补全", group: "建模", input: "model", output: "model", fields: [parts] },
  merge: { title: "合并部件", group: "建模", input: "model", output: "model", fields: [parts] },
  dovetail: { title: "切割与燕尾榫", group: "建模", input: "model", additionalInputs: ["base"], optionalInput: true },
  super: { title: "超级补全", group: "建模", input: "model", output: "super", fields: [
    parts, select("source", "建模来源", "ai", "original", "model", "direct"), text("prompt", "部件补全提示词"),
  ] },
  applySuper: { title: "应用超级补全", group: "建模", input: "super", output: "model", fields: [
    text("superResult", "替换结果"),
    text("offset", "位移 XYZ（逗号分隔）"), text("rotation", "旋转 XYZ（度，逗号分隔）"), number("scale", "缩放", "1"),
  ] },
  uv: { title: "智能 UV", group: "材质", input: "model", output: "model", fields: [select("bake", "烘焙", "auto", "true", "false")] },
  texture: { title: "生成贴图", group: "材质", input: "model", output: "model", fields: [
    select("quality", "贴图质量", "detailed", "standard"), select("pbr", "PBR", "true", "false"),
  ] },
  recolor: { title: "顶点换色", group: "材质", input: "model", output: "model", fields: [text("seed", "颜色种子（可选）")] },
  agent: { title: "模型指令", group: "查看与导出", input: "model", output: "model", fields: [text("message", "模型指令")] },
  preview: { title: "3D 预览", group: "查看与导出", input: "model", output: "model", fields: [
    number("explode", "分离程度（0–100）", "0"), select("grid", "辅助网格", "false", "true"),
    select("wireframe", "网格线", "false", "true"), parts, select("isolate", "隔离部件", "false", "true"),
    select("hdri", "环境光", "true", "false"), number("intensity", "环境光强度（%）", "100"),
    number("rotation", "环境光旋转（度）", "0"), number("exposure", "曝光（%）", "100"),
  ] },
  previewBase: { title: "基模预览", group: "查看与导出", input: "base", output: "base" },
  previewCurrentMask: { title: "分割 Mask 预览", group: "查看与导出", input: "model" },
  previewMask: { title: "Mask 预览", group: "查看与导出", input: "mask" },
  previewUv: { title: "UV 预览", group: "查看与导出", input: "model" },
  previewSuper: { title: "补全比较", group: "查看与导出", input: "super" },
  export: { title: "导出模型", group: "查看与导出", input: "model", fields: [
    select("form", "导出形态", "combined", "merged", "single", "parts"),
    select("format", "文件格式", "glb", "obj", "fbx"), text("part", "单部件名或标签"),
  ] },
} satisfies Record<string, Definition>;

export type NodeKind = keyof typeof NODES;
export const definitions: Record<NodeKind, Definition> = NODES;
export const SUPER_COMPLETION_NODE_KINDS = new Set<NodeKind>(["super", "applySuper", "previewSuper"]);
export function inputSlots(kind: NodeKind) {
  const def = definitions[kind];
  if (def.slots) return Object.entries(def.slots).map(([key, s]) => ({ key, label: s.label, ports: [s.port] }));
  if (!def.input) return [];
  const ports = [def.input, ...(def.additionalInputs ?? [])];
  return [{ key: "input", label: ports.map(p => PORT_LABELS[p]).join(" / "), ports }];
}
export function acceptsInput(kind: NodeKind, port: Port | undefined, key?: string): boolean {
  return !!port && inputSlots(kind).some(s => (!key || key === s.key) && s.ports.includes(port));
}
export type NodeValues = Record<string, string>;
export type RigOutput = {
  port: "rig" | "posed"; model: File; photo?: File; overlay?: Blob; report?: string; notices?: string[]; cartoon?: boolean; project?: never;
};
export type NodeOutput =
  | RigOutput
  | { port: "image"; image: File; mask?: File; maskLabels?: Record<string, string>; project?: string }
  | { port: "base"; project: string }
  | { port: "model"; project: string }
  | { port: "mask"; project: string; candidate: number }
  | { port: "super"; project: string; result: string; results?: string[] };
export type ProjectOutput = Exclude<NodeOutput, { port: "image" } | RigOutput>;
export type PreviewRequest = { project: string; kind: "preview" | "previewBase" | "previewCurrentMask" | "previewMask" | "previewUv" | "previewSuper"; values: NodeValues; index?: number; result?: string };
export type WorkflowHost = {
  preview(request: PreviewRequest): Promise<void>;
  agent(project: ProjectSnapshot, message: string, showView?: (action: CanvasAction) => Promise<string>): Promise<string>;
};

export type TaskControl = { signal: AbortSignal; started(id: string): void };

type NodeProgress = (message: string, reference?: SuperReference) => void;

export async function waitForProject(id: string, progress: NodeProgress, signal?: AbortSignal): Promise<ProjectSnapshot> {
  const deadline = Date.now() + 45 * 60_000;
  let retries = 0;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    let snap: ProjectSnapshot | undefined;
    try {
      snap = await getProject(id, signal);
      retries = 0;
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof TypeError)) throw error;
      retries++;
      progress("连接中断，正在恢复进度…");
    }
    if (snap) {
      if (snap.status === "cancelled" || snap.cancel_requested) throw new DOMException("已停止", "AbortError");
      if (snap.status === "success") return snap;
      if (snap.status === "failed") throw new Error(snap.error || snap.message || "项目任务失败");
      progress(`${snap.message || "任务进行中"} · ${snap.progress}%`, snap.super_reference ?? undefined);
    }
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, Math.min(5000, 900 * (1 + retries)));
      signal?.addEventListener("abort", done, { once: true });
    });
  }
  throw new Error("任务等待超时，请在原项目中查看进度");
}

/** Also used on reload. Reading a task must never submit a second generation request. */
export async function resumeTask(kind: NodeKind, id: string, progress: NodeProgress,
  signal?: AbortSignal, image?: File): Promise<NodeOutput> {
  const output = await waitForProject(id, progress, signal);
  signal?.throwIfAborted();
  if (kind === "imageMask") {
    const index = output.mask_chat?.candidates;
    if (!index) throw new Error("未生成图像 Mask");
    const labels = output.mask_chat?.messages.find(({ candidate, label_colors }) => candidate === index && label_colors)?.label_colors;
    const [reference, mask] = await Promise.all([image ?? readProjectImage(id), readMaskCandidate(id, index)]);
    return { port: "image", project: id, image: reference, mask, maskLabels: labels };
  }
  if (kind === "front" || kind === "back") {
    return { port: "image", project: id, image: await readPoseView(id, kind) };
  }
  if (kind === "generate" || kind === "baseProject" || kind === "multiview") {
    if (!output.generation) throw new Error("项目没有可用基模");
    return { port: "base", project: id };
  }
  if (kind === "mask") {
    const candidate = output.mask_chat?.candidates;
    if (!candidate) throw new Error("未生成 Mask 候选");
    return { port: "mask", project: id, candidate };
  }
  if (kind === "super") {
    const results = output.super_batch_results ?? output.super_completions?.slice(-1).map(item => item.id);
    const result = results?.[0];
    if (!result) throw new Error("未生成超级补全结果");
    progress(output.message);
    return { port: "super", project: id, result, results };
  }
  if (!output.active_round) throw new Error("项目没有可用分割模型");
  return { port: "model", project: id };
}

export function partOptions(snap: ProjectSnapshot): { name: string; label: string }[] {
  const round = snap.rounds.find(({ name }) => name === snap.active_round);
  const revision = round?.revisions.find(({ name }) => name === snap.active_revision);
  const parts = revision?.parts ?? round?.parts ?? [];
  const names = new Set(parts.map(({ name }) => name));
  const groups = (round?.part_merges ?? []).filter(group => group.part_names.some(name => names.has(name)));
  const grouped = new Set(groups.flatMap(group => group.part_names));
  return [
    ...parts.filter(({ name }) => !grouped.has(name))
      .map(({ name }) => ({ name, label: round?.part_labels?.[name] || name })),
    ...groups.map(({ name, label }) => ({ name, label: label || name })),
  ];
}

export function resolveParts(snap: ProjectSnapshot, raw = ""): string[] {
  const options = partOptions(snap);
  return [...new Set(raw.split(/[,，]/).map((value) => value.trim()).filter(Boolean).flatMap((value) => {
    const key = value.toLowerCase();
    const exact = options.find(({ name }) => name.toLowerCase() === key);
    if (exact) return [exact.name];
    const matches = options.filter(({ label }) => label.toLowerCase() === key);
    if (!matches.length) throw new Error(`找不到部件「${value}」`);
    return matches.map(({ name }) => name);
  }))];
}

function required(value: string | undefined, message: string): string {
  if (!value?.trim()) throw new Error(message);
  return value.trim();
}

function vector(raw?: string): [number, number, number] {
  if (!raw?.trim()) return [0, 0, 0];
  const [x, y, z, extra] = raw.split(/[,，]/).map((value) => value.trim() ? Number(value) : NaN);
  if (extra !== undefined || ![x, y, z].every(Number.isFinite)) throw new Error("请填写三个以逗号分隔的数字");
  return [x, y, z];
}

export async function executeNode(
  kind: NodeKind, values: NodeValues, files: Partial<Record<string, File>>, input: NodeOutput | undefined,
  host: WorkflowHost, progress: NodeProgress, task?: TaskControl,
): Promise<NodeOutput | undefined> {
  if (SUPER_COMPLETION_NODE_KINDS.has(kind)) throw new Error("超级补全暂时停用");
  task?.signal.throwIfAborted();
  if (kind === "image" || kind === "photo") {
    if (!files.image) throw new Error("请在节点参数中选择参考图");
    return { port: "image", image: files.image, mask: files.mask };
  }
  if (kind === "project" || kind === "baseProject") {
    const source = required(values.project, "请输入项目 ID 或链接");
    const id = source.match(/^[a-f0-9]{32}$/i)?.[0] ?? new URL(source, location.href).searchParams.get("project");
    if (!id || !/^[a-f0-9]{32}$/i.test(id)) throw new Error("项目 ID 或链接无效");
    return resumeTask(kind, id, progress, task?.signal);
  }
  if (kind === "imageMask" && input?.port === "image") {
    const id = await createImageMask(input.image, required(values.message, "请输入部件划分描述"));
    task?.started(id);
    return resumeTask(kind, id, progress, task?.signal, input.image);
  }
  if (kind === "generate" && input?.port === "image") {
    const quality = values.quality as ModelQuality;
    const faceLimit = values.faces?.trim() ? Number(values.faces) : quality === "low" ? 10_000 : 100_000;
    if (!Number.isInteger(faceLimit) || faceLimit < (quality === "low" ? 50 : 1000) || faceLimit > (quality === "low" ? 20_000 : 1_500_000)) {
      throw new Error("面数超出范围。低模 50–20,000，高模 1,000–1,500,000");
    }
    const modelSeed = values.seed?.trim() ? Number(values.seed) : undefined;
    if (modelSeed !== undefined && (!Number.isInteger(modelSeed) || modelSeed < 0 || modelSeed > 2147483647)) {
      throw new Error("建模种子须为 0–2147483647 的整数");
    }
    const id = await createProject(input.image, { quality, faceLimit, granularity: "medium", maskImage: input.mask,
      maskLabels: input.maskLabels, generateOnly: true, modelSeed, autoSize: values.autoSize === "true",
      geometryQuality: quality === "high" && values.geometryQuality === "detailed" ? "detailed" : "standard" });
    task?.started(id);
    return resumeTask(kind, id, progress, task?.signal);
  }
  if (!input || input.port === "image" || "model" in input) throw new Error("请连接符合类型的上游节点");
  return executeProjectNode(kind, values, input, host, progress, task);
}

async function executeProjectNode(
  kind: NodeKind, values: NodeValues, input: ProjectOutput, host: WorkflowHost, progress: NodeProgress, task?: TaskControl,
): Promise<NodeOutput | undefined> {
  if (kind === "preview" || kind === "previewBase" || kind === "previewCurrentMask" || kind === "previewUv" || kind === "previewMask" || kind === "previewSuper") {
    await host.preview({
      kind, project: input.project, values,
      index: input.port === "mask" ? input.candidate : undefined,
      result: input.port === "super" ? input.result : undefined,
    });
    return kind === "preview" || kind === "previewBase" ? input : undefined;
  }
  const upstream = await getProject(input.project, task?.signal);
  task?.signal.throwIfAborted();
  if (upstream.status !== "success" || !(input.port === "base" ? upstream.generation : upstream.active_round)) {
    throw new Error("上游模型尚未就绪");
  }
  if (kind === "export") {
    const names = values.form === "single" ? resolveParts(upstream, values.part) : [];
    if (values.form === "single" && names.length !== 1) throw new Error("单部件导出需要指定一个部件");
    const warning = await exportAndDownload(upstream.id, values.form, values.format, names[0], task?.signal);
    if (warning) progress(warning);
    return;
  }

  const names = resolveParts(upstream, values.parts);
  if (kind === "retry" && !names.length) throw new Error("请选择至少一个要补全的部件");
  if (kind === "merge" && names.length < 2) throw new Error("请选择至少两个要合并的部件");
  if (kind === "super" && !names.length) throw new Error("请选择至少一个要超级补全的部件");
  const superPrompt = kind === "super" && values.source === "original" ? required(values.prompt, "请填写部件补全提示词") : "";
  if (kind === "recolor" && !upstream.active_revision) throw new Error("请先连接补全结果");
  const message = kind === "agent" || kind === "mask" ? required(values.message, "请输入指令") : "";
  progress("正在准备独立分支…");
  const project = await forkProject(upstream.id);
  task?.signal.throwIfAborted();
  const id = project.id;
  switch (kind) {
    case "segment":
    case "resegment": await resegmentProject(id, { granularity: values.granularity, hint: values.hint }); break;
    case "segmentUploaded": await segmentWithUploadedMask(id); break;
    case "mask": await maskChat(id, message); break;
    case "applyMask": await segmentWithMask(id); break;
    case "complete": await completeProject(id); break;
    case "retry": await retryParts(id, names); break;
    case "merge": await mergeParts(project, names); break;
    case "super": await superComplete(project, names, values.source as SuperViewSource, superPrompt); break;
    case "applySuper": {
      if (input.port !== "super") throw new Error("请连接超级补全结果");
      const scale = Number(values.scale);
      if (!Number.isFinite(scale) || scale <= 0 || scale > 10) throw new Error("缩放必须大于 0 且不超过 10");
      const results = input.results ?? [input.result];
      const selected = values.superResult ? [values.superResult] : results;
      if (selected.some(result => !results.includes(result))) throw new Error("请重新选择要应用的补全结果");
      const placement = { offset: vector(values.offset), rotation: vector(values.rotation), scale };
      for (const result of selected) {
        task?.signal.throwIfAborted();
        await applySuperResult(id, result, placement);
      }
      break;
    }
    case "uv": await smartUvProject(id, values.bake === "auto" ? undefined : values.bake === "true"); break;
    case "texture": await textureProject(id, { pbr: values.pbr === "true", quality: values.quality }); break;
    case "recolor": {
      const seed = values.seed?.trim() ? Number(values.seed) : undefined;
      if (seed !== undefined && !Number.isSafeInteger(seed)) throw new Error("颜色种子必须为整数");
      await recolorProject(id, seed);
      break;
    }
    case "agent": progress(await host.agent(project, message)); break;
    default: throw new Error("该节点无法处理模型输入");
  }
  task?.started(id);
  return resumeTask(kind, id, progress, task?.signal);
}
