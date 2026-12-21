import { apiRoot, storageName, workspace } from "./workspace";
/** Keys stay out of canvas state, URLs, localStorage and IndexedDB. */
export type TripoRegion = "cn" | "intl";
type Credential = { region: TripoRegion; key: string };
const SESSION_KEY = storageName("workbench.tripo.session");
const keys = new Map<TripoRegion, string>();
const remembered = new Set<TripoRegion>();
let active: TripoRegion = "cn";

function validKey(value: unknown): value is string {
  return typeof value === "string" && /^[!-~]{1,512}$/.test(value) && !value.includes(",");
}

try { sessionStorage.removeItem(storageName("workbench.openai.session")); }
catch { /* Storage may be unavailable; no OpenAI credential is used. */ }

try {
  const saved = JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? "null");
  for (const region of ["cn", "intl"] as const) {
    if (validKey(saved?.[region])) {
      keys.set(region, saved[region]);
      remembered.add(region);
    }
  }
  // Do not silently select another account if the active one was memory-only.
  if (saved?.active === "intl") active = "intl";
} catch { /* Private browsing may disable storage. Memory-only mode still works. */ }

export function connection(region: TripoRegion = active) {
  return { region, connected: keys.has(region), remember: remembered.has(region), any: keys.size > 0 };
}

function current(): Credential | undefined {
  const key = keys.get(active);
  return key ? { region: active, key } : undefined;
}

export function tripoFetch(url: string, init: RequestInit, credential = current()) {
  const headers = new Headers(init.headers);
  if (credential) {
    const target = new URL(url, location.href);
    if (!globalThis.isSecureContext || target.origin !== location.origin || !target.pathname.startsWith(apiRoot + "/"))
      throw Error("请通过 HTTPS 或本机地址使用 Tripo 密钥");
    if (workspace) headers.set("X-Workbench-Scope", workspace);
    headers.set("Authorization", "Bearer " + credential.key);
    headers.set("X-Tripo-Region", credential.region);
  }
  return fetch(url, { ...init, headers, mode: "same-origin", redirect: "error", cache: "no-store" });
}

export async function verifyTripo(region: TripoRegion, input: string, remember: boolean, signal: AbortSignal) {
  const key = input.trim() || keys.get(region);
  if (!validKey(key)) throw Error("请填写所选站点的 Tripo API Key，不能包含空格或换行");
  const response = await tripoFetch(apiRoot + "/settings/verify", { method: "POST", signal }, { region, key });
  const result = await response.json().catch(() => null);
  if (!response.ok || typeof result?.balance !== "number")
    throw Error(result?.detail || "无法验证 Tripo 密钥，请检查站点与网络");
  signal.throwIfAborted();

  // Persist only explicitly opted-in keys, and only after successful validation.
  if (remember || remembered.size) {
    const data: Partial<Record<TripoRegion, string>> = {};
    for (const site of remembered) if (site !== region) data[site] = keys.get(site);
    if (remember) data[region] = key;
    try {
      if (Object.keys(data).length) sessionStorage.setItem(SESSION_KEY, JSON.stringify({ ...data, active: region }));
      else sessionStorage.removeItem(SESSION_KEY);
    } catch {
      throw Error("无法更新浏览器会话存储，请检查浏览器权限或取消勾选后重试");
    }
  }
  keys.set(region, key);
  if (remember) remembered.add(region);
  else remembered.delete(region);
  active = region;
  return result.balance as number;
}

export function clearTripo() {
  keys.clear();
  remembered.clear();
  active = "cn";
  try { sessionStorage.removeItem(SESSION_KEY); }
  catch { throw Error("已断开连接。浏览器限制清理会话存储，请关闭当前标签页。"); }
}
