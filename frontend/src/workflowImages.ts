import { storageName } from "./workspace";
import type { NodeOutput } from "./workflowNodes";

export type LocalOutput = Extract<NodeOutput, { port: "image" | "rig" | "posed" }>;

// File objects cannot be serialized into the canvas JSON. Keep their bytes in
// the browser, including any edits made to a generated Mask.
async function imageStore<T>(mode: IDBTransactionMode, op: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(storageName("separate-model.workflow"), 1);
    open.onupgradeneeded = () => open.result.createObjectStore("images");
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction("images", mode);
      const request = op(tx.objectStore("images"));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export const loadImage = (key: string): Promise<LocalOutput | undefined> => imageStore("readonly", store => store.get(key));
export const saveImage = (key: string, value: LocalOutput) => imageStore("readwrite", store => store.put(value, key));
export const deleteImage = (key: string) => imageStore("readwrite", store => store.delete(key));
