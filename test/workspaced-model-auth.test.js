import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { createWorkspaced } from "../workspaced/index.js";
import { kubernetesConfig, kubernetesProvider } from "../workspaced/kubernetes.js";
import {
  createModelAuthManager,
  mergeAuthSeed,
  stripRefreshTokens,
  WORKSPACED_REFRESH_PLACEHOLDER,
} from "../workspaced/model-auth.js";
import { createRemoteWorkspaces } from "../server/remote-workspaces.js";
import { createPrimeRunnerClient, registerPrimeRunnerRoutes } from "../server/prime-runner-client.js";
import { EventHub } from "../server/events.js";

test("mergeAuthSeed keeps real refresh tokens over placeholders, preserves unknown providers, and drops logged-out providers", () => {
  const existing = {
    anthropic: { type: "oauth", access: "old-a", refresh: "real-refresh-1", expires: 2000 },
    "google-ai-ultra": { type: "oauth", access: "g-a", refresh: "g-real-refresh", expires: 3000 },
    removed: { type: "api_key", key: "old-key" },
  };
  const incoming = {
    anthropic: { type: "oauth", access: "old-a", refresh: WORKSPACED_REFRESH_PLACEHOLDER, expires: 2000 },
    "google-ai-ultra": { type: "oauth", access: "g-new", refresh: "g-new-refresh", expires: 4000 },
    custom: { type: "api_key", key: "k-123" },
  };

  const merged = mergeAuthSeed(existing, incoming);
  assert.equal(merged.anthropic.refresh, "real-refresh-1");
  assert.equal(merged["google-ai-ultra"].refresh, "g-new-refresh");
  assert.deepEqual(merged.custom, { type: "api_key", key: "k-123" });
  assert.equal("removed" in merged, false);

  const stripped = stripRefreshTokens(merged);
  assert.equal(stripped.anthropic.refresh, WORKSPACED_REFRESH_PLACEHOLDER);
  assert.equal(stripped["google-ai-ultra"].refresh, WORKSPACED_REFRESH_PLACEHOLDER);
  assert.deepEqual(stripped.custom, { type: "api_key", key: "k-123" });
});

test("modelAuth manager persists raw OAuth, refreshes expiring tokens, preserves unknown providers, and exposes metadata-only status", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ws-model-auth-"));
  let nowMs = 1_000_000;
  let stored = null;
  let failWrites = 0;
  const published = [];
  const refreshedIds = [];

  const storage = {
    async read() { return stored; },
    async write(content) {
      if (failWrites > 0) { failWrites -= 1; throw new Error("transient k8s blip"); }
      stored = content;
    },
  };

  const runtimeFactory = async authPath => ({
    async getAuth(providerId) {
      refreshedIds.push(providerId);
      if (providerId === "unknown-oauth") throw new Error("unsupported provider");
      const current = JSON.parse(readFileSync(authPath, "utf8"));
      current[providerId] = {
        ...current[providerId],
        access: `fresh-${providerId}-${nowMs}`,
        refresh: `rotated-${providerId}-${nowMs}`,
        expires: nowMs + 8 * 3600_000,
      };
      writeFileSync(authPath, JSON.stringify(current, null, 2));
    },
  });

  const mgr = createModelAuthManager({
    ownOAuth: true,
    storage,
    publish: async content => { published.push(JSON.parse(content)); },
    refreshIntervalMs: 0,
    minValidityMs: 30 * 60_000,
    authFilePath: path.join(dir, "runtime-auth.json"),
    runtimeFactory,
    persistRetries: 2,
    retryDelayMs: 1,
    now: () => nowMs,
    log: () => {},
  });

  const seed = {
    anthropic: { type: "oauth", access: "a1", refresh: "r1", expires: nowMs + 10 * 60_000 },
    "unknown-oauth": { type: "oauth", access: "u1", refresh: "ur1", expires: nowMs + 5 * 60_000 },
    openai: { type: "api_key", key: "sk-plain" },
  };
  const putRes = await mgr.put(JSON.stringify(seed));
  assert.deepEqual(putRes, { ok: true, owned: true });
  assert.deepEqual(refreshedIds, ["anthropic", "unknown-oauth"]);

  const persisted = JSON.parse(stored);
  assert.equal(persisted.anthropic.refresh, `rotated-anthropic-${nowMs}`);
  assert.equal(persisted["unknown-oauth"].refresh, "ur1");
  assert.equal(persisted.openai.key, "sk-plain");

  assert.equal(published.length, 1);
  assert.equal(published[0].anthropic.access, `fresh-anthropic-${nowMs}`);
  assert.equal(published[0].anthropic.refresh, WORKSPACED_REFRESH_PLACEHOLDER);
  assert.equal(published[0]["unknown-oauth"].refresh, WORKSPACED_REFRESH_PLACEHOLDER);
  assert.equal(published[0].openai.key, "sk-plain");

  const status = mgr.status();
  assert.equal(status.owned, true);
  assert.equal(status.dirtyPersist, false);
  assert.equal(JSON.stringify(status).includes("rotated-anthropic"), false);
  assert.equal(JSON.stringify(status).includes("sk-plain"), false);

  nowMs += 8 * 3600_000;
  failWrites = 5;
  await mgr.refreshNow();
  assert.equal(mgr.status().dirtyPersist, true);
  assert.equal(published.at(-1).anthropic.access, `fresh-anthropic-${nowMs}`);

  failWrites = 0;
  await mgr.refreshNow();
  assert.equal(mgr.status().dirtyPersist, false);
  assert.equal(JSON.parse(stored).anthropic.refresh, `rotated-anthropic-${nowMs}`);
});

test("kubernetes provider writes model-auth-oauth only to home namespace", async () => {
  const calls = [];
  const kube = {
    async request(method, p, body) {
      calls.push([method, p, body]);
      if (method === "GET" && p.endsWith("/secrets/pi-web-model-auth-oauth")) {
        return { status: 200, body: { data: { "auth.json": Buffer.from('{"anthropic":{"type":"oauth"}}').toString("base64") } } };
      }
      return { status: 200, body: {} };
    },
  };
  const provider = kubernetesProvider({
    kube,
    config: kubernetesConfig({ WORKSPACED_NAMESPACE: "pi-workspaced" }),
    grants: { ops: { namespace: "other-ns" } },
  });

  await provider.setModelAuthSource('{"anthropic":{"type":"oauth","refresh":"r1"}}');
  const putPaths = calls.filter(([m]) => m === "PUT").map(([, p]) => p);
  assert.deepEqual(putPaths, ["/api/v1/namespaces/pi-workspaced/secrets/pi-web-model-auth-oauth"]);
  assert.equal(await provider.getModelAuthSource(), '{"anthropic":{"type":"oauth"}}');
});

test("remote-workspaces with refreshModelAuth=false seeds workspaced once and scrubs local refresh token after owned=true", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "remote-oauth-seed-"));
  const authPath = path.join(dir, "auth.json");
  writeFileSync(authPath, JSON.stringify({
    anthropic: { type: "oauth", access: "a1", refresh: "real-secret-refresh", expires: Date.now() + 3600_000 },
  }));

  const seenPuts = [];
  const modelAuth = createModelAuthManager({
    ownOAuth: true,
    storage: { read: async () => null, write: async () => {} },
    publish: async () => {},
    refreshIntervalMs: 0,
    log: () => {},
  });
  const app = createWorkspaced({
    provider: { list: async () => [], setModelAuth: async () => {} },
    modelAuth,
    token: "ws-tok",
  });

  const remote = createRemoteWorkspaces({
    url: "http://workspaced.internal",
    token: "ws-tok",
    hub: new EventHub(),
    modelAuthPath: authPath,
    refreshModelAuth: false,
    modelAuthSyncMs: 0,
    fetchImpl: async (input, init) => {
      const req = new Request(input, init);
      if ((req.method === "PUT" || req.method === "PATCH") && req.url.endsWith("/v1/model-auth")) {
        seenPuts.push({ method: req.method, auth: req.headers.get("authorization"), body: await req.clone().text() });
      }
      return app.fetch(req);
    },
  });

  await remote.pushModelAuth();
  assert.equal(seenPuts.length, 1);
  assert.equal(seenPuts[0].method, "PATCH");
  assert.equal(seenPuts[0].auth, "Bearer ws-tok");
  assert.equal(JSON.parse(seenPuts[0].body).anthropic.refresh, "real-secret-refresh");

  const scrubbedDisk = JSON.parse(readFileSync(authPath, "utf8"));
  assert.equal(scrubbedDisk.anthropic.refresh, WORKSPACED_REFRESH_PLACEHOLDER);

  await remote.pushModelAuth();
  assert.equal(seenPuts.length, 1);

  const statusRes = await app.request("/v1/model-auth/status", { headers: { authorization: "Bearer ws-tok" } });
  assert.equal(statusRes.status, 200);
  const status = await statusRes.json();
  assert.equal(status.owned, true);
  assert.equal(status.providers[0].hasRefresh, true);

  // Additive CLI / Roam PATCH preserves existing providers while adding a new one.
  const patchRes = await app.request("/v1/model-auth", {
    method: "PATCH",
    headers: { authorization: "Bearer ws-tok", "content-type": "application/json" },
    body: JSON.stringify({ "google-ai-ultra": { type: "oauth", access: "g1", refresh: "gr1", expires: Date.now() + 3600_000 } }),
  });
  assert.equal(patchRes.status, 200);
  const afterPatch = await (await app.request("/v1/model-auth/status", { headers: { authorization: "Bearer ws-tok" } })).json();
  assert.deepEqual(afterPatch.providers.map(p => p.id).sort(), ["anthropic", "google-ai-ultra"]);

  // A fresh pi-web restart with already-scrubbed or missing auth.json must not clobber workspaced.
  const remoteRestarted = createRemoteWorkspaces({
    url: "http://workspaced.internal",
    token: "ws-tok",
    hub: new EventHub(),
    modelAuthPath: authPath,
    refreshModelAuth: false,
    modelAuthSyncMs: 0,
    fetchImpl: async (input, init) => {
      const req = new Request(input, init);
      if ((req.method === "PUT" || req.method === "PATCH") && req.url.endsWith("/v1/model-auth")) {
        seenPuts.push({ method: req.method, auth: req.headers.get("authorization"), body: await req.clone().text() });
      }
      return app.fetch(req);
    },
  });
  await remoteRestarted.pushModelAuth();
  assert.equal(seenPuts.length, 1);
  const remoteMissing = createRemoteWorkspaces({
    url: "http://workspaced.internal",
    token: "ws-tok",
    hub: new EventHub(),
    modelAuthPath: path.join(dir, "missing-auth.json"),
    refreshModelAuth: false,
    modelAuthSyncMs: 0,
    fetchImpl: async () => { throw new Error("should not call workspaced on missing auth.json"); },
  });
  await remoteMissing.pushModelAuth();

  // Interactive logout removes a key and sends PUT so workspaced drops it too.
  writeFileSync(authPath, "{}");
  await remoteRestarted.pushModelAuth();
  assert.equal(seenPuts.length, 2);
  assert.equal(seenPuts[1].method, "PUT");

  remoteRestarted.stop();
  remoteMissing.stop();
  remote.stop();
});

test("modelAuth retries storage read after transient error and fails closed on merge while unreadable", async () => {
  let reads = 0;
  let stored = JSON.stringify({ anthropic: { type: "oauth", access: "a1", refresh: "r1", expires: Date.now() + 7200_000 } });
  const published = [];
  const mgr = createModelAuthManager({
    ownOAuth: true,
    storage: {
      async read() {
        reads += 1;
        if (reads <= 2) throw new Error("k8s api blip");
        return stored;
      },
      async write(content) { stored = content; },
    },
    publish: async content => { published.push(JSON.parse(content)); },
    refreshIntervalMs: 0,
    log: () => {},
  });

  await mgr.init();
  assert.equal(published.length, 0);
  await assert.rejects(
    mgr.put(JSON.stringify({ openai: { type: "api_key", key: "k" } }), { merge: true }),
    e => e.code === "model_auth_read_failed" && e.status === 502,
  );
  await mgr.refreshNow();
  assert.equal(published.length, 1);
  assert.equal(published[0].anthropic.refresh, WORKSPACED_REFRESH_PLACEHOLDER);
});

test("kubernetes provider surfaces 403 from getModelAuthSource instead of treating it as missing", async () => {
  const kube = {
    async request() { return { status: 403, body: { message: "forbidden" } }; },
  };
  const provider = kubernetesProvider({
    kube,
    config: kubernetesConfig({ WORKSPACED_NAMESPACE: "pi-workspaced" }),
  });
  await assert.rejects(provider.getModelAuthSource(), e => e.code === "kubernetes_error" && e.status === 502);
});

test("prime-runner client forwards bearer token and proxies POST /prime-runner/runs/:id/cancel", async () => {
  const seen = [];
  const client = createPrimeRunnerClient({
    baseUrl: "http://prime-runner:3160",
    token: "pr-secret",
    fetchImpl: async (url, init) => {
      seen.push({ url, method: init.method, auth: init.headers?.authorization });
      return new Response(JSON.stringify({ ok: true, runId: "run_abc123" }), { status: 200 });
    },
  });
  const api = new Hono();
  registerPrimeRunnerRoutes(api, { primeRunner: client });

  const res = await api.request("/prime-runner/runs/run_abc123/cancel", { method: "POST" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, runId: "run_abc123" });
  assert.deepEqual(seen, [{
    url: "http://prime-runner:3160/v1/runs/run_abc123/cancel",
    method: "POST",
    auth: "Bearer pr-secret",
  }]);
  assert.equal((await api.request("/prime-runner/runs/bad!id/cancel", { method: "POST" })).status, 400);
});
