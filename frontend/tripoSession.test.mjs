import { createServer } from "vite";
import { after, test } from "node:test";
import assert from "node:assert/strict";

const vite = await createServer({ configFile: false, server: { middlewareMode: true, ws: false }, appType: "custom" });
after(() => vite.close());
const values = new Map();
globalThis.sessionStorage = {
  getItem: name => values.get(name) ?? null,
  setItem: (name, value) => values.set(name, value),
  removeItem: name => values.delete(name),
};
globalThis.location = new URL("https://toy.example.test/");
globalThis.isSecureContext = true;
const calls = [];
globalThis.fetch = async (url, init) => {
  calls.push({ url, ...init });
  if (init?.headers?.get("Authorization") === "Bearer invalid") {
    return Response.json({detail: "invalid"}, { status: 400 });
  }
  return Response.json({ balance: 25, operations: [] });
};
const signal = new AbortController().signal;
const sessions = await vite.ssrLoadModule("/src/tripoSession.ts");
const api = await vite.ssrLoadModule("/src/api.ts");
const reload = id => vite.ssrLoadModule("/src/tripoSession.ts?load=" + id);

test("default is in memory, failed validation keeps the previous key, and only remote operations get it", async () => {
  await sessions.verifyTripo("cn", "test-cn", false, signal);
  assert.equal(values.size, 0);
  assert.equal((await reload(1)).connection().connected, false);
  await assert.rejects(sessions.verifyTripo("cn", "invalid", true, signal));
  assert.equal(values.size, 0);
  await api.planWorkflow("测试", [], [], {});
  assert.equal(calls.at(-1).headers.get("Authorization"), "Bearer test-cn");
  assert.equal(calls.at(-1).headers.get("X-Tripo-Region"), "cn");
  assert.equal(calls.at(-1).redirect, "error");
  assert.equal(calls.at(-1).mode, "same-origin");
  assert.equal(calls.at(-1).cache, "no-store");
  await api.getSettings();
  await api.getProject("one");
  await api.cancelProject("one");
  for (const c of calls.slice(-3)) assert.equal(c.headers, undefined);
  for (const c of calls) assert.doesNotMatch(c.url + (c.body ?? ""), /test-cn/);
  assert.throws(() => sessions.tripoFetch("https://external.test/api/settings", {}));
  globalThis.isSecureContext = false;
  assert.throws(() => sessions.tripoFetch("/api/projects", {}));
  globalThis.isSecureContext = true;
});

test("session choice is per site, survives a reload and can be revoked", async () => {
  await sessions.verifyTripo("intl", "test-intl", true, signal);
  assert.equal(values.size, 1);
  assert.doesNotMatch([...values.values()].join(""), /test-cn/);
  const restored = await reload(2);
  assert.equal(restored.connection().region, "intl");
  assert.equal(restored.connection().remember, true);
  await restored.tripoFetch("/api/projects", { method: "POST" });
  assert.equal(calls.at(-1).headers.get("Authorization"), "Bearer test-intl");
  await restored.verifyTripo("intl", "", false, signal);
  assert.equal(values.size, 0);
  assert.equal(restored.connection().connected, true);
  await restored.verifyTripo("intl", "", true, signal);
  restored.clearTripo();
  assert.equal(values.size, 0);
  assert.equal(restored.connection().connected, false);
  assert.equal((await reload(3)).connection().connected, false);
});

test("cancelling verification never revives a cleared credential", async () => {
  const abort = new AbortController();
  const pending = sessions.verifyTripo("cn", "test-cancel", true, abort.signal);
  abort.abort();
  sessions.clearTripo();
  await assert.rejects(pending);
  assert.equal(sessions.connection().connected, false);
  assert.equal(values.size, 0);
});

test("legacy OpenAI session key is removed and requests use Tripo credentials only", async () => {
  values.set("workbench.openai.session", JSON.stringify({ key: "legacy-key" }));
  const restored = await reload(4);
  assert.equal(values.has("workbench.openai.session"), false);
  await restored.verifyTripo("cn", "test-cn", false, signal);
  await restored.tripoFetch("/api/workflow-agent", { method: "POST" });
  const sent = calls.at(-1).headers;
  assert.equal(sent.get("Authorization"), "Bearer test-cn");
  assert.equal(sent.has("X-OpenAI-Key"), false);
  assert.equal(sent.has("X-OpenAI-Base-URL"), false);
});
