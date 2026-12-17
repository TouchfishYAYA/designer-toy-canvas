import { storageName } from "../src/workspace";
// Pose Studio's IndexedDB pattern, scoped to a workbench node. Store large blobs
// separately so rotating the camera never rewrites a model or photo.
import type { Editor } from "./editor";
import type { Crop } from "./src/lib/imagePose/reference";

export type Frame = NonNullable<ReturnType<Editor["state"]>>;
export type PoseAssets = {
  model: Blob;
  name: string;
  photo?: File;
  detected?: Blob;
  report?: string;
  snapshot?: Blob;
};
export type PoseDraft = {
  current: Frame;
  baseline?: Editor["baseline"];
  pins: [string, number[]][];
  notices: string[];
  confirmed?: Frame;
  sourceHash?: string;
  crop: Crop;
  profile: string;
};

let connection: Promise<IDBDatabase> | undefined;
function db() {
  return connection ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(storageName("separate-model.workflow.pose"), 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("drafts");
      request.result.createObjectStore("assets");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function complete(tx: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}
export async function readDraft(id: string) {
  const tx = (await db()).transaction(["drafts", "assets"]);
  const state = tx.objectStore("drafts").get(id);
  const files = tx.objectStore("assets").get(id);
  await complete(tx);
  return { draft: state.result as PoseDraft | undefined, assets: files.result as PoseAssets | undefined };
}
export async function writeDraft(id: string, draft: PoseDraft, assets?: PoseAssets) {
  const tx = (await db()).transaction(["drafts", "assets"], "readwrite");
  tx.objectStore("drafts").put(draft, id);
  if (assets) tx.objectStore("assets").put(assets, id);
  await complete(tx);
}
export async function removeDraft(id: string) {
  const tx = (await db()).transaction(["drafts", "assets"], "readwrite");
  tx.objectStore("drafts").delete(id);
  tx.objectStore("assets").delete(id);
  await complete(tx);
}
