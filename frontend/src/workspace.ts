/// <reference types="vite/client" />

export const base = import.meta.env.BASE_URL;
export const apiRoot = base + "api";
export let workspace = "";
export const storageName = (key: string) => workspace ? key + "." + workspace : key;

// Load the account scope before importing any module that reads browser storage.
export async function initWorkspace() {
  if (base === "/") return;
  const response = await fetch(apiRoot + "/settings", { cache: "no-store", redirect: "error" });
  if (!response.ok) throw Error("登录已过期");
  const settings = await response.json();
  if (!/^[a-f0-9]{32}$/.test(settings.workspace ?? "")) throw Error("无法验证工作区");
  workspace = settings.workspace;
}
