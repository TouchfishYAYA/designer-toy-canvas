import { apiRoot } from "./workspace";
/** 智能分割后端 API 客户端（/api 由 Vite 代理或同源后端伺服）。 */

import { tripoFetch } from "./tripoSession";

export interface PartInfo {
  name: string;
  vertices: number;
  faces: number;
  color: [number, number, number] | null;
}

export interface Revision {
  dovetail_cuts?: DovetailCut[];
  dovetail_sources?: Record<string, string>;
  name: string;
  task_id: string;
  part_names: string[] | null;
  completion_mode: string;
  palette_seed: number | null;
  completed_glb: string;
  assembled_glb: string;
  rendered_image: string | null;
  /** 生成贴图后的 GLB 路径（models/texture 产物），未生成为空。 */
  textured_glb?: string | null;
  smart_uv_glb?: string | null;
  uv_render?: string | null;
  parts: PartInfo[];
  credits: number;
}

export interface DovetailCut {
  a: string; b: string; center: number[]; radius: number;
  n: number[]; u: number[]; v: number[]; keyed: boolean;
}

export interface DovetailMesh {
  name: string; source: string; positions: number[]; indices: number[];
}

export function saveDovetail(snap: ProjectSnapshot, partNames: string[], meshes: DovetailMesh[], cuts: DovetailCut[]): Promise<ProjectSnapshot> {
  return request(`/api/projects/${snap.id}/dovetail`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ round_name: snap.active_round, revision_name: snap.active_revision,
      part_merges: snap.rounds.find(r => r.name === snap.active_round)?.part_merges ?? [], part_names: partNames, meshes, cuts }),
  });
}

export interface SegmentRound {
  name: string;
  seg_type: string;
  hint: string | null;
  /** mask 轮次为 null：划分由 Mask 决定，粒度不参与。 */
  granularity: string | null;
  task_id: string;
  seg_task_id: string;
  prompt: string | null;
  part_labels?: Record<string, string>;
  segment_glb: string;
  viewer_glb: string;
  mask_image: string | null;
  /** 未补全就直接贴图时的产物路径（models/texture），未生成为空。 */
  textured_glb?: string | null;
  smart_uv_glb?: string | null;
  uv_render?: string | null;
  parts: PartInfo[];
  credits: number;
  revisions: Revision[];
  part_merges?: { name: string; part_names: string[]; label?: string; color?: PartInfo["color"] }[];
}

export interface MaskChatMessage {
  role: "user" | "assistant" | "error";
  text: string;
  candidate?: number;
  /** role=error 时携带失败的原指令，供「重试」直接重发。 */
  retry?: string;
  label_colors?: Record<string, string>;
}

export interface MaskChat {
  messages: MaskChatMessage[];
  candidates: number;
  credits?: number;
}

export type SuperViewSource = "ai" | "model" | "direct" | "original";
export type SuperReference = { id: string; label: string; approved: boolean };

export interface ProjectSnapshot {
  super_reference?: SuperReference | null;
  super_batch_results?: string[];
  super_completions?: { id: string; label: string; round_name: string; part_names: string[]; view_source?: SuperViewSource;
    comparison?: { iou: number }; comparison_error?: string; crop_json?: string | null }[];
  id: string;
  name: string;
  status: "running" | "success" | "failed" | "cancelled";
  cancel_requested?: boolean;
  stage: string;
  progress: number;
  message: string;
  error: string | null;
  generation: Record<string, unknown> | null;
  input_mask_path?: string | null;
  input_mask_labels?: Record<string, string>;
  mask_chat?: MaskChat | null;
  rounds: SegmentRound[];
  active_round: string | null;
  active_revision: string | null;
  active_repair?: string;
  repair_runs?: RepairRun[];
  credits: number;
}

export interface RepairRun {
  id: string;
  binding: { round_name: string; revision_name: string | null; part_merges: NonNullable<SegmentRound["part_merges"]> };
  status: string;
  part_count: number;
  part_labels: Record<string, string>;
  error?: string;
  applied_revision?: string;
  manual_review?: {part_names: string[]; status: string; assembly_status: string};
  report?: {
    status: string; candidate: boolean; reference: boolean; reference_error?: string; reference_driven?: boolean;
    parts: {name: string; status: string; issues: string[]; before?: {boundary_edges: number};
      after?: {watertight: boolean}; surface_p95_ratio?: number; strategy?: string;
      paired_surface?: boolean; self_intersections?: {proper_pairs: number; coplanar_pairs: number};
      added_faces?: number; removed_faces?: number; surface_max_ratio?: number;
      cavity?: {removed_volume_ratio: number}; plan?: {reason?: string} | null}[];
    collisions: {a: string; b: string; volume: number}[];
    unchecked_parts: string[]; path_status: string; limits: string;
  };
}

export const repairArtifactUrl = (id: string, run: string, kind: string): string =>
  `${apiRoot}/projects/${id}/repairs/${run}/${kind}`;

export function startRepair(snap: ProjectSnapshot, reference: boolean, referenceRunId?: string): Promise<ProjectSnapshot> {
  return tripoRequest(`${apiRoot}/projects/${snap.id}/repairs`, {method: "POST", headers: {"Content-Type": "application/json"},
    body: JSON.stringify({round_name: snap.active_round, revision_name: snap.active_revision,
      part_merges: snap.rounds.find(r => r.name === snap.active_round)?.part_merges ?? [], generate_reference: reference,
      reference_run_id: referenceRunId})});
}
export function repairAction(id: string, run: string, action: "resume" | "apply" | "restore"): Promise<ProjectSnapshot> {
  return tripoRequest(`${apiRoot}/projects/${id}/repairs/${run}/${action}`, {method: "POST"});
}

export function adoptRepair(id: string, run: string, parts: string[]): Promise<ProjectSnapshot> {
  return tripoRequest(`${apiRoot}/projects/${id}/repairs/${run}/adopt`, {method: "POST", headers: {"Content-Type":"application/json"},
    body: JSON.stringify({part_names: parts, accept_unchecked: true})});
}

export interface Settings {
  mock: boolean;
  chat_model: string;
}

function request<T>(url: string, init?: RequestInit): Promise<T> {
  return parseResponse(fetch(url, init));
}

function tripoRequest<T>(url: string, init: RequestInit): Promise<T> {
  return parseResponse(tripoFetch(url, init));
}

async function parseResponse<T>(pending: Promise<Response>): Promise<T> {
  const resp = await pending;
  if (!resp.ok) {
    let detail = `HTTP ${resp.status}`;
    try {
      detail = (await resp.json()).detail ?? detail;
    } catch {
      /* 保留默认 detail */
    }
    throw new Error(detail);
  }
  return resp.json() as Promise<T>;
}

export interface SegmentOptions {
  hint?: string;
  granularity: string;
}

export type ModelQuality = "high" | "low";

/** 创建项目：用原图建模并分割；可直接上传 Mask 作为分割参考。 */
export async function createProject(
  image: File,
  options: SegmentOptions & {
    quality?: ModelQuality;
    faceLimit: number;
    maskImage?: File;
    maskLabels?: Record<string, string>;
    modelSeed?: number;
    autoSize?: boolean;
    geometryQuality?: "standard" | "detailed";
    generateTexture?: boolean;
    generateOnly?: boolean;
    texturePbr?: boolean;
    textureQuality?: "standard" | "detailed";
  },
  name?: string,
): Promise<string> {
  const fd = new FormData();
  fd.append("image", image);
  if (options.maskImage) fd.append("mask_image", options.maskImage);
  if (options.maskLabels) fd.append("mask_labels", JSON.stringify(options.maskLabels));
  if (options.modelSeed !== undefined) fd.append("model_seed", String(options.modelSeed));
  if (options.autoSize) fd.append("auto_size", "true");
  if (options.geometryQuality) fd.append("geometry_quality", options.geometryQuality);
  if (name) fd.append("name", name);
  if (options.hint) fd.append("hint", options.hint);
  fd.append("granularity", options.granularity);
  fd.append("quality", "low");
  fd.append("face_limit", String(options.faceLimit));
  fd.append("generate_texture", String(options.generateTexture ?? false));
  fd.append("generate_only", String(options.generateOnly ?? false));
  fd.append("texture_pbr", String(options.texturePbr ?? true));
  fd.append("texture_quality", options.textureQuality ?? "detailed");
  const result = await tripoRequest<{ project_id: string }>(apiRoot + "/projects", { method: "POST", body: fd });
  return result.project_id;
}

/** 重新智能分割：换提示词/粒度，对同一基模重分割。 */
export async function resegmentProject(projectId: string, options: SegmentOptions): Promise<void> {
  await tripoRequest(`${apiRoot}/projects/${projectId}/resegment`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ hint: options.hint ?? null, granularity: options.granularity }),
  });
}

export async function completeProject(projectId: string): Promise<void> {
  await tripoRequest(`${apiRoot}/projects/${projectId}/complete`, { method: "POST" });
}

export async function retryParts(projectId: string, partNames: string[]): Promise<void> {
  await tripoRequest(`${apiRoot}/projects/${projectId}/retry`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ part_names: partNames }),
  });
}

export async function superComplete(project: ProjectSnapshot, partNames: string[], viewSource: SuperViewSource = "ai", prompt = ""): Promise<void> {
  await tripoRequest(`${apiRoot}/projects/${project.id}/super-complete`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ part_names: partNames, round_name: project.active_round, revision_name: project.active_revision, view_source: viewSource, prompt }),
  });
}

export const superReferenceUrl = (project: string, reference: string): string =>
  `${apiRoot}/projects/${project}/super-reference/${reference}`;

export const approveSuperReference = (project: string, reference: string): Promise<{ ok: boolean }> =>
  request(`${superReferenceUrl(project, reference)}/approve`, { method: "POST" });

export interface SuperPlacement {
  offset: [number, number, number];
  rotation: [number, number, number];
  scale: number;
}

export const superArtifactUrl = (projectId: string, resultId: string, artifact: "image" | "model" | "scene" | "placed" | "comparison" | "comparison-source" | "comparison-report" | "crop", placement?: SuperPlacement): string =>
  `${apiRoot}/projects/${projectId}/super-completions/${resultId}/${artifact}${placement ? `?placement=${encodeURIComponent(JSON.stringify(placement))}` : ""}`;

export const applySuperResult = (projectId: string, resultId: string, placement: SuperPlacement): Promise<ProjectSnapshot> =>
  request(`${apiRoot}/projects/${projectId}/super-completions/${resultId}/apply`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(placement),
  });

export function mergeParts(
  project: ProjectSnapshot, partNames: string[],
): Promise<{ project: ProjectSnapshot; part_name: string }> {
  return request(`${apiRoot}/projects/${project.id}/merge-parts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      part_names: partNames, round_name: project.active_round, revision_name: project.active_revision,
    }),
  });
}

export async function recolorProject(projectId: string, seed?: number): Promise<PartInfo[]> {
  const result = await request<{ parts: PartInfo[]; seed: number }>(
    `${apiRoot}/projects/${projectId}/recolor`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seed: seed ?? null }),
    },
  );
  return result.parts;
}

export const getProject = (projectId: string, signal?: AbortSignal): Promise<ProjectSnapshot> =>
  request(`${apiRoot}/projects/${projectId}`, { signal });

export type TaskRecord = Pick<ProjectSnapshot, "id" | "stage" | "status" | "progress" | "message"> & {
  updated: number; output: "base" | "model" | "image" | "front" | "back"; stopping: boolean; has_input: boolean;
};

export const recentProjects = (): Promise<TaskRecord[]> => request(apiRoot + "/projects");
export const cancelProject = (id: string): Promise<{ status: string }> =>
  request(`${apiRoot}/projects/${id}/cancel`, { method: "POST", keepalive: true });

export async function readProjectImage(id: string, mask = false): Promise<File> {
  const response = await fetch(`${apiRoot}/projects/${id}/input-image${mask ? "?mask=true" : ""}`);
  if (!response.ok) throw new Error("无法读取历史参考图");
  const blob = await response.blob();
  const ext = blob.type.split("/")[1] || "png";
  return new File([blob], `${mask ? "mask" : "reference"}.${ext}`, { type: blob.type });
}

export const forkProject = (projectId: string): Promise<ProjectSnapshot> =>
  request(`${apiRoot}/projects/${projectId}/fork`, { method: "POST" });

export type CanvasAction =
  | { action: "reset" | "show_all" | "complete" | "smart_uv" | "apply_mask" }
  | { action: "explode"; percent: number }
  | { action: "grid" | "wireframe"; visible: boolean }
  | { action: "select" | "isolate"; names: string[] }
  | { action: "texture"; pbr: boolean; quality: "standard" | "detailed" }
  | { action: "resegment"; granularity: "coarse" | "medium" | "fine"; hint?: string | null }
  | { action: "generate_mask" | "reply"; message: string };

export function instructCanvas(
  projectId: string, message: string, parts: { name: string; label: string }[], selection: string[],
): Promise<CanvasAction> {
  return tripoRequest(`${apiRoot}/projects/${projectId}/canvas-agent`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message, parts, selection }),
  });
}

export type WorkflowOperation =
  | { action: "add"; id: string; kind: string; values: Record<string, string> }
  | { action: "configure"; id: string; values: Record<string, string> }
  | { action: "connect"; source: string; target: string; slot?: string };
export type WorkflowPlan = { message: string; operations: WorkflowOperation[] };

export function planWorkflow(message: string, nodes: { id: string; kind: string }[],
  edges: { source: string; target: string; slot?: string }[], catalog: Record<string, unknown>): Promise<WorkflowPlan> {
  return tripoRequest(apiRoot + "/workflow-agent", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message, nodes, edges, catalog }),
  });
}

export function subscribeProject(
  projectId: string,
  onSnapshot: (snap: ProjectSnapshot) => void,
  onError?: () => void,
): () => void {
  const source = new EventSource(`${apiRoot}/projects/${projectId}/events`);
  source.onmessage = (event) => onSnapshot(JSON.parse(event.data) as ProjectSnapshot);
  if (onError) source.onerror = onError;
  return () => source.close();
}

export const modelUrl = (projectId: string): string =>
  `${apiRoot}/projects/${projectId}/model?t=${Date.now()}`;
export const maskUrl = (projectId: string): string =>
  `${apiRoot}/projects/${projectId}/mask?t=${Date.now()}`;
export const maskCandidateUrl = (projectId: string, index: number): string =>
  `${apiRoot}/projects/${projectId}/mask-candidate/${index}`;

export async function createImageMask(image: File, message: string): Promise<string> {
  const body = new FormData();
  body.append("image", image);
  body.append("message", message);
  const response = await tripoRequest<{ project_id: string }>(apiRoot + "/image-mask", { method: "POST", body });
  return response.project_id;
}

export async function createPoseView(side: "front" | "back", appearance: File, guide: File, analyze: boolean) {
  const body = new FormData();
  body.append("appearance", appearance);
  body.append("guide", guide);
  body.append("analyze", String(analyze));
  return (await tripoRequest<{ project_id: string }>(`${apiRoot}/pose/views/${side}`, { method: "POST", body })).project_id;
}

export async function readPoseView(id: string, side: string): Promise<File> {
  const response = await fetch(`${apiRoot}/projects/${id}/view`);
  if (!response.ok) throw new Error("无法读取生成的角色视图");
  return new File([await response.blob()], side + ".png", { type: "image/png" });
}

export async function createMultiview(front: File, back: File, faces: number) {
  const body = new FormData();
  body.append("front", front);
  body.append("back", back);
  body.append("face_limit", String(faces));
  body.append("confirmed", "true");
  return (await tripoRequest<{ project_id: string }>(apiRoot + "/pose/multiview", { method: "POST", body })).project_id;
}

export async function readMaskCandidate(id: string, candidate: number): Promise<File> {
  const response = await fetch(maskCandidateUrl(id, candidate));
  if (!response.ok) throw new Error(`读取图像 Mask 失败（HTTP ${response.status}）`);
  return new File([await response.blob()], "generated-mask.png", { type: "image/png" });
}
export const texturedModelUrl = (projectId: string): string =>
  `${apiRoot}/projects/${projectId}/textured-model?t=${Date.now()}`;
export const uvPreviewUrl = (projectId: string): string =>
  `${apiRoot}/projects/${projectId}/uv-preview?t=${Date.now()}`;

export interface TextureOptions {
  /** 输出 PBR 材质（金属度/粗糙度贴图）。 */
  pbr: boolean;
  /** standard 标准 | detailed 高质量。 */
  quality: string;
}

/** 智能重展 UV（POST /mesh/uv）。bake 省略时由服务端按是否已有贴图决定。 */
export async function smartUvProject(
  projectId: string,
  bake?: boolean,
): Promise<void> {
  await tripoRequest(`${apiRoot}/projects/${projectId}/smart-uv`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ bake: bake ?? null }),
  });
}

/** 生成贴图（models/texture）：已补全贴到修订，否则贴到分割结果。 */
export async function textureProject(
  projectId: string,
  options: TextureOptions,
): Promise<void> {
  await tripoRequest(`${apiRoot}/projects/${projectId}/texture`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pbr: options.pbr, texture_quality: options.quality }),
  });
}

/** 对话生成分割 Mask 候选（图生图）。retry 表示重发上一条失败指令。 */
export async function maskChat(
  projectId: string,
  message: string,
  retry = false,
): Promise<void> {
  await tripoRequest(`${apiRoot}/projects/${projectId}/mask-chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message, retry }),
  });
}

/** 用最新 Mask 候选作 ref_image 重新分割当前基模。 */
export async function segmentWithMask(projectId: string): Promise<void> {
  await tripoRequest(`${apiRoot}/projects/${projectId}/segment-with-mask`, { method: "POST" });
}

export async function segmentWithUploadedMask(projectId: string): Promise<void> {
  await tripoRequest(`${apiRoot}/projects/${projectId}/segment-uploaded-mask`, { method: "POST" });
}

/** 导出并触发浏览器下载；返回可选的服务端警告文案。 */
export async function exportAndDownload(
  projectId: string,
  form: string,
  format: string,
  partName?: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const send = format === "fbx" ? tripoFetch : fetch;
  const resp = await send(`${apiRoot}/projects/${projectId}/export`, {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ form, format, part_name: partName ?? null }),
  });
  if (!resp.ok) {
    let detail = `HTTP ${resp.status}`;
    try {
      detail = (await resp.json()).detail ?? detail;
    } catch {
      /* 保留默认 detail */
    }
    throw new Error(detail);
  }
  const warning = resp.headers.get("X-Export-Warning");
  const blob = await resp.blob();
  const disposition = resp.headers.get("Content-Disposition") ?? "";
  const match = /filename\*?=(?:UTF-8''|"?)([^";]+)/i.exec(disposition);
  const filename = match ? decodeURIComponent(match[1]) : `export.${format}`;
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.click();
  URL.revokeObjectURL(link.href);
  return warning ? decodeURIComponent(warning) : null;
}

export const getSettings = (): Promise<Settings> => request(apiRoot + "/settings");
