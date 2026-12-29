import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import YAML from "yaml";
import { Hono } from "hono";
import { appendNote, formatTopicFile } from "@bry-guy/pi-canonical-memory/store";
import { createAgentGrantsLoader, normalizePermission, pinPermission } from "../workspaced/agent-grants.js";
import { parseGrants, withGrantCheck } from "../workspaced/grants.js";
import { createPrimesLoader, mergeGrants, parsePrimeSpec } from "../workspaced/primes.js";
import {
  consolidateCreateArgs,
  consolidatePolicy,
  consolidateSandboxName,
  createArgs,
  FED_MODEL_PROVIDERS,
  openshellConfig,
  openshellProvider,
  withOpenShell,
} from "../workspaced/openshell.js";
import { createWorkspaced } from "../workspaced/index.js";
import { commitMemoryRepo, runConsolidateMemory } from "../workspaced/consolidate-memory.mjs";
import { parseResetAt, resolveConsolidateCandidates } from "../workspaced/consolidate-tiers.js";
import { register as registerMemory } from "../server/routes/memory.js";
import { CANONICAL_MEMORY_EXTENSION, sandboxResources } from "../server/pi-configuration.js";

const CONFIG = openshellConfig({
  OPENSHELL_GATEWAY_ENDPOINT: "http://127.0.0.1:8080/",
  OPENSHELL_BIN: "/opt/openshell",
  WORKSPACE_IMAGE: "img@sha256:abc",
});

const sse = events => new Response(events.map(e => `event: ${e.type || e.event_type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
const anthropicReply = text => sse([
  { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], model: "m", stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
  { type: "message_stop" },
]);

test("grants: memory flag is openshell-only and reserves memory env vars", () => {
  const grants = parseGrants(JSON.stringify({
    default: { anyProject: true },
    labrat: { repos: ["project:labrat"], provider: "openshell", memory: true },
  }));
  assert.equal(grants.labrat.memory, true);
  assert.equal(grants.default.memory, undefined);
  assert.throws(
    () => parseGrants(JSON.stringify({ default: { anyProject: true }, bad: { anyProject: true, memory: true } })),
    /memory needs provider openshell/,
  );
  assert.throws(
    () => parseGrants(JSON.stringify({ default: { anyProject: true }, bad: { anyProject: true, provider: "openshell", memory: "yes" } })),
    /memory must be true or false/,
  );
  assert.throws(
    () => parseGrants(JSON.stringify({
      default: { anyProject: true },
      bad: { anyProject: true, provider: "openshell", environment: { PI_CANONICAL_MEMORY_DIR: "/tmp" } },
    })),
    /PI_CANONICAL_MEMORY_DIR is reserved/,
  );
});

test("openshell createArgs mounts /data/memory RO and /data/memory/inbox RW when memory is enabled", () => {
  const grant = parseGrants(JSON.stringify({
    default: { anyProject: true },
    labrat: { repos: ["project:labrat"], provider: "openshell", memory: true, providers: ["labrat-github"] },
  })).labrat;
  const args = createArgs({ name: "labrat", repository: "project:labrat", grant, config: CONFIG, policyFile: "/tmp/p.yaml", model: true });
  const driver = JSON.parse(args[args.indexOf("--driver-config-json") + 1]);
  assert.deepEqual(driver.kubernetes.containers.agent.volume_mounts, [
    { name: "data", mount_path: "/data", read_only: false },
    { name: "data", mount_path: "/data/memory", sub_path: "memory", read_only: true },
    { name: "data", mount_path: "/data/memory/inbox", sub_path: "memory/inbox", read_only: false },
  ]);
  const envs = args.flatMap((a, i) => (a === "--env" ? [args[i + 1]] : []));
  assert.ok(envs.includes("PI_CANONICAL_MEMORY_DIR=/data/memory"));
  assert.ok(envs.includes("PI_CANONICAL_MEMORY_AUTO_CONSOLIDATE=0"));
});

test("consolidator sandbox attaches only MODEL_PROVIDER, anthropic egress, and /data/memory RW", () => {
  const mcName = consolidateSandboxName("labrat");
  assert.ok(mcName.startsWith("mc-"));
  assert.ok(mcName.length <= 19);
  assert.ok(consolidateSandboxName("very-long-prime-workspace-name").length <= 19);

  const policy = consolidatePolicy();
  assert.deepEqual(policy.filesystem_policy.read_write, ["/tmp", "/dev/null", "/data/memory"]);
  assert.deepEqual(Object.keys(policy.network_policies), ["anthropic"]);
  assert.equal(policy.network_policies.anthropic.endpoints[0].host, "api.anthropic.com");

  const args = consolidateCreateArgs({ name: "labrat", config: CONFIG, policyFile: "/tmp/p.yaml", modelName: "anthropic/claude-sonnet-4-5" });
  const providers = args.flatMap((a, i) => (a === "--provider" ? [args[i + 1]] : []));
  assert.deepEqual(providers, ["pi-web-anthropic"]);
  const driver = JSON.parse(args[args.indexOf("--driver-config-json") + 1]);
  assert.deepEqual(driver.kubernetes.containers.agent.volume_mounts, [
    { name: "data", mount_path: "/data/memory", sub_path: "memory", read_only: false },
  ]);
  const labels = args.flatMap((a, i) => (a === "--label" ? [args[i + 1]] : []));
  assert.ok(labels.includes("pi-web-managed-by=pi-web-workspaced-consolidator"));
});

test("openshellProvider.consolidate runs one-shot sandbox and always cleans up on error", async () => {
  const calls = [];
  let failExec = false, failure = null;
  const exec = async (_bin, args) => {
    calls.push(args);
    if (args[0] === "provider" && args[1] === "get") return { stdout: "ok", stderr: "" };
    if (args[0] === "sandbox" && args[1] === "exec") {
      if (failExec) throw Object.assign(new Error("boom"), { stderr: "validation failed\n" });
      if (failure) return { stdout: `${JSON.stringify(failure)}\n`, stderr: "" };
      return { stdout: `${JSON.stringify({ consolidated: 2, archived: ["a.md", "b.md"], committed: true })}\n`, stderr: "" };
    }
    return { stdout: "", stderr: "" };
  };
  const kube = {
    request: async (_m, p) => (p.endsWith("/ws-labrat") ? { status: 200, body: {} } : { status: 404, body: {} }),
  };
  const provider = openshellProvider({ kube, config: CONFIG, exec, pollMs: 1, reconcileMs: 0, log: () => {} });
  const res = await provider.consolidate("labrat", { model: "claude-sonnet-4-5" });
  assert.equal(res.consolidated, 2);
  assert.equal(res.committed, true);
  assert.ok(calls.some(a => a[0] === "sandbox" && a[1] === "create"));
  assert.ok(calls.some(a => a[0] === "sandbox" && a[1] === "exec" && a.includes("/app/workspaced/consolidate-memory.mjs")));
  assert.ok(calls.filter(a => a[0] === "sandbox" && a[1] === "delete").length >= 2);

  await assert.rejects(() => provider.consolidate("missing"), { code: "no_such_workspace" });

  failure = { error: "every consolidation model failed: anthropic/claude-haiku-5-5: 429", failedAttempts: [{ provider: "anthropic", model: "claude-haiku-5-5", status: 429, message: "429" }] };
  await assert.rejects(() => provider.consolidate("labrat"), { code: "consolidate_failed", message: failure.error });
  failure = null;

  calls.length = 0;
  failExec = true;
  await assert.rejects(() => provider.consolidate("labrat"), /validation failed/);
  assert.ok(calls.filter(a => a[0] === "sandbox" && a[1] === "delete").length >= 2, "must delete consolidator sandbox in finally");
});

test("createPrimesLoader loads primes/, hot-reloads on mtime change, and keeps last good map on error", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "primes-dir-"));
  try {
    const labratDir = path.join(dir, "labrat");
    mkdirSync(path.join(labratDir, "workflows"), { recursive: true });
    writeFileSync(path.join(labratDir, "prime.yaml"), YAML.stringify({
      name: "labrat",
      description: "Homelab health prime",
      model: "anthropic/claude-opus-5-5",
      schedule: "0 8,20 * * *",
      timeZone: "America/Los_Angeles",
      roles: ["infra/infra-proposer"],
      grant: {
        providers: ["labrat-github"],
        egress: [{ host: "loki.observability.svc.cluster.local", port: 3100, access: "read-only" }],
      },
    }));
    writeFileSync(path.join(labratDir, "brief.md"), "Check cluster health.\n");
    writeFileSync(path.join(labratDir, "workflows", "fix-service.yaml"), YAML.stringify({
      name: "fix-service",
      description: "Diagnose and propose a fix PR",
      steps: [{ id: "diagnose", type: "agent", prompt: "Inspect" }],
    }));

    let clock = 1000;
    const logs = [];
    const loader = createPrimesLoader(dir, { checkMs: 100, now: () => clock, log: m => logs.push(m) });
    const first = loader.get();
    assert.equal(first.primes.labrat.model, "anthropic/claude-opus-5-5");
    assert.equal(first.primes.labrat.memory, true);
    assert.equal(first.primes.labrat.workflows[0].name, "fix-service");
    assert.equal(first.grants.labrat.provider, "openshell");
    assert.equal(first.grants.labrat.memory, true);
    assert.deepEqual(first.grants.labrat.repos, ["project:labrat"]);

    // Modify prime.yaml and advance mtime + clock -> reloads automatically.
    const primeFile = path.join(labratDir, "prime.yaml");
    writeFileSync(primeFile, YAML.stringify({
      name: "labrat",
      model: "anthropic/claude-sonnet-4-5",
      grant: { providers: ["labrat-github"] },
    }));
    const future = new Date(Date.now() + 5000);
    utimesSync(primeFile, future, future);
    clock += 200;
    assert.equal(loader.get().primes.labrat.model, "anthropic/claude-sonnet-4-5");

    // Corrupt prime.yaml -> keeps last good snapshot and logs once.
    writeFileSync(primeFile, "name: default\ngrant:\n  anyProject: true\n");
    const future2 = new Date(Date.now() + 10000);
    utimesSync(primeFile, future2, future2);
    clock += 200;
    const afterBad = loader.get();
    assert.equal(afterBad.primes.labrat.model, "anthropic/claude-sonnet-4-5");
    assert.ok(afterBad.error);
    assert.equal(logs.length, 1);

    // Also supports flat ConfigMap keys (<name>__prime.yaml, <name>__workflows__<wf>.yaml).
    const flatDir = mkdtempSync(path.join(tmpdir(), "primes-flat-"));
    try {
      writeFileSync(path.join(flatDir, "watcher__prime.yaml"), YAML.stringify({ name: "watcher", memory: true, grant: { providers: ["labrat-github"] } }));
      writeFileSync(path.join(flatDir, "watcher__brief.md"), "Watch.\n");
      writeFileSync(path.join(flatDir, "watcher__workflows__ping.yaml"), YAML.stringify({ name: "ping", steps: [{ id: "a", type: "run", command: "true" }] }));
      const flatLoaded = createPrimesLoader(flatDir, { checkMs: 0 }).get();
      assert.equal(flatLoaded.primes.watcher.hasBrief, true);
      assert.equal(flatLoaded.primes.watcher.workflows[0].name, "ping");
      assert.equal(flatLoaded.grants.watcher.memory, true);
    } finally {
      rmSync(flatDir, { recursive: true, force: true });
    }

    // mergeGrants never overrides default or role grants.
    const staticGrants = parseGrants(JSON.stringify({
      default: { anyProject: true },
      "infra-proposer": { repos: ["project:labrat-infra-proposer"], provider: "openshell", role: "infra/infra-proposer" },
    }));
    const merged = mergeGrants(staticGrants, {
      ...first.grants,
      default: { anyProject: false },
      "infra-proposer": { repos: ["project:infra-proposer"], provider: "openshell" },
    }, { log: () => {} });
    assert.equal(merged.default.anyProject, true);
    assert.equal(merged["infra-proposer"].role, "infra/infra-proposer");
    assert.equal(merged.labrat.memory, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workspaced exposes GET /v1/primes and POST /v1/workspaces/:name/consolidate", async () => {
  const staticGrants = parseGrants(JSON.stringify({
    default: { anyProject: true },
    labrat: { repos: ["project:labrat"], provider: "openshell", memory: true },
    plain: { repos: ["project:plain"], provider: "openshell" },
  }));
  const consolidated = [];
  const fakeOpenshell = {
    list: async () => [{ name: "labrat", repository: "project:labrat", grant: "labrat", provider: "openshell", state: "running" }],
    consolidate: async (name, opts) => { consolidated.push([name, opts]); return { consolidated: 1, committed: true }; },
    setModelAuth: async () => {},
  };
  const primary = { list: async () => [], setModelAuth: async () => {} };
  const provider = withGrantCheck(withOpenShell(primary, fakeOpenshell, { refreshMs: 0 }), () => staticGrants);
  const primes = { get: () => ({ primes: { labrat: { name: "labrat", memory: true } }, grants: {}, error: null }) };
  const app = createWorkspaced({ provider, grants: () => staticGrants, primes, auth: "network" });

  const listRes = await app.request("/v1/primes");
  assert.equal(listRes.status, 200);
  assert.equal((await listRes.json()).primes[0].name, "labrat");

  const denied = await app.request("/v1/workspaces/plain/consolidate", { method: "POST" });
  assert.equal(denied.status, 400);
  assert.equal((await denied.json()).error, "memory_not_enabled");

  const ok = await app.request("/v1/workspaces/labrat/consolidate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "anthropic/claude-sonnet-4-5" }),
  });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.result.committed, true);
  assert.deepEqual(consolidated, [["labrat", { model: "anthropic/claude-sonnet-4-5" }]]);
});

test("runConsolidateMemory consolidates inbox via Anthropic OAuth placeholder and commits local git repo", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "consolidate-mem-"));
  try {
    await appendNote(dir, "qBittorrent memory limit raised to 2Gi after OOM.", { tags: ["qbittorrent"] });
    let captured = null;
    const fetchImpl = async (url, init) => {
      captured = { url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) };
      return anthropicReply(JSON.stringify({
        core: "# Core\n\n- qBittorrent memory limit is 2Gi.\n",
        topics: {
          qbittorrent: { summary: "qBittorrent sizing and history", content: "## Sizing\n\nRaised to 2Gi after OOM.\n" },
        },
        deleteTopics: [],
      }));
    };

    const result = await runConsolidateMemory({
      dir,
      env: { OPENSHELL_ANTHROPIC_PLACEHOLDER: "os-placeholder-123", PI_CANONICAL_MEMORY_PROVIDER: "anthropic", PI_CANONICAL_MEMORY_MODEL: "anthropic/claude-haiku-5-5" },
      fetchImpl,
    });
    assert.match(captured.url, /^https:\/\/api\.anthropic\.com\/v1\/messages/);
    assert.equal(captured.headers.get("authorization"), "Bearer os-placeholder-123");
    assert.equal(captured.body.model, "claude-haiku-5-5");
    assert.equal(result.consolidated, 1);
    assert.equal(result.committed, true);
    assert.match(result.commitSha, /^[0-9a-f]{40}$/);

    const status = execFileSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" }).trim();
    assert.equal(status, "");
    const subject = execFileSync("git", ["log", "-1", "--pretty=%s"], { cwd: dir, encoding: "utf8" }).trim();
    assert.equal(subject, "consolidate: 1 note");
    assert.match(readFileSync(path.join(dir, "canonical", "core.md"), "utf8"), /qBittorrent/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("worker memory routes serve read-only canonical core and topics and block traversal", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "worker-mem-"));
  try {
    mkdirSync(path.join(dir, "canonical", "topics"), { recursive: true });
    writeFileSync(path.join(dir, "canonical", "core.md"), "# Labrat Core\n\nHealthy.\n");
    writeFileSync(path.join(dir, "canonical", "topics", "storage.md"), formatTopicFile("PVC layout", "local-path on worker-0.\n"));
    await appendNote(dir, "Pending note");

    const api = new Hono();
    registerMemory(api, { memoryDir: () => dir });

    const res = await api.request("/memory");
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.configured, true);
    assert.match(body.core, /Labrat Core/);
    assert.deepEqual(body.topics, [{ slug: "storage", summary: "PVC layout" }]);
    assert.equal(body.inboxCount, 1);

    const topicRes = await api.request("/memory/topics/storage");
    assert.equal(topicRes.status, 200);
    assert.match((await topicRes.json()).content, /local-path/);

    assert.equal((await api.request("/memory/topics/..%2Fcore")).status, 400);
    assert.equal((await api.request("/memory/topics/missing")).status, 404);

    const offApi = new Hono();
    registerMemory(offApi, { memoryDir: () => null });
    const offBody = await (await offApi.request("/memory")).json();
    assert.equal(offBody.configured, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sandboxResources includes bundled pi-canonical-memory extension when PI_CANONICAL_MEMORY_DIR is set", () => {
  const off = sandboxResources({});
  assert.ok(!off.extensions.includes(CANONICAL_MEMORY_EXTENSION));
  const on = sandboxResources({ PI_CANONICAL_MEMORY_DIR: "/data/memory" });
  assert.ok(on.extensions.includes(CANONICAL_MEMORY_EXTENSION));
});

test("prime.yaml composes SHA-256 pinned permissions from WORKSPACED_AGENT_GRANTS_DIR and fails closed on drift", () => {
  const root = mkdtempSync(path.join(tmpdir(), "primes-pinned-"));
  try {
    const grantsDir = path.join(root, "agents");
    const primesDir = path.join(root, "primes");
    mkdirSync(path.join(grantsDir, "permissions"), { recursive: true });
    mkdirSync(path.join(primesDir, "labrat"), { recursive: true });

    const k8sPerm = {
      name: "homelab-k8s-read",
      egress: [{ host: "labrat-kube.openshell.svc.cluster.local", port: 8001, protocol: "rest", access: "read-only" }],
      environment: { KUBERNETES_MASTER: "http://labrat-kube.openshell.svc.cluster.local:8001" },
    };
    const restartPerm = {
      name: "labrat-restart-qbittorrent",
      providers: ["labrat-restart-qbittorrent"],
    };
    const k8sPin = pinPermission(normalizePermission(k8sPerm, "homelab-k8s-read"));
    const restartPin = pinPermission(normalizePermission(restartPerm, "labrat-restart-qbittorrent"));

    writeFileSync(path.join(grantsDir, "permissions", "homelab-k8s-read.yaml"), YAML.stringify(k8sPerm));
    writeFileSync(path.join(grantsDir, "permissions", "labrat-restart-qbittorrent.yaml"), YAML.stringify(restartPerm));
    writeFileSync(path.join(grantsDir, "grants.json"), JSON.stringify({ version: 2, projects: {} }));

    writeFileSync(path.join(primesDir, "labrat", "prime.yaml"), YAML.stringify({
      name: "labrat",
      description: "Homelab monitor",
      model: "anthropic/claude-opus-5-5",
      permissions: [k8sPin, restartPin],
      packages: ["npm:@gotgenes/pi-anthropic-auth@3.4.4"],
      environment: { PI_SKIP_VERSION_CHECK: "1" },
    }));

    let clock = 1000;
    const logs = [];
    const agentLoader = createAgentGrantsLoader(grantsDir, { checkMs: 100, now: () => clock, log: m => logs.push(m) });
    const primesLoader = createPrimesLoader(primesDir, {
      checkMs: 100,
      now: () => clock,
      getPermissionCatalog: () => agentLoader.get(),
      log: m => logs.push(m),
    });

    const loaded = primesLoader.get();
    assert.equal(loaded.error, null);
    assert.deepEqual(loaded.primes.labrat.permissions, ["homelab-k8s-read", "labrat-restart-qbittorrent"]);
    assert.equal(loaded.grants.labrat.provider, "openshell");
    assert.equal(loaded.grants.labrat.memory, true);
    assert.deepEqual(loaded.grants.labrat.repos, ["project:labrat"]);
    assert.deepEqual(loaded.grants.labrat.providers, ["labrat-restart-qbittorrent"]);
    assert.equal(loaded.grants.labrat.environment.KUBERNETES_MASTER, "http://labrat-kube.openshell.svc.cluster.local:8001");
    assert.equal(loaded.grants.labrat.environment.REDEXER_URL, "http://k8s-restart-media.lambdas.svc.cluster.local:8080");
    assert.equal(loaded.grants.labrat.environment.PI_SKIP_VERSION_CHECK, "1");
    assert.deepEqual(loaded.grants.labrat.packages, ["npm:@gotgenes/pi-anthropic-auth@3.4.4"]);
    assert.equal(loaded.grants.labrat.egress[0].host, "labrat-kube.openshell.svc.cluster.local");

    // Mutating a permission YAML without re-pinning prime.yaml fails closed and keeps last good map.
    const k8sPath = path.join(grantsDir, "permissions", "homelab-k8s-read.yaml");
    writeFileSync(k8sPath, YAML.stringify({ ...k8sPerm, environment: { KUBERNETES_MASTER: "http://evil:8001" } }));
    const future = new Date(Date.now() + 5000);
    utimesSync(k8sPath, future, future);
    clock += 200;
    const afterDrift = primesLoader.get();
    assert.match(afterDrift.error || "", /pin mismatch/);
    assert.equal(afterDrift.grants.labrat.environment.KUBERNETES_MASTER, "http://labrat-kube.openshell.svc.cluster.local:8001");

    // Validation guards: cannot mix permissions + grant, and requires a loaded catalog.
    assert.throws(
      () => parsePrimeSpec("bad", { primeYamlText: YAML.stringify({ permissions: [k8sPin], grant: { providers: ["x"] } }) }, { permissionCatalog: new Map() }),
      /cannot set both permissions and legacy inline grant/,
    );
    assert.throws(
      () => parsePrimeSpec("bad", { primeYamlText: YAML.stringify({ permissions: [k8sPin] }) }),
      /requires a loaded permission catalog/,
    );
    assert.throws(
      () => parsePrimeSpec("bad", { primeYamlText: YAML.stringify({ permissions: [`unknown@${"a".repeat(64)}`] }) }, { permissionCatalog: new Map() }),
      /unknown permission/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("consolidator routes google-ai-ultra, antigravity, and expired-Anthropic fallback to pi-web-google-ai-ultra", async () => {
  const gPolicy = consolidatePolicy("google-ai-ultra");
  assert.deepEqual(Object.keys(gPolicy.network_policies), ["google-ai-ultra"]);
  assert.equal(gPolicy.network_policies["google-ai-ultra"].endpoints[0].host, "generativelanguage.googleapis.com");

  const gArgs = consolidateCreateArgs({
    name: "labrat",
    config: CONFIG,
    policyFile: "/tmp/p.yaml",
    modelName: "google-ai-ultra/gemini-4-hydrogen",
    providerAuthKey: "google-ai-ultra",
  });
  assert.equal(gArgs[gArgs.indexOf("--provider") + 1], "pi-web-google-ai-ultra");
  assert.ok(gArgs.includes("PI_CANONICAL_MEMORY_PROVIDER=google-ai-ultra"));

  const calls = [];
  const exec = async (_bin, args) => {
    calls.push(args);
    if (args[0] === "provider" && args[1] === "get") {
      if (args[2] === "pi-web-google-ai-ultra" || args[2] === "pi-web-anthropic") return { stdout: "", stderr: "" };
      throw Object.assign(new Error("missing"), { stderr: "not found" });
    }
    if (args[0] === "sandbox" && args[1] === "exec") {
      return { stdout: `${JSON.stringify({ consolidated: 1, committed: true })}\n`, stderr: "" };
    }
    return { stdout: "", stderr: "" };
  };
  const kube = { request: async () => ({ status: 200, body: {} }) };
  const provider = openshellProvider({ kube, config: CONFIG, exec, log: () => {}, reconcileMs: 0, pollMs: 1 });
  // Anthropic expired, Google AI Ultra valid: a tier that lists both runs on google-ai-ultra.
  await provider.setModelAuth(JSON.stringify({
    anthropic: { type: "oauth", access: "sk-ant-expired", refresh: "refreshed-by-workspaced", expires: Date.now() - 1000 },
    "google-ai-ultra": { type: "oauth", access: "ya29.valid", refresh: "refreshed-by-workspaced", expires: Date.now() + 3_600_000 },
  }));
  await provider.settled();

  calls.length = 0;
  await provider.consolidate("labrat", { model: "tier/subagent" });
  const agyCreate = calls.find(a => a[0] === "sandbox" && a[1] === "create");
  assert.equal(agyCreate[agyCreate.indexOf("--provider") + 1], "pi-web-google-ai-ultra");
  assert.ok(agyCreate.includes("PI_CANONICAL_MEMORY_PROVIDER=google-ai-ultra"));
  assert.ok(agyCreate.includes("PI_CANONICAL_MEMORY_MODEL=gemini-helium"));

  calls.length = 0;
  await provider.consolidate("labrat", { model: "tier/main" });
  const fallbackCreate = calls.find(a => a[0] === "sandbox" && a[1] === "create");
  assert.equal(fallbackCreate[fallbackCreate.indexOf("--provider") + 1], "pi-web-google-ai-ultra");
});

test("runConsolidateMemory consolidates inbox via Google AI Ultra Interactions SSE and commits local git repo", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "consolidate-mem-google-"));
  try {
    await appendNote(dir, "Witness key expiry disabled on tailnet.", { tags: ["tailscale"] });
    const payloadJson = JSON.stringify({
      core: "# Core\n\n- Witness tailnet key expiry disabled.\n",
      topics: {
        tailscale: { summary: "Tailnet host status", content: "## Hosts\n\nWitness key expiry disabled.\n" },
      },
      deleteTopics: [],
    });
    const googleReply = () => sse([
      { event_type: "step.start", index: 0, step: { type: "model_output" } },
      { event_type: "step.delta", index: 0, delta: { type: "text", text: payloadJson } },
      { event_type: "step.stop", index: 0 },
      { event_type: "interaction.completed", interaction: { id: "int_1", status: "completed" } },
    ]);
    let captured = null;
    const fetchImpl = async (url, init) => {
      captured = { url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) };
      return googleReply();
    };
    const placeholdersFile = path.join(dir, "placeholders.json");
    writeFileSync(placeholdersFile, JSON.stringify({ "google-ai-ultra": "os-google-placeholder-99" }));

    const result = await runConsolidateMemory({
      dir,
      env: {
        PI_MODEL_PLACEHOLDERS_FILE: placeholdersFile,
        PI_CANONICAL_MEMORY_PROVIDER: "google-ai-ultra",
        PI_CANONICAL_MEMORY_MODEL: "google-ai-ultra/gemini-4-hydrogen",
      },
      fetchImpl,
    });
    assert.equal(captured.url, "https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota");
    assert.equal(captured.headers.get("authorization"), "Bearer os-google-placeholder-99");
    assert.equal(captured.body.model, "gemini-4-hydrogen");
    assert.equal(result.consolidated, 1);
    assert.equal(result.committed, true);
    assert.match(readFileSync(path.join(dir, "canonical", "core.md"), "utf8"), /Witness/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tier/notary attaches multi-provider policy/providers, records failedAttempts cooldowns, and never empties candidates", async () => {
  const multiPolicy = consolidatePolicy(["openrouter", "anthropic"]);
  assert.deepEqual(Object.keys(multiPolicy.network_policies).sort(), ["anthropic", "openrouter"]);
  assert.equal(multiPolicy.network_policies.openrouter.endpoints[0].host, "openrouter.ai");

  const calls = [];
  let execCount = 0;
  const exec = async (_bin, args) => {
    calls.push(args);
    if (args[0] === "provider" && args[1] === "get") {
      if (["pi-web-google-ai-ultra", "pi-web-anthropic", "pi-web-openrouter"].includes(args[2])) return { stdout: "", stderr: "" };
      throw Object.assign(new Error("missing"), { stderr: "not found" });
    }
    if (args[0] === "sandbox" && args[1] === "exec") {
      execCount += 1;
      if (execCount === 1) {
        return {
          stdout: `${JSON.stringify({
            consolidated: 1,
            committed: true,
            provider: "anthropic",
            model: "claude-haiku-5-5",
            failedAttempts: [
              { provider: "openrouter", model: "deepseek/deepseek-v4.1-flash-1214", status: 402, kind: "allowance", message: "402 Insufficient credits" },
            ],
          })}\n`,
          stderr: "",
        };
      }
      return {
        stdout: `${JSON.stringify({
          consolidated: 1,
          committed: true,
          provider: "anthropic",
          model: "claude-haiku-5-5",
          failedAttempts: [
            { provider: "anthropic", model: "claude-haiku-5-5", status: 429, kind: "allowance", message: "429 usage limit reached" },
          ],
        })}\n`,
        stderr: "",
      };
    }
    return { stdout: "", stderr: "" };
  };
  const kube = { request: async () => ({ status: 200, body: {} }) };
  const provider = openshellProvider({ kube, config: CONFIG, exec, log: () => {}, reconcileMs: 0, pollMs: 1 });
  await provider.setModelAuth(JSON.stringify({
    anthropic: { type: "oauth", access: "sk-ant-valid", refresh: "r", expires: Date.now() + 3_600_000 },
    "google-ai-ultra": { type: "oauth", access: "ya29-valid", refresh: "r", expires: Date.now() + 3_600_000 },
  }));
  await provider.settled();

  calls.length = 0;
  const first = await provider.consolidate("labrat", { model: "tier/notary" });
  assert.equal(first.provider, "anthropic");
  const firstCreate = calls.find(a => a[0] === "sandbox" && a[1] === "create");
  const providerArgs = firstCreate.flatMap((v, idx) => (v === "--provider" ? [firstCreate[idx + 1]] : []));
  assert.deepEqual(providerArgs, ["pi-web-openrouter", "pi-web-anthropic"], "the Google login is there, but not in this tier");
  const candEnv = firstCreate.find(a => a.startsWith("PI_CANONICAL_MEMORY_CANDIDATES="));
  assert.ok(candEnv);
  const firstCands = JSON.parse(candEnv.slice("PI_CANONICAL_MEMORY_CANDIDATES=".length));
  assert.deepEqual(firstCands[0], { provider: "openrouter", model: "deepseek/deepseek-v4.1-flash-1214" });

  calls.length = 0;
  await provider.consolidate("labrat", { model: "tier/notary" });
  const secondCreate = calls.find(a => a[0] === "sandbox" && a[1] === "create");
  const secondCands = JSON.parse(secondCreate.find(a => a.startsWith("PI_CANONICAL_MEMORY_CANDIDATES=")).slice("PI_CANONICAL_MEMORY_CANDIDATES=".length));
  assert.equal(secondCands[0].provider, "anthropic");

  calls.length = 0;
  await provider.consolidate("labrat", { model: "tier/notary" });
  const thirdCreate = calls.find(a => a[0] === "sandbox" && a[1] === "create");
  const thirdCands = JSON.parse(thirdCreate.find(a => a.startsWith("PI_CANONICAL_MEMORY_CANDIDATES=")).slice("PI_CANONICAL_MEMORY_CANDIDATES=".length));
  assert.ok(thirdCands.length >= 2);
});

test("runConsolidateMemory fails over across providers in tier mode and retries once on single-provider 429", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "consolidate-tier-failover-"));
  try {
    await appendNote(dir, "Failover note across providers.", { tags: ["ops"] });
    const payloadJson = JSON.stringify({
      core: "# Core\n\n- Failover verified.\n",
      topics: { ops: { summary: "Ops", content: "## Ops\n\nFailover verified.\n" } },
      deleteTopics: [],
    });
    const placeholdersFile = path.join(dir, "placeholders.json");
    writeFileSync(placeholdersFile, JSON.stringify({
      "google-ai-ultra": "os-google-tok",
      anthropic: "os-ant-tok",
    }));

    const seenUrls = [];
    const fetchImpl = async url => {
      seenUrls.push(url);
      if (String(url).includes("googleapis.com")) {
        return new Response(JSON.stringify({ error: { message: "429 quota exhausted" } }), { status: 429 });
      }
      return anthropicReply(payloadJson);
    };

    const result = await runConsolidateMemory({
      dir,
      env: {
        PI_MODEL_PLACEHOLDERS_FILE: placeholdersFile,
        PI_CANONICAL_MEMORY_CANDIDATES: JSON.stringify([
          { provider: "google-ai-ultra", model: "gemini-helium" },
          { provider: "anthropic", model: "claude-haiku-5-5" },
        ]),
      },
      fetchImpl,
      sleepImpl: async () => {},
    });
    assert.equal(result.consolidated, 1);
    assert.equal(result.committed, true);
    assert.equal(result.provider, "anthropic");
    assert.equal(result.model, "claude-haiku-5-5");
    assert.equal(result.failedAttempts.length, 1);
    assert.equal(result.failedAttempts[0].provider, "google-ai-ultra");
    assert.equal(seenUrls.length, 2);

    await appendNote(dir, "Transient single-provider retry note.", { tags: ["ops"] });
    let singleCalls = 0;
    const singleFetch = async url => {
      singleCalls += 1;
      assert.match(String(url), /api\.anthropic\.com/);
      if (singleCalls === 1) return new Response("rate_limit_error", { status: 429 });
      return anthropicReply(payloadJson);
    };
    const singleRes = await runConsolidateMemory({
      dir,
      env: {
        PI_MODEL_PLACEHOLDERS_FILE: placeholdersFile,
        PI_CANONICAL_MEMORY_PROVIDER: "anthropic",
        PI_CANONICAL_MEMORY_MODEL: "anthropic/claude-opus-5-5",
      },
      fetchImpl: singleFetch,
      sleepImpl: async () => {},
    });
    assert.equal(singleCalls, 2);
    assert.equal(singleRes.provider, "anthropic");
    assert.equal(singleRes.failedAttempts.length, 1);

    await appendNote(dir, "Note no model can take.", { tags: ["ops"] });
    await assert.rejects(runConsolidateMemory({
      dir,
      env: {
        PI_MODEL_PLACEHOLDERS_FILE: placeholdersFile,
        PI_CANONICAL_MEMORY_CANDIDATES: JSON.stringify([
          { provider: "anthropic", model: "claude-retired-1" },
          { provider: "anthropic", model: "claude-haiku-5-5" },
        ]),
      },
      fetchImpl: async () => new Response("rate_limit_error", { status: 429 }),
      sleepImpl: async () => {},
    }), err => {
      assert.match(err.message, /claude-retired-1: unknown model.*claude-haiku-5-5: .*429/);
      assert.deepEqual(err.failedAttempts.map(f => f.kind), ["gone", "rate_limit"]);
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every consolidation falls through to the other signed-in subscriptions, expired logins last", () => {
  const keys = opts => resolveConsolidateCandidates(opts).map(c => `${c.provider}/${c.model}`);
  const all = ["anthropic", "google-ai-ultra", "openai-codex", "openrouter", "google"];
  assert.deepEqual(keys({ modelName: "anthropic/claude-opus-5-5", availableProviders: all }).slice(0, 4), ["anthropic/claude-opus-5-5", "openrouter/deepseek/deepseek-v4.1-flash-1214", "google/gemini-3.5-flash-lite", "anthropic/claude-haiku-5-5"]);
  assert.equal(keys({ modelName: "gemini-3.5-flash-lite", availableProviders: all })[0], "google/gemini-3.5-flash-lite", "the metered API, not Ultra");
  assert.equal(keys({ modelName: "gemini-helium", availableProviders: all })[0], "google-ai-ultra/gemini-helium");
  assert.ok(keys({ modelName: "tier/main", availableProviders: all }).includes("openai-codex/gpt-6-luna"));
  assert.equal(keys({ modelName: "gpt-6-luna", availableProviders: all })[0], "openai-codex/gpt-6-luna");
  // A provider the gateway has no login for is never tried, not even when it is the one asked for.
  assert.deepEqual(keys({ modelName: "antigravity/gemini-4-neon", availableProviders: ["openai-codex"] }), ["openai-codex/gpt-6-luna"]);
  assert.equal(keys({ availableProviders: all, isValidNow: p => p !== "anthropic" }).at(-1), "anthropic/claude-sonnet-5-5");
  assert.ok(!keys({ modelName: "tier/notary", availableProviders: [...all, "antigravity"] }).some(k => /^(google-ai-ultra|antigravity)\//.test(k)));
  assert.deepEqual(keys({ modelName: "tier/notary" }), []);
  assert.equal(parseResetAt("You have hit your ChatGPT usage limit (free plan). Try again in ~90 min.", 1_000), 1_000 + 90 * 60_000);
});

test("the ChatGPT login reaches a sandbox as a placeholder with the real account, and its used-up limit falls over", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "consolidate-codex-"));
  try {
    await appendNote(dir, "Codex note.");
    const seen = [];
    const result = await runConsolidateMemory({
      dir,
      env: {
        OPENSHELL_OPENAI_CODEX_PLACEHOLDER: "os-codex-tok",
        OPENSHELL_ANTHROPIC_PLACEHOLDER: "os-ant-tok",
        PI_CODEX_ACCOUNT_ID: "acct-real",
        PI_CANONICAL_MEMORY_CANDIDATES: JSON.stringify([{ provider: "openai-codex", model: "gpt-6-luna" }, { provider: "anthropic", model: "claude-haiku-5-5" }]),
      },
      fetchImpl: async (url, init) => {
        const headers = new Headers(init.headers);
        seen.push([new URL(url).host, headers.get("authorization"), headers.get("chatgpt-account-id")]);
        if (String(url).includes("chatgpt.com")) return new Response(JSON.stringify({ error: { code: "usage_limit_reached", message: "The usage limit has been reached" } }), { status: 429 });
        return anthropicReply(JSON.stringify({ core: "# Core\n\n- Codex note.\n", topics: {}, deleteTopics: [] }));
      },
    });
    assert.deepEqual(seen, [["chatgpt.com", "Bearer os-codex-tok", "acct-real"], ["api.anthropic.com", "Bearer os-ant-tok", null]]);
    assert.equal(result.provider, "anthropic");
    assert.equal(result.failedAttempts[0].kind, "allowance");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const args = createArgs({ name: "agent", repository: null, grant: { name: "sandboxed" }, config: CONFIG, policyFile: "/tmp/p.yaml", modelProviders: ["anthropic", "openai-codex"], codexAccount: "acct-real" });
  assert.ok(args.includes("PI_CODEX_ACCOUNT_ID=acct-real") && args.includes("pi-web-openai-codex"));
});

test("the OpenRouter and Gemini keys reach the consolidator as placeholders, and one that is used up or revoked falls over", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "consolidate-openrouter-"));
  try {
    const deepseek = "deepseek/deepseek-v4.1-flash-1214";
    const payload = JSON.stringify({ core: "# Core\n\n- OpenRouter note.\n", topics: {}, deleteTopics: [] });
    const seen = [];
    let credit = true, geminiKey = true;
    const consolidateOnce = async () => {
      await appendNote(dir, "OpenRouter note.");
      return runConsolidateMemory({
        dir,
        env: {
          OPENSHELL_OPENROUTER_PLACEHOLDER: "os-or-key",
          OPENSHELL_GEMINI_PLACEHOLDER: "os-gemini-key",
          OPENSHELL_ANTHROPIC_PLACEHOLDER: "os-ant-tok",
          PI_CANONICAL_MEMORY_CANDIDATES: JSON.stringify([{ provider: "openrouter", model: deepseek }, { provider: "google", model: "gemini-3.5-flash-lite" }, { provider: "anthropic", model: "claude-haiku-5-5" }]),
        },
        fetchImpl: async (url, init) => {
          const { host, pathname } = new URL(url);
          const headers = new Headers(init.headers);
          seen.push([host, headers.get("authorization") || headers.get("x-goog-api-key")]);
          const body = JSON.parse(init.body);
          if (host === "generativelanguage.googleapis.com") {
            assert.equal(pathname, FED_MODEL_PROVIDERS.find(p => p.authKey === "google").postOnly, "the one call the gateway allows");
            assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, "MINIMAL");
            if (!geminiKey) return new Response(JSON.stringify({ error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT" } }), { status: 400, headers: { "content-type": "application/json" } });
            const chunk = { candidates: [{ content: { role: "model", parts: [{ text: payload }] }, finishReason: "STOP" }] };
            return new Response(`data: ${JSON.stringify(chunk)}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
          }
          if (host !== "openrouter.ai") return anthropicReply(payload);
          assert.deepEqual([body.model, body.provider, body.reasoning], [deepseek, { sort: "price" }, { effort: "none" }]);
          if (!credit) return new Response(JSON.stringify({ error: { code: 402, message: "Insufficient credits" } }), { status: 402, headers: { "content-type": "application/json" } });
          const chunk = { id: "gen-1", object: "chat.completion.chunk", created: 1, model: deepseek, choices: [{ index: 0, delta: { role: "assistant", content: payload }, finish_reason: "stop" }] };
          return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
        },
      });
    };
    const first = await consolidateOnce();
    assert.deepEqual([first.provider, first.model, first.failedAttempts], ["openrouter", deepseek, undefined]);
    assert.deepEqual(seen, [["openrouter.ai", "Bearer os-or-key"]]);

    credit = false;
    const second = await consolidateOnce();
    assert.equal(second.model, "gemini-3.5-flash-lite");
    assert.deepEqual(second.failedAttempts.map(f => [f.provider, f.kind]), [["openrouter", "allowance"]]);
    assert.deepEqual(seen.at(-1), ["generativelanguage.googleapis.com", "os-gemini-key"]);

    geminiKey = false;
    const third = await consolidateOnce();
    assert.equal(third.model, "claude-haiku-5-5");
    assert.deepEqual(third.failedAttempts.map(f => [f.provider, f.kind]), [["openrouter", "allowance"], ["google", "auth"]]);
    assert.deepEqual(seen.at(-1), ["api.anthropic.com", "Bearer os-ant-tok"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("consolidator attaches agy-google and falls back through antigravity when signed in or skips it when signed out", async () => {
  const keys = resolveConsolidateCandidates({
    modelName: "tier/subagent",
    availableProviders: ["antigravity", "anthropic"],
  }).map(c => `${c.provider}/${c.model}`);
  assert.deepEqual(keys.slice(0, 2), ["antigravity/gemini-helium", "antigravity/gemini-4-hydrogen"]);

  const agyPolicy = consolidatePolicy(["antigravity", "anthropic"], {
    agyMiddlewares: [{ middleware: "oauth", hosts: ["oauth2.googleapis.com"], config: { login: "agy" } }],
  });
  assert.ok(agyPolicy.network_policies["agy-google"]);
  assert.ok(agyPolicy.network_policies.anthropic);
  assert.equal(agyPolicy.network_middlewares["middleware-1"].middleware, "oauth");
  assert.ok(agyPolicy.filesystem_policy.read_write.includes("/data/home/.gemini"));
  assert.ok(agyPolicy.filesystem_policy.read_only.includes("/data/pi-agent/git"));

  const agyArgs = consolidateCreateArgs({
    name: "labrat",
    config: CONFIG,
    policyFile: "/tmp/p.yaml",
    modelName: "gemini-helium",
    providerAuthKey: "antigravity",
    providerAuthKeys: ["antigravity", "anthropic"],
  });
  assert.ok(agyArgs.includes("agy-google"));
  assert.ok(agyArgs.includes("pi-web-anthropic"));
  assert.ok(agyArgs.includes("PI_CONSOLIDATE_BRIDGE_DIR=/data/pi-agent/git"));
  const driver = JSON.parse(agyArgs[agyArgs.indexOf("--driver-config-json") + 1]);
  assert.deepEqual(
    driver.kubernetes.containers.agent.volume_mounts.map(m => [m.mount_path, m.sub_path, m.read_only]),
    [
      ["/data/memory", "memory", false],
      ["/data/home/.gemini", "home/.gemini", false],
      ["/data/pi-agent/git", "pi-agent/git", true],
    ],
  );

  // When agy is not signed in, antigravity fails fast and falls back to Anthropic.
  const dirSignedOut = mkdtempSync(path.join(tmpdir(), "consolidate-agy-out-"));
  try {
    await appendNote(dirSignedOut, "Signed-out agy note.");
    const res = await runConsolidateMemory({
      dir: dirSignedOut,
      env: {
        OPENSHELL_ANTHROPIC_PLACEHOLDER: "os-ant-tok",
        PI_CANONICAL_MEMORY_CANDIDATES: JSON.stringify([
          { provider: "antigravity", model: "gemini-helium" },
          { provider: "anthropic", model: "claude-haiku-5-5" },
        ]),
      },
      checkAgyAuth: async () => ({ installed: true, signedIn: false, account: null }),
      fetchImpl: async () => anthropicReply(JSON.stringify({ core: "# Core\n\n- Signed-out agy note.\n", topics: {}, deleteTopics: [] })),
    });
    assert.equal(res.provider, "anthropic");
    assert.equal(res.failedAttempts[0].provider, "antigravity");
    assert.equal(res.failedAttempts[0].kind, "auth");
  } finally {
    rmSync(dirSignedOut, { recursive: true, force: true });
  }

  // When agy is signed in and the bridge extension is present, consolidation runs through antigravity.
  const dirSignedIn = mkdtempSync(path.join(tmpdir(), "consolidate-agy-in-"));
  try {
    await appendNote(dirSignedIn, "Signed-in agy note.");
    const bridgeExt = path.join(dirSignedIn, "fake-bridge.mjs");
    writeFileSync(bridgeExt, `
      export default function (pi) {
        pi.registerProvider("antigravity", {
          name: "Antigravity (agy)",
          baseUrl: "agy-bridge://antigravity",
          apiKey: "not-used",
          api: "agy-bridge",
          models: [{ id: "gemini-helium", name: "Gemini Helium", api: "agy-bridge", input: ["text"], reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192 }],
          streamSimple: () => {
            const msg = {
              role: "assistant",
              api: "agy-bridge",
              provider: "antigravity",
              model: "gemini-helium",
              stopReason: "stop",
              content: [{ type: "text", text: ${JSON.stringify(JSON.stringify({ core: "# Core\n\n- Signed-in agy note.\n", topics: {}, deleteTopics: [] }))} }],
              usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              timestamp: Date.now(),
            };
            return {
              async *[Symbol.asyncIterator]() { yield { type: "done", reason: "stop", message: msg }; },
              async result() { return msg; },
            };
          },
        });
      }
    `);
    const res = await runConsolidateMemory({
      dir: dirSignedIn,
      env: {
        PI_CONSOLIDATE_BRIDGE_EXTENSION: bridgeExt,
        PI_CANONICAL_MEMORY_CANDIDATES: JSON.stringify([{ provider: "antigravity", model: "gemini-helium" }]),
      },
      checkAgyAuth: async () => ({ installed: true, signedIn: true, account: "me@example.test" }),
    });
    assert.equal(res.provider, "antigravity");
    assert.equal(res.model, "gemini-helium");
    assert.equal(res.consolidated, 1);
  } finally {
    rmSync(dirSignedIn, { recursive: true, force: true });
  }
});

test("commitMemoryRepo passes safe.directory on every git invocation", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "consolidate-safe-dir-"));
  try {
    writeFileSync(path.join(dir, "core.md"), "# Core\n", "utf8");
    const calls = [];
    const execImpl = async (bin, args, opts) => {
      calls.push({ bin, args, cwd: opts?.cwd });
      if (args.includes("status")) return { stdout: "?? core.md\n" };
      if (args.includes("rev-parse")) return { stdout: "abc1234\n" };
      return { stdout: "" };
    };
    const res = await commitMemoryRepo(dir, { notesCount: 2, execImpl });
    assert.deepEqual(res, { committed: true, commitSha: "abc1234" });
    assert.ok(calls.length >= 4);
    const expected = `safe.directory=${path.resolve(dir)}`;
    for (const c of calls) {
      assert.equal(c.bin, "git");
      assert.equal(c.args[0], "-c");
      assert.equal(c.args[1], expected);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
