import { apiRoot } from "../src/workspace";
import { drawDetection, type Detection } from "./detection-preview";
import { prepareReference, FULL_CROP } from "./src/lib/imagePose/reference";
import { observation } from "./editor";
import { disposeScene, loadPoseModel, exportPosedGLB } from "./src/three/imagePose/model";
import { fitPose } from "./src/three/imagePose/solver";
import { applyPose } from "./src/three/imagePose/rig";
import type { RigOutput } from "../src/workflowNodes";

export async function detectAction(file: File, crop = FULL_CROP, signal?: AbortSignal) {
  const { blob, hash } = await prepareReference(file, crop);
  const data = new FormData();
  data.append("image", blob, "pose.png");
  const timeout = AbortSignal.timeout(180000);
  const response = await fetch(apiRoot + "/pose/detect", {
    method: "POST", body: data, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    throw Error(typeof result?.detail === "string" ? result.detail : "姿态识别失败，请检查本地服务。");
  }
  const report: Detection = await response.json();
  const overlay = await drawDetection(blob, report);
  const description = (report.detector === "human17" ? "真人 17 点" : "卡通 22 点") +
    " · 检测到 " + report.count + " 个角色";
  return { report, hash, overlay, description };
}

// Keep the skin, skeleton and materials in the output. A screen capture only
// becomes an image port after the user confirms it in the downstream studio.
export async function fitAction(photo: File, rig: File, cartoon: boolean, signal: AbortSignal,
  progress: (message: string) => void): Promise<RigOutput> {
  progress("检查骨架和蒙皮…");
  const model = await loadPoseModel(rig);
  try {
    signal.throwIfAborted();
    progress("本机识别动作…");
    const { report, hash, overlay, description } = await detectAction(photo, FULL_CROP, signal);
    signal.throwIfAborted();
    progress("求解三维骨架…");
    const result = fitPose(model.rig, observation(report, hash), { profile: cartoon ? "cartoon" : "human" });
    applyPose(model.rig, result.pose);
    const file = new File([exportPosedGLB(model)], rig.name.replace(/\.[^.]+$/, "") + "-posed.glb", { type: "model/gltf-binary" });
    return { port: "posed", model: file, photo, overlay, report: description, notices: result.warnings, cartoon };
  } finally {
    disposeScene(model.rig.root);
  }
}

export async function normalizeRig(file?: File): Promise<File> {
  const blob = file ?? await (await import("./mannequin")).mannequin();
  const model = await loadPoseModel(blob);
  try {
    return new File([model.blob], file?.name.replace(/\.fbx$/i, ".glb") ?? "标准人偶.glb", { type: "model/gltf-binary" });
  } finally {
    disposeScene(model.rig.root);
  }
}
