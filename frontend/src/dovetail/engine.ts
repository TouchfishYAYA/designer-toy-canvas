import type { DovetailCut, DovetailMesh } from "../api";
import type { KeyParams } from "./geometry";

type InputMesh = { name: string; positions: Float32Array; indices: Uint32Array };
type Result = {
  parts: (InputMesh & { id: number; source: string; repair?: { holes: number; removed: number } })[];
  selected: number[];
  cuts: (Omit<DovetailCut, "a" | "b"> & { a: number; b: number })[];
};
export type Edit = { type: "cut"; normal: number[]; origin: number[]; tangent: number[] }
  | { type: "key"; params: KeyParams };

/** One bounded worker per edit; no separate editor or second Three.js scene. */
export async function editGeometry(meshes: InputMesh[], cuts: DovetailCut[], edit: Edit): Promise<{ meshes: DovetailMesh[]; cuts: DovetailCut[]; repairedHoles: number }> {
  const worker = new Worker(new URL("./geometry.worker.js", import.meta.url), { type: "module" });
  let request = 0;
  const rpc = (action: string, args: unknown[]): Promise<Result> => new Promise((resolve, reject) => {
    const id = ++request;
    worker.onmessage = ({ data }) => {
      if (data.request !== id) return;
      if (data.error) reject(new Error(data.error)); else resolve(data.result);
    };
    worker.onerror = () => reject(new Error("切割引擎加载失败，请刷新页面重试"));
    worker.postMessage({ request: id, action, args });
  });
  try {
    const loaded = await rpc("load", [meshes, "SeparateModel", cuts]);
    const result = edit.type === "cut"
      ? await rpc("cut", [loaded.selected[0], edit.normal, edit.origin, edit.tangent])
      : await rpc("makeKey", [loaded.selected, edit.params]);
    const names = new Map(result.parts.map(p => [p.id, p.name]));
    return {
      repairedHoles: loaded.parts.reduce((sum, p) => sum + (p.repair?.holes ?? 0), 0),
      meshes: result.parts.map(p => ({ name: p.name, source: p.source, positions: Array.from(p.positions), indices: Array.from(p.indices) })),
      cuts: result.cuts.map(c => ({ ...c, a: names.get(c.a)!, b: names.get(c.b)! })),
    };
  } finally { worker.terminate(); }
}
