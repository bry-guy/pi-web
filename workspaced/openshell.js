import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { createSecureContext } from "node:tls";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import YAML from "yaml";
import { DEFAULT_GRANT, grantError, MODEL_PROVIDER } from "./grants.js";
import { DATA, DEFAULT_NAMING, pvcManifest, WORKSPACE_PORT, workerEnv, workspaceNaming } from "./manifests.js";

// Workers as NVIDIA OpenShell sandboxes (CLI 0.1.10), driven through the `openshell` CLI. A sandbox
// named ws-<name> runs the worker image with the PVC ws-<name> at /data, exposes the worker port
// through the gateway, and gets a policy built from its grant. The gateway's sandbox list (labels and
// annotations) is the record; workspaced keeps no database. See docs/workspaced.md#openshell.

// The worker image's node. A rule's binaries also match their child processes, so node covers
// everything the worker runs (pi, git, the bash tool).
const NODE = "/usr/local/bin/node";

/** Short hash of a sandbox's creation inputs; stable while image and grant are unchanged. */
export function sandboxSpec(image, grant) {
  return createHash("sha256").update(JSON.stringify({ image, grant: grant || null })).digest("hex").slice(0, 16);
}
// Model login (docs/workspaced.md#model-login): the gateway provider MODEL_PROVIDER holds the Claude access
// token; a sandbox sees only a placeholder in this variable, which the worker's shim sends as the bearer.
const PLACEHOLDER_VAR = "OPENSHELL_ANTHROPIC_PLACEHOLDER";
// In the worker's agent dir (workerEnv's PI_CODING_AGENT_DIR). The shim prefers it over its env.
export const PLACEHOLDER_FILE = DEFAULT_NAMING.placeholderFile;
const PROFILE_FILE = fileURLToPath(new URL("./pi-web-anthropic.yaml", import.meta.url));
// Placeholders are versioned and a running process keeps the one it started with; a new process (this exec)
// sees the current one, so writing it to the file moves the running worker to it.
const writePlaceholderScript = file => `[ -n "$${PLACEHOLDER_VAR}" ] || exit 0; mkdir -p ${path.posix.dirname(file)} && printenv ${PLACEHOLDER_VAR} > ${file}.tmp && mv ${file}.tmp ${file}`;
const PHASE_STATE = { Ready: "running", Stopped: "sleeping", Stopping: "sleeping", Suspended: "sleeping", Suspending: "sleeping", Error: "failed" };
// OpenShell 0.1.10 caps sandbox names at 19 characters (its workspace PVC is workspace-<ws>--<sandbox>).
const MAX_SANDBOX_NAME = 19;

/** Deterministic OpenShell sandbox name (<= 19 chars); keeps short ws-<name> intact for existing sandboxes. */
export function sandboxName(name) {
  const full = `ws-${name}`;
  if (full.length <= MAX_SANDBOX_NAME) return full;
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 6);
  const prefix = name.slice(0, MAX_SANDBOX_NAME - 3 - 1 - hash.length).replace(/-+$/, "");
  return prefix ? `ws-${prefix}-${hash}` : `ws-${hash}`;
}

/** Deterministic OpenShell sandbox name for a one-shot memory consolidator (<= 19 chars, never collides with ws-*). */
export function consolidateSandboxName(name) {
  const hash = createHash("sha256").update(`consolidate:${name}`).digest("hex").slice(0, 6);
  const prefix = name.slice(0, MAX_SANDBOX_NAME - 3 - 1 - hash.length).replace(/-+$/, "");
  return prefix ? `mc-${prefix}-${hash}` : `mc-${hash}`;
}

/** Policy for the out-of-band memory consolidator sandbox: /data/memory RW and api.anthropic.com only. */
export function consolidatePolicy() {
  return {
    version: 1,
    filesystem_policy: {
      include_workdir: true,
      read_only: ["/bin", "/usr", "/lib", "/proc", "/dev/urandom", "/etc", "/var/log", "/app"],
      read_write: ["/tmp", "/dev/null", `${DATA}/memory`],
    },
    landlock: { compatibility: "best_effort" },
    network_policies: {
      anthropic: {
        name: "anthropic",
        endpoints: [{ protocol: "rest", enforcement: "enforce", host: "api.anthropic.com", port: 443, access: "read-write" }],
        binaries: [{ path: NODE }],
      },
    },
  };
}

/** Argv for creating the one-shot memory consolidator sandbox (ws-<name> /memory RW + MODEL_PROVIDER only). */
export function consolidateCreateArgs({ name, config, policyFile, modelName = null }) {
  const naming = config?.naming || DEFAULT_NAMING;
  const env = [
    { name: "PI_CANONICAL_MEMORY_DIR", value: `${DATA}/memory` },
    ...(modelName ? [{ name: "PI_CANONICAL_MEMORY_MODEL", value: modelName }] : []),
  ];
  const driver = { kubernetes: {
    volumes: [{ name: "data", persistent_volume_claim: { claim_name: `ws-${name}`, read_only: false } }],
    containers: { agent: { volume_mounts: [{ name: "data", mount_path: `${DATA}/memory`, sub_path: "memory", read_only: false }] } },
  } };
  return [
    "sandbox", "create", "--name", consolidateSandboxName(name), "--from", config.image, "--policy", policyFile,
    "--detach", "--no-tty", "--restart-policy", "never", "--no-auto-providers",
    "--provider", MODEL_PROVIDER,
    "--label", `${naming.openshellManagedLabel}=${naming.managedBy}-consolidator`, "--label", `${naming.openshellNameLabel}=${name}`,
    ...env.flatMap(e => ["--env", `${e.name}=${e.value}`]),
    "--driver-config-json", JSON.stringify(driver),
    "--", "sleep", "600",
  ];
}

export function openshellConfig(env = process.env) {
  if (!env.OPENSHELL_GATEWAY_ENDPOINT) return null;
  const endpoint = env.OPENSHELL_GATEWAY_ENDPOINT.replace(/\/+$/, "");
  const configHome = env.XDG_CONFIG_HOME || path.join(env.HOME || "", ".config");
  return {
    endpoint,
    gateway: env.OPENSHELL_GATEWAY || null,
    configHome: env.XDG_CONFIG_HOME || null,
    // The CLI's own client bundle for that gateway: an https endpoint is mutual TLS.
    tlsDir: endpoint.startsWith("https:") && env.OPENSHELL_GATEWAY ? path.join(configHome, "openshell", "gateways", env.OPENSHELL_GATEWAY, "mtls") : null,
    workspace: env.OPENSHELL_WORKSPACE || "default",
    bin: env.OPENSHELL_BIN || "openshell",
    namespace: env.OPENSHELL_NAMESPACE || "openshell",
    serviceDomain: env.OPENSHELL_SERVICE_DOMAIN || "openshell.localhost",
    image: env.WORKSPACE_IMAGE || "ghcr.io/bry-guy/pi-web:latest",
    storage: env.WORKSPACE_STORAGE || "20Gi",
    storageClassName: env.WORKSPACE_STORAGE_CLASS || null,
    naming: workspaceNaming(env),
  };
}

// Base (as the spike's worker-policy.yaml: the app read-only, /data the only writable data) plus the
// grant's egress rules, the model API when the model login is attached, and npm for grant packages.
// No rule, no network: OpenShell denies by default.
export function sandboxPolicy(grant, { model = false } = {}) {
  const policy = {
    version: 1,
    filesystem_policy: {
      include_workdir: true,
      read_only: ["/bin", "/usr", "/lib", "/proc", "/dev/urandom", "/etc", "/var/log", "/app"],
      read_write: ["/tmp", "/dev/null", DATA],
    },
    landlock: { compatibility: "best_effort" },
  };
  const rules = Array.isArray(grant?.egress) ? grant.egress : [];
  const named = (name, endpoint) => ({ name, endpoints: [{ protocol: "rest", enforcement: "enforce", ...endpoint }], binaries: [{ path: NODE }] });
  const network = {
    ...Object.fromEntries(rules.map((r, i) => [`egress-${i + 1}`, {
      name: `${r.host}:${r.port}`,
      endpoints: [{
        host: r.host,
        port: r.port,
        protocol: "rest",
        enforcement: "enforce",
        ...(r.rules?.length
          ? { rules: r.rules.map(hr => ({ allow: { method: hr.method, path: hr.path } })) }
          : { access: r.access || "full" }),
        ...(r.allowEncodedSlash ? { allow_encoded_slash: true } : {}),
      }],
      binaries: (r.binaries || [NODE]).map(p => ({ path: p })),
    }])),
    ...(model ? { anthropic: named("anthropic", { host: "api.anthropic.com", port: 443, access: "read-write" }) } : {}),
    // Scoped package names are %2F-encoded in registry paths; git:/https: packages also run npm install.
    ...(grant?.packages?.length ? { npm: named("npm", { host: "registry.npmjs.org", port: 443, access: "read-write", allow_encoded_slash: true }) } : {}),
  };
  if (Object.keys(network).length) policy.network_policies = network;
  // Supervisor middleware registered on the gateway, run in the grant's order.
  if (grant?.middlewares?.length) policy.network_middlewares = Object.fromEntries(grant.middlewares.map((m, i) => [`middleware-${i + 1}`, {
    middleware: m.middleware, order: i, endpoints: { include: m.hosts }, ...(m.config ? { config: m.config } : {}),
  }]));
  return policy;
}

// The argv after `openshell` that creates a worker's sandbox (flags as in the spike's run.sh t3).
// model: attach the fed model login (MODEL_PROVIDER) and tell the worker where its placeholder file is.
export function createArgs({ name, repository, grant, config, policyFile, model = false }) {
  const naming = config?.naming || DEFAULT_NAMING;
  const env = [
    ...workerEnv({ name, repository, naming }), { name: "HOST", value: "127.0.0.1" },
    // Every sandbox, with or without a model: the worker offers no role runner inside one (server/role-runner.js).
    { name: "PI_WEB_SANDBOX", value: "1" },
    ...(model ? [{ name: "PI_ANTHROPIC_PLACEHOLDER_FILE", value: naming.placeholderFile }] : []),
    ...(grant?.packages?.length ? [{ name: "PI_WEB_PACKAGES", value: JSON.stringify(grant.packages) }] : []),
    ...(grant?.memory ? [
      { name: "PI_CANONICAL_MEMORY_DIR", value: `${DATA}/memory` },
      { name: "PI_CANONICAL_MEMORY_AUTO_CONSOLIDATE", value: "0" },
    ] : []),
    ...Object.entries(grant?.environment || {}).map(([n, value]) => ({ name: n, value })),
  ];
  const providers = [...(model ? [MODEL_PROVIDER] : []), ...(grant?.providers || [])];
  // When canonical memory is enabled, mount /data/memory RO and overlay /data/memory/inbox RW via
  // Kubernetes sub_path bind mounts so workers can append notes but cannot tamper with canonical/,
  // archive/, or the local memory git repository.
  const volumeMounts = grant?.memory
    ? [
        { name: "data", mount_path: DATA, read_only: false },
        { name: "data", mount_path: `${DATA}/memory`, sub_path: "memory", read_only: true },
        { name: "data", mount_path: `${DATA}/memory/inbox`, sub_path: "memory/inbox", read_only: false },
      ]
    : [{ name: "data", mount_path: DATA, read_only: false }];
  const driver = { kubernetes: {
    volumes: [{ name: "data", persistent_volume_claim: { claim_name: `ws-${name}`, read_only: false } }],
    containers: { agent: { volume_mounts: volumeMounts } },
  } };
  return [
    "sandbox", "create", "--name", sandboxName(name), "--from", config.image, "--policy", policyFile,
    "--expose", String(WORKSPACE_PORT), "--detach", "--no-tty", "--restart-policy", "on-failure", "--no-auto-providers",
    ...providers.flatMap(p => ["--provider", p]),
    "--label", `${naming.openshellManagedLabel}=${naming.managedBy}`, "--label", `${naming.openshellNameLabel}=${name}`,
    "--annotation", `${naming.openshellGrantAnnotation}=${grant?.name || DEFAULT_GRANT}`, "--annotation", `${naming.openshellImageAnnotation}=${config.image}`,
    "--annotation", `${naming.openshellSpecAnnotation}=${sandboxSpec(config.image, grant)}`,
    ...(repository ? ["--annotation", `${naming.openshellRepoAnnotation}=${repository}`] : []),
    ...env.flatMap(e => ["--env", `${e.name}=${e.value}`]),
    "--driver-config-json", JSON.stringify(driver),
    "--", "node", "/app/server/index.js",
  ];
}

const httpError = (message, status, code) => Object.assign(new Error(message), { status, code });

// The client bundle as the CLI lays it out (a kubernetes.io/tls Secret's keys). Returns a getter for
// { agent, error }: files are re-read only when a stat (at most every checkMs) shows they changed,
// as when a rotated Secret is remounted. One log line per change between usable and not.
export function mtlsAgent(dir, { log = console.log, checkMs = 30_000, now = Date.now } = {}) {
  const files = ["ca.crt", "tls.crt", "tls.key"].map(f => path.join(dir || "", f));
  let checked = -Infinity;
  let state = { sig: null, agent: null, error: null };
  function load() {
    try {
      if (!dir) throw new Error("OPENSHELL_GATEWAY is not set");
      const sig = files.map(f => { const s = statSync(f); return `${s.ino}:${s.mtimeMs}:${s.size}`; }).join();
      if (sig === state.sig) return;
      const [ca, cert, key] = files.map(f => readFileSync(f));
      createSecureContext({ ca, cert, key }); // throws on unparsable PEM or a key that isn't the cert's
      if (state.error) log(`workspaced: OpenShell mTLS bundle at ${dir} is usable again`);
      // Old agents are left to finish their streams; without keepAlive they hold no idle sockets.
      state = { sig, agent: new https.Agent({ ca, cert, key }), error: null };
    } catch (e) {
      if (!state.error) log(`workspaced: OpenShell mTLS bundle at ${dir} is unusable (${e.message}); sandbox workers answer 502 openshell_tls_unavailable until it is fixed`);
      state = { sig: null, agent: null, error: e.message };
    }
  }
  return () => {
    if (now() - checked >= checkMs) { checked = now(); load(); }
    return state;
  };
}

// One `sandbox list -o json` entry as a workspace.
// current: { image, specOf(grantName) } to tell an outdated sandbox; specOf returns null for a grant it cannot resolve.
function toWorkspace(s, current = null, naming = DEFAULT_NAMING) {
  const state = PHASE_STATE[s.phase] || "starting";
  const grantName = s.annotations?.[naming.openshellGrantAnnotation] || DEFAULT_GRANT;
  const want = current?.specOf?.(grantName) ?? null;
  const outdated = Boolean(current && s.phase && s.phase !== "Provisioning" && (
    (current.image && s.annotations?.[naming.openshellImageAnnotation] !== current.image) ||
    (want !== null && s.annotations?.[naming.openshellSpecAnnotation] !== want)));
  // The first condition with a message is usually "Sandbox is not suspended"; the failing one is False.
  const failure = (s.conditions || []).find(c => c.status === "False" && c.type !== "Suspended" && c.message)?.message;
  return {
    name: s.labels?.[naming.openshellNameLabel] || null,
    provider: "openshell",
    repository: s.annotations?.[naming.openshellRepoAnnotation] || null,
    grant: grantName,
    image: s.annotations?.[naming.openshellImageAnnotation] || null,
    phase: s.phase,
    ready: s.phase === "Ready",
    state,
    problem: state === "failed" ? { reason: "SandboxError", message: failure || "The sandbox reported an error.", fatal: true, restarts: 0, last: null } : null,
    pinned: false,
    resources: null,
    // A new image or grant means delete + create on the same PVC (upgrade, or the next wake).
    outdated,
  };
}

// exec(bin, args, {env, timeout}) resolves { stdout, stderr }: execFile's promise form, injectable for tests.
// reconcileMs: how often the model login is re-fed (if it changed) and every running sandbox's placeholder file rewritten.
// feedRetryMs: the quick retries after a failed feed, before the reconcile tick takes over.
// feedWaitMs: how long creating or waking a worker waits for a feed when the gateway may lack the current login.
// settleWaitMs: how long creating or waking a worker waits for its placeholder file to be written.
// Worst case a wake or create waits feedWaitMs + settleWaitMs (40 s) on the model login before workspaced polls its health.
// setTimer/clearTimer: the feed retry timer, injectable for tests.
// grants: the current grants (object or getter) by name, to tell sandboxes created from an older grant or image.
export function openshellProvider({ kube, config, grants = null, exec = promisify(execFile), waitMs = 90_000, pollMs = 2_000, log = console.log, tlsCheckMs = 30_000, reconcileMs = 300_000, feedRetryMs = [5_000, 15_000, 45_000], feedWaitMs = 20_000, settleWaitMs = 20_000, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const naming = config?.naming || DEFAULT_NAMING;
  // The CLI gets only what it reads: never workspaced's own token or the workers' secrets.
  const own = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(PATH|HOME|XDG_CONFIG_HOME|OPENSHELL_.*)$/.test(k)));
  const env = {
    ...own, OPENSHELL_GATEWAY_ENDPOINT: config.endpoint, OPENSHELL_WORKSPACE: config.workspace, OPENSHELL_COLOR: "never",
    ...(config.gateway ? { OPENSHELL_GATEWAY: config.gateway } : {}), ...(config.configHome ? { XDG_CONFIG_HOME: config.configHome } : {}),
  };
  const pvcs = `/api/v1/namespaces/${config.namespace}/persistentvolumeclaims`;
  const endpoint = new URL(config.endpoint);
  const tls = endpoint.protocol === "https:" ? mtlsAgent(config.tlsDir, { log, checkMs: tlsCheckMs }) : null;
  tls?.(); // logs a bad bundle at startup
  // shortcut: pins live in memory (the CLI cannot change a sandbox's annotations); persist them if pinning sandboxes matters.
  const pinned = new Set();

  // secret: the model access token, for the one call that stores it; the CLI reads it from its env.
  async function run(args, timeout = 120_000, secret = null) {
    try {
      return (await exec(config.bin, args, { env: secret ? { ...env, [PLACEHOLDER_VAR]: secret } : env, timeout, maxBuffer: 16 * 1024 * 1024 })).stdout;
    } catch (e) {
      let detail = String(e.stderr || (e.killed ? "timed out" : `exit ${e.code ?? "unknown"}`)).replace(/\x1b\[[0-9;]*m/g, "").trim().split("\n").filter(Boolean).pop();
      if (secret) detail = String(detail).replaceAll(secret, "[redacted]");
      throw httpError(`openshell ${args.slice(0, 2).join(" ")} failed: ${detail}`, 502, "openshell_error");
    }
  }
  const succeeds = args => run(args, 30_000).then(() => true, () => false);

  // The model feed. modelAuth is the last auth.json web shared with this process (none after a restart until web
  // shares a changed one); fed is the access token this process last stored on the gateway.
  // feedError: the last feed attempt's error, null once one succeeds.
  let modelAuth = null, fed = null, providerExists = false, skipped = null, feedError = null, failures = 0, retry = null;
  let queue = Promise.resolve();
  const serial = fn => (queue = queue.then(fn, fn));
  // True if promise settles within ms; never rejects.
  const within = (promise, ms) => new Promise(resolve => {
    const timer = setTimeout(resolve, ms, false);
    const done = () => { clearTimeout(timer); resolve(true); };
    promise.then(done, done);
  });
  function accessToken() {
    let a = null;
    try { a = JSON.parse(modelAuth || "{}")?.anthropic; } catch { /* not JSON: no login */ }
    const why = a?.type !== "oauth" || typeof a.access !== "string" || !a.access ? "no Anthropic OAuth login" : !(a.expires > Date.now()) ? "the Anthropic login has expired" : null;
    if (why && why !== skipped) log(`workspaced: OpenShell model feed skipped: ${why}`);
    skipped = why;
    return why ? null : a.access;
  }
  // Stores the access token on the gateway; true when it did.
  async function feed() {
    const token = accessToken();
    if (!token || token === fed) return false;
    providerExists ||= await succeeds(["provider", "get", MODEL_PROVIDER]);
    if (providerExists) {
      // Look again next time if this fails: the provider may have been deleted on the gateway.
      try { await run(["provider", "update", MODEL_PROVIDER, "--credential", PLACEHOLDER_VAR, "--wait", "--timeout", "60"], 120_000, token); } catch (e) {
        // The CLI ends with this ("provider readiness wait did not complete for every selected sandbox; …") only after
        // the gateway stored the update, when an attached sandbox did not confirm it in time (a stopped one never does);
        // placeholders are rewritten by reconcile and settle, not by this wait.
        if (!e.message.includes("inspect the reported outcomes")) { providerExists = false; throw e; }
        log("workspaced: OpenShell stored the model login; some attached sandboxes did not confirm it (stopped ones never do; they get it on wake)");
      }
    } else {
      // shortcut: an existing profile is never re-imported; delete it on the gateway if pi-web-anthropic.yaml changes.
      if (!await succeeds(["profile", "describe", MODEL_PROVIDER])) await run(["profile", "import", "-f", PROFILE_FILE]);
      await run(["provider", "create", "--name", MODEL_PROVIDER, "--type", MODEL_PROVIDER, "--credential", PLACEHOLDER_VAR], 120_000, token);
      providerExists = true;
    }
    fed = token;
    log("workspaced: OpenShell gateway has the current model login");
    return true;
  }
  const placeholderArgs = name => ["sandbox", "exec", "-n", sandboxName(name), "--no-login-shell", "--timeout", "60", "--", "sh", "-c", writePlaceholderScript(naming.placeholderFile)];
  async function reconcile() {
    if (fed === null) return;
    for (const w of (await list()).filter(x => x.state === "running")) {
      await run(placeholderArgs(w.name), 90_000).catch(e => log(`workspaced: could not refresh the model placeholder in ws-${w.name}: ${e.message}`));
    }
  }
  const refreshFailed = e => log(`workspaced: OpenShell model placeholder refresh failed: ${e.message}`);
  // One feed attempt (run it through serial); never rejects. A failure is retried after each of feedRetryMs, then by the tick.
  async function tryFeed() {
    clearTimer(retry);
    retry = null;
    try {
      const changed = await feed();
      feedError = null;
      failures = 0;
      return changed;
    } catch (e) {
      feedError = e;
      const delay = feedRetryMs[failures++];
      log(`workspaced: OpenShell model feed failed (retried in ${delay ? `${delay / 1000} s` : `${Math.round(reconcileMs / 60_000)} min`}): ${e.message}`);
      if (delay) (retry = setTimer(() => feedAttempt(), delay)).unref?.();
      return false;
    }
  }
  // The feed attempt queued or running, which callers join instead of queueing their own (each failure moves the retry
  // schedule on). An attempt started early takes the place of a pending retry (tryFeed clears its timer).
  let attempt = null;
  function feedAttempt() {
    if (!attempt) {
      const mine = attempt = serial(tryFeed);
      mine.then(() => { if (attempt === mine) attempt = null; });
      serial(() => mine.then(changed => changed && reconcile()).catch(refreshFailed));
    }
    return attempt;
  }
  const tick = () => feedAttempt().then(changed => changed || serial(() => reconcile().catch(refreshFailed)));
  if (reconcileMs) setInterval(tick, reconcileMs).unref?.();
  // Before a worker is created or woken: if the gateway may lack the current login, feed now, waiting at most feedWaitMs.
  async function feedFirst(name) {
    if (!feedError && (fed !== null || !modelAuth)) return;
    if (!await within(feedAttempt(), feedWaitMs) || feedError) log(`workspaced: ws-${name} has no model login yet (the OpenShell model feed is failing); it gets one when a retry succeeds`);
  }
  // A sandbox just created or started accepts exec only after a few seconds; until then its worker uses its env.
  // Resolves once the placeholder is written or given up on. Skipped only when the gateway has no model provider: after a
  // restart this process has fed nothing yet, so it asks the gateway rather than trusting its own state.
  function settle(name) {
    return (async () => {
      if (fed === null && !(providerExists ||= await succeeds(["provider", "get", MODEL_PROVIDER]))) return;
      for (let i = 0; i < 30; i++) {
        try { await run(placeholderArgs(name), 90_000); return; } catch { await new Promise(r => setTimeout(r, pollMs)); }
      }
      log(`workspaced: could not write the model placeholder in ws-${name} yet; the next refresh retries`);
    })();
  }

  async function list() {
    const out = JSON.parse(await run(["sandbox", "list", "-o", "json", "--selector", `${naming.openshellManagedLabel}=${naming.managedBy}`], 10_000) || "{}");
    // shortcut: one page (100 sandboxes); follow next_page_token if a gateway ever holds more workers.
    const all = (typeof grants === "function" ? grants() : grants) || null;
    const current = { image: config.image, specOf: g => (all && all[g] ? sandboxSpec(config.image, all[g]) : null) };
    return (out.sandboxes || []).map(s => toWorkspace(s, current, naming)).filter(w => w.name).map(w => ({ ...w, pinned: pinned.has(w.name) }));
  }
  async function mustFind(name) {
    const w = (await list()).find(x => x.name === name);
    if (!w) throw httpError("no such workspace", 404, "no_such_workspace");
    return w;
  }
  async function waitFor(check, what) {
    const deadline = Date.now() + waitMs;
    while (!await check()) {
      if (Date.now() > deadline) throw httpError(`timed out waiting for ${what}`, 504, "openshell_timeout");
      await new Promise(r => setTimeout(r, pollMs));
    }
  }
  const stopped = name => waitFor(async () => (await mustFind(name)).phase === "Stopped", `ws-${name} to stop`);

  // The PVC OpenShell attaches: the labels mark it attachable to this workspace. An existing one is used as is.
  async function ensurePvc(name, repository) {
    const got = await kube.request("GET", `${pvcs}/ws-${name}`);
    if (got.status === 200) return;
    if (got.status !== 404) throw httpError(`kubernetes ${got.status}`, 502, "kubernetes_error");
    const pvc = pvcManifest({ name, repository, storage: config.storage, storageClassName: config.storageClassName, naming });
    Object.assign(pvc.metadata.labels, { "openshell.ai/sandbox-attachable": "true", "openshell.ai/sandbox-attachable-workspace": config.workspace });
    const res = await kube.request("POST", pvcs, pvc);
    if (res.status >= 300 && res.status !== 409) throw httpError(res.body?.message || `kubernetes ${res.status}`, 502, "kubernetes_error");
  }
  async function deletePvc(name) {
    const res = await kube.request("DELETE", `${pvcs}/ws-${name}`);
    if (res.status >= 300 && res.status !== 404) throw httpError(`kubernetes ${res.status}`, 502, "kubernetes_error");
    await waitFor(async () => (await kube.request("GET", `${pvcs}/ws-${name}`)).status === 404, `PVC ws-${name} to go`);
  }

  // Same PVC, new sandbox from the current image and grant. A failed create leaves the PVC and the
  // workspace unlisted until it is added or created again; the disk is never touched.
  async function recreate(w) {
    const all = (typeof grants === "function" ? grants() : grants) || {};
    const grant = all[w.grant];
    if (!grant) throw httpError(`grant ${w.grant} is gone; not recreating ws-${w.name}`, 409, "no_such_grant");
    await run(["sandbox", "delete", sandboxName(w.name)]);
    pinned.delete(w.name);
    await waitFor(async () => !(await list()).some(x => x.name === w.name), `ws-${w.name} to go`);
    await api.create({ name: w.name, repository: w.repository, grant });
    log(`workspaced: recreated ws-${w.name} from the current image and grant ${w.grant}`);
  }

  const api = {
    list,
    // Awake, idle workers (lifecycle checks idle): recreate now. Sleeping ones are recreated when next woken.
    async upgrade(name) {
      const w = await mustFind(name);
      if (!w.outdated || w.state === "sleeping" || w.pinned) return;
      await recreate(w);
    },
    async create({ name, repository, grant, score = null }) {
      if (score) throw httpError("score.yaml resources need a Kubernetes worker, not an OpenShell one", 501, "score_unsupported");
      const existing = (await list()).find(w => w.name === name);
      if (existing) {
        if ((existing.repository ?? null) !== (repository ?? null)) throw httpError("workspace name taken", 409, "workspace_name_taken");
        return existing;
      }
      await ensurePvc(name, repository);
      // First sandbox since this process started: store the model login first, or attach one an earlier process stored.
      await feedFirst(name);
      providerExists ||= fed === null && await succeeds(["provider", "get", MODEL_PROVIDER]);
      const model = fed !== null || providerExists;
      if (!model) log(`workspaced: ws-${name} starts without a model login (pi-web has not shared one with this workspaced yet)`);
      const dir = mkdtempSync(path.join(tmpdir(), "openshell-policy-"));
      try {
        const policyFile = path.join(dir, "policy.yaml");
        writeFileSync(policyFile, YAML.stringify(sandboxPolicy(grant, { model })));
        // --detach returns once OpenShell has the sandbox (~7 s), not when the worker answers; wake waits for it.
        await run(createArgs({ name, repository, grant, config, policyFile, model }), 600_000);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      // Before create returns (and so before the worker is listed and reported ready).
      if (model) await within(settle(name), settleWaitMs);
      // What the gateway will list, until it does.
      return toWorkspace({ phase: "Provisioning", labels: { [naming.openshellNameLabel]: name }, annotations: { [naming.openshellGrantAnnotation]: grant?.name || DEFAULT_GRANT, [naming.openshellImageAnnotation]: config.image, ...(repository ? { [naming.openshellRepoAnnotation]: repository } : {}) } }, null, naming);
    },
    async scale(name, replicas) {
      const w = await mustFind(name);
      if (replicas === 0 && w.state !== "sleeping") await run(["sandbox", "stop", sandboxName(name)]);
      if (replicas > 0 && w.state === "sleeping" && w.outdated) {
        await recreate(w);
        return;
      }
      if (replicas > 0 && w.state === "sleeping") {
        await feedFirst(name);
        await run(["sandbox", "start", sandboxName(name)]);
        // The file from before it slept may hold a placeholder of a login updated since, which no longer resolves.
        await within(settle(name), settleWaitMs);
      }
    },
    // New pod, same disk: stop, then start once it has stopped.
    async restart(name) {
      await run(["sandbox", "stop", sandboxName(name)]);
      await stopped(name);
      await run(["sandbox", "start", sandboxName(name)]);
      settle(name);
    },
    // Wipe the disk: stop, drop and recreate the PVC, start. Stays awake, as the kubernetes provider's reset.
    async reset(name) {
      const w = await mustFind(name);
      await run(["sandbox", "stop", sandboxName(name)]);
      await stopped(name);
      await deletePvc(name);
      await ensurePvc(name, w.repository);
      await run(["sandbox", "start", sandboxName(name)]);
      settle(name);
    },
    // The PVC holds unpushed work; it goes only when purged.
    async remove(name, { purge = false } = {}) {
      await run(["sandbox", "delete", sandboxName(name)]);
      pinned.delete(name);
      if (purge) await deletePvc(name);
    },
    async setPinned(name, on) {
      if (on) pinned.add(name); else pinned.delete(name);
    },
    // The gateway routes an exposed service by Host: <workspace>--<sandbox>.<domain>[:gateway port].
    upstream: name => {
      const { agent, error } = tls?.() || {};
      return {
        url: config.endpoint,
        headers: { host: `${config.workspace}--${sandboxName(name)}.${config.serviceDomain}${endpoint.port ? `:${endpoint.port}` : ""}` },
        ...(tls ? { agent } : {}),
        ...(error ? { error: { code: "openshell_tls_unavailable", message: `OpenShell client certificate unusable: ${error}` } } : {}),
      };
    },
    // shortcut: no GitHub login for sandbox workers; add one when a role needs it.
    async setGitHubAuth() {},
    // Never waits on the CLI: the feed runs in the background and failures are retried by the next tick.
    async setModelAuth(content) {
      modelAuth = content;
      // A running attempt may hold the old login: queue a new one for later wakes to join.
      attempt = null;
      feedAttempt();
    },
    // Out-of-band memory consolidation on ws-<name>'s PVC using a dedicated sandbox with MODEL_PROVIDER only.
    async consolidate(name, { model: modelName = null } = {}) {
      const pvc = await kube.request("GET", `${pvcs}/ws-${name}`);
      if (pvc.status === 404) throw httpError("no such workspace pvc", 404, "no_such_workspace");
      if (pvc.status !== 200) throw httpError(`kubernetes ${pvc.status}`, 502, "kubernetes_error");
      await feedFirst(name);
      providerExists ||= fed === null && await succeeds(["provider", "get", MODEL_PROVIDER]);
      if (fed === null && !providerExists) throw httpError("model login is not available on the OpenShell gateway yet", 503, "model_login_required");
      const mcName = consolidateSandboxName(name);
      await run(["sandbox", "delete", mcName], 30_000).catch(() => {});
      const dir = mkdtempSync(path.join(tmpdir(), "openshell-consolidate-"));
      try {
        const policyFile = path.join(dir, "policy.yaml");
        writeFileSync(policyFile, YAML.stringify(consolidatePolicy()));
        await run(consolidateCreateArgs({ name, config, policyFile, modelName }), 300_000);
        const execArgs = ["sandbox", "exec", "-n", mcName, "--no-login-shell", "--timeout", "300", "--", "node", "/app/workspaced/consolidate-memory.mjs"];
        let stdout = "";
        let lastErr = null;
        for (let i = 0; i < 15; i++) {
          try { stdout = await run(execArgs, 330_000); lastErr = null; break; } catch (e) {
            lastErr = e;
            // Sandbox exec rejects briefly while the pod finishes starting.
            if (!/not running|not ready|connect|starting|unavailable|timeout/i.test(e.message) || i === 14) break;
            await new Promise(r => setTimeout(r, pollMs));
          }
        }
        if (lastErr) throw lastErr;
        const line = stdout.trim().split("\n").filter(Boolean).pop() || "{}";
        try { return JSON.parse(line); } catch { return { raw: line }; }
      } finally {
        await run(["sandbox", "delete", mcName], 30_000).catch(() => {});
        rmSync(dir, { recursive: true, force: true });
      }
    },
    // For tests: resolves once queued feeds and reconciles are done.
    settled: () => serial(() => {}),
  };
  return api;
}

// Routes each workspace to the provider that owns it: OpenShell for sandboxes it lists, the primary
// (local or kubernetes) for the rest. A grant with provider "openshell" creates a sandbox; without
// an OpenShell provider such a grant fails create. Names are unique across both.
// Sandboxes come from a cached list refreshed every refreshMs and after each change made here, so
// listing and routing never wait on the CLI.
export function withOpenShell(primary, openshell, { log = console.log, refreshMs = 10_000 } = {}) {
  const unconfigured = grant => grantError(`grant ${grant.name} needs the ${grant.provider} provider, which is not configured (set OPENSHELL_GATEWAY_ENDPOINT)`, 501, "provider_unconfigured");
  const mismatch = () => grantError("that grant uses another provider; remove the project and add it again with it", 409, "grant_provider_mismatch");
  if (!openshell) {
    const overrides = { async create(args) { if (args.grant?.provider) throw unconfigured(args.grant); return primary.create(args); } };
    if (primary.setGrant) overrides.setGrant = async (name, grant) => { if (grant?.provider) throw mismatch(); return primary.setGrant(name, grant); };
    return Object.assign(Object.create(primary), overrides);
  }

  let sandboxes = new Map(); // name → workspace, from OpenShell's last good list
  let seq = 0, changedAt = 0, running = false, down = null;
  // A list that started before a change made here is stale when it lands, so it is dropped.
  async function refresh() {
    const started = ++seq;
    running = true;
    try {
      const found = await openshell.list();
      if (started > changedAt) sandboxes = new Map(found.map(w => [w.name, w]));
      if (down) log("workspaced: OpenShell gateway is reachable again");
      down = null;
    } catch (e) {
      // A gateway outage keeps the last list and never touches the primary's workers.
      if (!down) log(`workspaced: could not list OpenShell sandboxes: ${e.message}`);
      down = e.message;
    } finally { if (started === seq) running = false; }
  }
  const changed = () => { changedAt = ++seq; refresh(); };
  refresh();
  if (refreshMs) setInterval(() => { if (!running) refresh(); }, refreshMs).unref?.();

  const ownerOf = name => (sandboxes.has(name) ? openshell : primary);
  const routed = method => async (name, ...args) => {
    const owner = ownerOf(name);
    try { return await owner[method](name, ...args); } finally { if (owner === openshell) changed(); }
  };

  const overrides = {
    refreshSandboxes: refresh,
    async list() {
      const mine = await primary.list();
      return [...mine, ...[...sandboxes.values()].filter(w => !mine.some(m => m.name === w.name))];
    },
    async create(args) {
      const target = args.grant?.provider === "openshell" ? openshell : primary;
      const taken = target === openshell ? (await primary.list()).some(w => w.name === args.name) : sandboxes.has(args.name);
      if (taken) throw grantError("workspace name taken", 409, "workspace_name_taken");
      const made = await target.create(args);
      if (target === openshell) {
        if (made && !sandboxes.has(args.name)) sandboxes = new Map(sandboxes).set(args.name, made);
        changed();
      }
    },
    scale: routed("scale"),
    restart: routed("restart"),
    reset: routed("reset"),
    setPinned: routed("setPinned"),
    async remove(name, opts) {
      const owner = ownerOf(name);
      await owner.remove(name, opts);
      if (owner === openshell) {
        sandboxes = new Map(sandboxes);
        sandboxes.delete(name);
        changed();
      }
    },
    upstream: name => ownerOf(name).upstream(name),
    async consolidate(name, opts) { return openshell.consolidate(name, opts); },
    async setGitHubAuth(auth) { await primary.setGitHubAuth(auth); await openshell.setGitHubAuth(auth); },
    async setModelAuth(content) {
      await primary.setModelAuth(content);
      try { await openshell.setModelAuth(content); } catch (e) { log(`workspaced: OpenShell model feed failed: ${e.message}`); }
    },
  };
  overrides.upgrade = async name => {
    if (ownerOf(name) === openshell) {
      try { return await openshell.upgrade?.(name); } finally { changed(); }
    }
    return primary.upgrade?.(name);
  };
  // Score resources are sidecars, which only Deployment workers have.
  if (primary.setScore) overrides.setScore = async (name, ...args) => { if (ownerOf(name) === primary) return primary.setScore(name, ...args); };
  if (primary.setGrant) {
    overrides.setGrant = async (name, grant) => {
      if (ownerOf(name) === openshell) throw grantError("an OpenShell worker keeps the grant it was created with; remove the project and add it again", 409, "grant_provider_mismatch");
      if (grant?.provider) throw mismatch();
      return primary.setGrant(name, grant);
    };
  }
  return Object.assign(Object.create(primary), overrides);
}
