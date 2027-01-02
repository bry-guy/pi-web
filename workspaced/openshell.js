import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { createSecureContext } from "node:tls";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import YAML from "yaml";
import { createCooldownTracker, resolveConsolidateCandidates } from "./consolidate-tiers.js";
import { DEFAULT_GRANT, GEMINI_MODEL_PROVIDER, GOOGLE_AI_ULTRA_MODEL_PROVIDER, grantError, MODEL_PROVIDER, OPENAI_CODEX_MODEL_PROVIDER, OPENROUTER_MODEL_PROVIDER } from "./grants.js";
import { DATA, DEFAULT_NAMING, isRoleRunName, pvcManifest, WORKSPACE_PORT, workerEnv, workspaceNaming } from "./manifests.js";

// Workers as NVIDIA OpenShell sandboxes (CLI 0.1.10), driven through the `openshell` CLI. A sandbox
// named ws-<name> runs the worker image with the PVC ws-<name> at /data, exposes the worker port
// through the gateway, and gets a policy built from its grant. The gateway's sandbox list (labels and
// annotations) is the record; workspaced keeps no database. See docs/workspaced.md#openshell.

// The worker image's node. A rule's binaries also match their child processes, so node covers
// everything the worker runs (pi, git, the bash tool).
const NODE = "/usr/local/bin/node";
const AGY = "/usr/local/bin/agy";
const AGY_MODEL_PROVIDER = "agy-google";

// Gateway model providers workspaced feeds from model auth. Each provider is tracked independently so
// an expired Anthropic login never blocks Google AI Ultra (and vice versa). An external one is not fed: the deployer
// stores its key on the gateway (profiles workspaced/pi-web-{openrouter,gemini}.yaml), and workspaced only looks whether it is there.
export const FED_MODEL_PROVIDERS = [
  {
    authKey: "anthropic",
    label: "Anthropic",
    provider: MODEL_PROVIDER,
    envVar: "OPENSHELL_ANTHROPIC_PLACEHOLDER",
    profileFile: fileURLToPath(new URL("./pi-web-anthropic.yaml", import.meta.url)),
    policyKey: "anthropic",
    host: "api.anthropic.com",
    port: 443,
  },
  {
    authKey: "google-ai-ultra",
    label: "Google AI Ultra",
    provider: GOOGLE_AI_ULTRA_MODEL_PROVIDER,
    envVar: "OPENSHELL_GOOGLE_AI_ULTRA_PLACEHOLDER",
    profileFile: fileURLToPath(new URL("./pi-web-google-ai-ultra.yaml", import.meta.url)),
    policyKey: "google-ai-ultra",
    host: "generativelanguage.googleapis.com",
    port: 443,
  },
  {
    authKey: "openai-codex",
    label: "ChatGPT",
    provider: OPENAI_CODEX_MODEL_PROVIDER,
    envVar: "OPENSHELL_OPENAI_CODEX_PLACEHOLDER",
    profileFile: fileURLToPath(new URL("./pi-web-openai-codex.yaml", import.meta.url)),
    policyKey: "openai-codex",
    host: "chatgpt.com",
    port: 443,
  },
  {
    authKey: "openrouter",
    label: "OpenRouter",
    provider: OPENROUTER_MODEL_PROVIDER,
    envVar: "OPENSHELL_OPENROUTER_PLACEHOLDER",
    external: true,
    policyKey: "openrouter",
    host: "openrouter.ai",
    port: 443,
  },
  {
    // The metered Gemini API, for one model only. Google AI Ultra is a separate login on the same host.
    authKey: "google",
    label: "Gemini API",
    provider: GEMINI_MODEL_PROVIDER,
    envVar: "OPENSHELL_GEMINI_PLACEHOLDER",
    external: true,
    policyKey: "gemini",
    host: "generativelanguage.googleapis.com",
    port: 443,
    postOnly: "/v1beta/models/gemini-3.5-flash-lite:streamGenerateContent",
  },
];
const FED_BY_KEY = Object.fromEntries(FED_MODEL_PROVIDERS.map(p => [p.authKey, p]));
const modelEndpoint = ({ host, port, postOnly }) => ({
  host, port, ...(postOnly ? { path: postOnly, rules: [{ allow: { method: "POST", path: postOnly } }] } : { access: "read-write" }),
});

export function resolveModelProviders({ model = false, modelProviders = null } = {}) {
  if (Array.isArray(modelProviders)) {
    return [...new Set(modelProviders.filter(k => k in FED_BY_KEY))].sort();
  }
  return model === true ? ["anthropic"] : [];
}

// The account a sandbox names when it calls ChatGPT (server/sandbox-models.js).
const codexEnv = (providers, account) => (account && providers.includes("openai-codex") ? [{ name: "PI_CODEX_ACCOUNT_ID", value: account }] : []);

/** Short hash of a sandbox's creation inputs; stable while image, grant, and attached model providers are unchanged. */
export function sandboxSpec(image, grant, modelProviders = [], codexAccount = null, { primeDm = false } = {}) {
  const normalized = Array.isArray(modelProviders) ? [...new Set(modelProviders.filter(k => k in FED_BY_KEY))].sort() : [];
  return createHash("sha256").update(JSON.stringify({
    image,
    grant: grant || null,
    ...(normalized.length ? { modelProviders: normalized } : {}),
    ...(normalized.includes("openai-codex") ? { codexAccount } : {}),
    ...(primeDm ? { primeDm: true } : {}),
  })).digest("hex").slice(0, 16);
}
// Model login (docs/workspaced.md#model-login): gateway providers hold OAuth access tokens; sandboxes
// see only placeholders, which the worker's shim sends as the bearer.
const PLACEHOLDER_VAR = "OPENSHELL_ANTHROPIC_PLACEHOLDER";
// In the worker's agent dir (workerEnv's PI_CODING_AGENT_DIR). The shim prefers it over its env.
export const PLACEHOLDER_FILE = DEFAULT_NAMING.placeholderFile;
export const PLACEHOLDERS_FILE = DEFAULT_NAMING.placeholdersFile;
// Placeholders are versioned and a running process keeps the one it started with; a new process (this exec)
// sees the current one, so writing them atomically moves the running worker to the latest versions.
const writePlaceholderScript = (legacyFile, jsonFile = DEFAULT_NAMING.placeholdersFile) => {
  const dir = path.posix.dirname(legacyFile);
  const vars = FED_MODEL_PROVIDERS.map(p => p.envVar);
  const entry = p => `if [ -n "$${p.envVar}" ]; then printf '%s"${p.authKey}":"%s"' "$sep" "$${p.envVar}"; sep=','; fi`;
  return [
    `${vars.map(v => `[ -n "$${v}" ]`).join(" || ")} || exit 0`,
    `mkdir -p ${dir}`,
    `if [ -n "$OPENSHELL_ANTHROPIC_PLACEHOLDER" ]; then printenv OPENSHELL_ANTHROPIC_PLACEHOLDER > ${legacyFile}.tmp && mv ${legacyFile}.tmp ${legacyFile}; fi`,
    `{ printf '{'; sep=''; ${FED_MODEL_PROVIDERS.map(entry).join("; ")}; printf '}\\n'; } > ${jsonFile}.tmp && mv ${jsonFile}.tmp ${jsonFile}`,
  ].join("; ");
};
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

export function consolidatePolicy(providerAuthKeyOrKeys = "anthropic", { agyMiddlewares = null, agentDir = DEFAULT_NAMING.agentDir } = {}) {
  const rawKeys = Array.isArray(providerAuthKeyOrKeys) ? providerAuthKeyOrKeys : [providerAuthKeyOrKeys];
  const fedKeys = [...new Set(rawKeys.filter(k => k in FED_BY_KEY))];
  const includeAgy = rawKeys.includes("antigravity");
  const resolvedKeys = fedKeys.length || includeAgy ? fedKeys : ["anthropic"];
  const networkPolicies = Object.fromEntries(resolvedKeys.map(key => {
    const entry = FED_BY_KEY[key];
    return [entry.policyKey, {
      name: entry.policyKey,
      endpoints: [{ protocol: "rest", enforcement: "enforce", ...modelEndpoint(entry) }],
      binaries: [{ path: NODE }],
    }];
  }));
  if (includeAgy) {
    networkPolicies["agy-google"] = {
      name: "agy-google",
      endpoints: [
        { protocol: "rest", enforcement: "enforce", host: "oauth2.googleapis.com", port: 443, access: "read-write" },
        { protocol: "rest", enforcement: "enforce", host: "cloudcode-pa.googleapis.com", port: 443, access: "read-write" },
        { protocol: "rest", enforcement: "enforce", host: "daily-cloudcode-pa.googleapis.com", port: 443, access: "read-write" },
        { protocol: "rest", enforcement: "enforce", host: "www.googleapis.com", port: 443, access: "read-only" },
      ],
      binaries: [{ path: AGY }, { path: NODE }],
    };
  }
  const policy = {
    version: 1,
    filesystem_policy: {
      include_workdir: true,
      read_only: [
        "/bin", "/usr", "/lib", "/proc", "/dev/urandom", "/etc", "/var/log", "/app",
        ...(includeAgy ? [`${agentDir}/git`] : []),
      ],
      read_write: [
        "/tmp", "/dev/null", `${DATA}/memory`,
        ...(includeAgy ? [`${DATA}/home/.gemini`] : []),
      ],
    },
    landlock: { compatibility: "best_effort" },
    network_policies: networkPolicies,
  };
  if (includeAgy && Array.isArray(agyMiddlewares) && agyMiddlewares.length) {
    policy.network_middlewares = Object.fromEntries(agyMiddlewares.map((m, i) => [`middleware-${i + 1}`, {
      middleware: m.middleware, order: i, endpoints: { include: m.hosts }, ...(m.config ? { config: m.config } : {}),
    }]));
  }
  return policy;
}

export function consolidateCreateArgs({
  name,
  config,
  policyFile,
  modelName = null,
  providerAuthKey = "anthropic",
  providerAuthKeys = null,
  candidates = null,
  codexAccount = null,
}) {
  const naming = config?.naming || DEFAULT_NAMING;
  const rawKeys = Array.isArray(providerAuthKeys) && providerAuthKeys.length ? providerAuthKeys : [providerAuthKey];
  const fedKeys = [...new Set(rawKeys.filter(k => k in FED_BY_KEY))];
  const includeAgy = rawKeys.includes("antigravity");
  const keys = fedKeys.length || includeAgy ? fedKeys : ["anthropic"];
  const primaryAuthKey = includeAgy && rawKeys[0] === "antigravity" ? "antigravity" : (FED_BY_KEY[keys[0]]?.authKey || "anthropic");
  const agentSubPath = path.posix.relative(DATA, naming.agentDir);
  const env = [
    { name: "PI_CANONICAL_MEMORY_DIR", value: `${DATA}/memory` },
    { name: "PI_CANONICAL_MEMORY_PROVIDER", value: primaryAuthKey },
    ...(modelName ? [{ name: "PI_CANONICAL_MEMORY_MODEL", value: modelName }] : []),
    ...(Array.isArray(candidates) && candidates.length > 1
      ? [{ name: "PI_CANONICAL_MEMORY_CANDIDATES", value: JSON.stringify(candidates) }]
      : []),
    ...codexEnv(keys, codexAccount),
    ...(includeAgy ? [
      { name: "PI_CONSOLIDATE_BRIDGE_DIR", value: `${naming.agentDir}/git` },
      { name: "PI_CODING_AGENT_DIR", value: "/tmp/consolidate-agent" },
      { name: "XDG_CACHE_HOME", value: "/tmp/xdg-cache" },
      { name: "XDG_CONFIG_HOME", value: "/tmp/xdg-config" },
    ] : []),
  ];
  const providers = [...keys.map(k => FED_BY_KEY[k].provider), ...(includeAgy ? [AGY_MODEL_PROVIDER] : [])];
  const volumeMounts = [
    { name: "data", mount_path: `${DATA}/memory`, sub_path: "memory", read_only: false },
    ...(includeAgy ? [
      { name: "data", mount_path: `${DATA}/home/.gemini`, sub_path: "home/.gemini", read_only: false },
      { name: "data", mount_path: `${naming.agentDir}/git`, sub_path: `${agentSubPath}/git`, read_only: true },
    ] : []),
  ];
  const driver = { kubernetes: {
    volumes: [{ name: "data", persistent_volume_claim: { claim_name: `ws-${name}`, read_only: false } }],
    containers: { agent: { volume_mounts: volumeMounts } },
  } };
  return [
    "sandbox", "create", "--name", consolidateSandboxName(name), "--from", config.image, "--policy", policyFile,
    "--detach", "--no-tty", "--restart-policy", "never", "--no-auto-providers",
    ...providers.flatMap(p => ["--provider", p]),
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
    get image() { return env.WORKSPACE_IMAGE || "ghcr.io/bry-guy/pi-web:latest"; }, // moves while running (image-ref.js)
    storage: env.WORKSPACE_STORAGE || "20Gi",
    storageClassName: env.WORKSPACE_STORAGE_CLASS || null,
    naming: workspaceNaming(env),
  };
}

// Base (as the spike's worker-policy.yaml: the app read-only, /data the only writable data) plus the
// grant's egress rules, fed model APIs when attached, and npm for grant packages.
// No rule, no network: OpenShell denies by default.
export function sandboxPolicy(grant, { model = false, modelProviders = null, primeDmEndpoint = null } = {}) {
  const activeModels = resolveModelProviders({ model, modelProviders });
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
    ...Object.fromEntries(activeModels.map(key => {
      const entry = FED_BY_KEY[key];
      return [entry.policyKey, named(entry.policyKey, modelEndpoint(entry))];
    })),
    // Scoped package names are %2F-encoded in registry paths; git:/https: packages also run npm install.
    ...(grant?.packages?.length ? { npm: named("npm", { host: "registry.npmjs.org", port: 443, access: "read-write", allow_encoded_slash: true }) } : {}),
    // Prime-only Switchboard DM gateway on workspaced's DM port (never granted to role workers).
    ...(primeDmEndpoint?.host && primeDmEndpoint?.port ? { "prime-dm": named("prime-dm", { host: primeDmEndpoint.host, port: primeDmEndpoint.port, access: "read-write" }) } : {}),
  };
  if (Object.keys(network).length) policy.network_policies = network;
  // Supervisor middleware registered on the gateway, run in the grant's order.
  if (grant?.middlewares?.length) policy.network_middlewares = Object.fromEntries(grant.middlewares.map((m, i) => [`middleware-${i + 1}`, {
    middleware: m.middleware, order: i, endpoints: { include: m.hosts }, ...(m.config ? { config: m.config } : {}),
  }]));
  return policy;
}

// The argv after `openshell` that creates a worker's sandbox (flags as in the spike's run.sh t3).
// model / modelProviders: attach fed gateway model providers and tell the worker where its placeholder files are.
export function createArgs({ name, repository, grant, config, policyFile, model = false, modelProviders = null, codexAccount = null, primeDm = null, sandboxUid = null }) {
  const naming = config?.naming || DEFAULT_NAMING;
  const activeModels = resolveModelProviders({ model, modelProviders });
  const env = [
    ...workerEnv({ name, repository, naming }), { name: "HOST", value: "127.0.0.1" },
    // Mark OpenShell workers so sandbox-specific paths can detect them.
    { name: "PI_WEB_SANDBOX", value: "1" },
    ...(activeModels.includes("anthropic") ? [{ name: "PI_ANTHROPIC_PLACEHOLDER_FILE", value: naming.placeholderFile }] : []),
    ...(activeModels.length ? [{ name: "PI_MODEL_PLACEHOLDERS_FILE", value: naming.placeholdersFile }] : []),
    ...codexEnv(activeModels, codexAccount),
    ...(grant?.packages?.length ? [{ name: "PI_WEB_PACKAGES", value: JSON.stringify(grant.packages) }] : []),
    ...(grant?.memory ? [
      { name: "PI_CANONICAL_MEMORY_DIR", value: `${DATA}/memory` },
      { name: "PI_CANONICAL_MEMORY_AUTO_CONSOLIDATE", value: "0" },
    ] : []),
    ...(primeDm?.url && primeDm?.token ? [
      { name: "PI_PRIME_DM_URL", value: primeDm.url },
      { name: "PI_PRIME_DM_TOKEN", value: primeDm.token },
    ] : []),
    ...Object.entries(grant?.environment || {}).map(([n, value]) => ({ name: n, value })),
  ];
  const providers = [...activeModels.map(key => FED_BY_KEY[key].provider), ...(grant?.providers || [])];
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
    "--annotation", `${naming.openshellSpecAnnotation}=${sandboxSpec(config.image, grant, activeModels, codexAccount, { primeDm: Boolean(primeDm?.url && primeDm?.token) })}`,
    ...(sandboxUid ? ["--annotation", `${naming.openshellSandboxUidAnnotation}=${sandboxUid}`] : []),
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
  const readySince = Date.parse(s.conditions?.find(c => c.type === "Ready" && c.status === "True")?.last_transition_time);
  const grantName = s.annotations?.[naming.openshellGrantAnnotation] || DEFAULT_GRANT;
  const want = current?.specOf?.(grantName) ?? null;
  const outdated = Boolean(current && s.phase && s.phase !== "Provisioning" && (
    (current.image && s.annotations?.[naming.openshellImageAnnotation] !== current.image) ||
    (want !== null && s.annotations?.[naming.openshellSpecAnnotation] !== want)));
  // The first condition with a message is usually "Sandbox is not suspended"; the failing one is False.
  const failure = (s.conditions || []).find(c => c.status === "False" && c.type !== "Suspended" && c.message)?.message;
  const uid = s.uid || s.id || s.metadata?.uid || s.annotations?.[naming.openshellSandboxUidAnnotation] || null;
  return {
    name: s.labels?.[naming.openshellNameLabel] || null,
    ...(uid ? { uid } : {}),
    provider: "openshell",
    repository: s.annotations?.[naming.openshellRepoAnnotation] || null,
    grant: grantName,
    image: s.annotations?.[naming.openshellImageAnnotation] || null,
    phase: s.phase,
    ready: s.phase === "Ready",
    ...(Number.isFinite(readySince) ? { readySince } : {}),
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
export function openshellProvider({ kube, config, grants = null, primeDm = null, exec = promisify(execFile), waitMs = 90_000, pollMs = 2_000, log = console.log, tlsCheckMs = 30_000, reconcileMs = 300_000, feedRetryMs = [5_000, 15_000, 45_000], feedWaitMs = 20_000, settleWaitMs = 20_000, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const naming = config?.naming || DEFAULT_NAMING;
  const primeDmFor = (name, grant) => {
    if (!primeDm?.enabled || grant?.role || !primeDm.isPrime?.(name)) return null;
    const token = primeDm.tokenForPrime?.(name);
    if (!token || !primeDm.url || !primeDm.host || !primeDm.port) return null;
    return { url: primeDm.url, host: primeDm.host, port: primeDm.port, token };
  };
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

  // secret: { key, value } (or string defaulting to PLACEHOLDER_VAR) for the one call that stores it; CLI reads from env.
  async function run(args, timeout = 120_000, secret = null) {
    const secretKey = typeof secret === "object" && secret ? secret.key : PLACEHOLDER_VAR;
    const secretVal = typeof secret === "object" && secret ? secret.value : secret;
    try {
      return (await exec(config.bin, args, { env: secretVal ? { ...env, [secretKey]: secretVal } : env, timeout, maxBuffer: 16 * 1024 * 1024 })).stdout;
    } catch (e) {
      let detail = String(e.stderr || (e.killed ? "timed out" : `exit ${e.code ?? "unknown"}`)).replace(/\x1b\[[0-9;]*m/g, "").trim().split("\n").filter(Boolean).pop();
      if (secretVal) detail = String(detail).replaceAll(secretVal, "[redacted]");
      throw httpError(`openshell ${args.slice(0, 2).join(" ")} failed: ${detail}`, 502, "openshell_error");
    }
  }
  const succeeds = args => run(args, 30_000).then(() => true, () => false);

  // Per-provider model feed state. modelAuth is the last auth.json shared with this process.
  // Each provider tracks fed/providerExists/skipped/feedError independently so one expired login never blocks another.
  let modelAuth = null, feedError = null, failures = 0, retry = null, noLoginLogged = false;
  const consolidateCooldowns = createCooldownTracker();
  const providerState = Object.fromEntries(FED_MODEL_PROVIDERS.map(p => [p.authKey, {
    fed: null,
    providerExists: false,
    skipped: null,
    feedError: null,
  }]));
  let queue = Promise.resolve();
  const serial = fn => (queue = queue.then(fn, fn));
  // True if promise settles within ms; never rejects.
  const within = (promise, ms) => new Promise(resolve => {
    const timer = setTimeout(resolve, ms, false);
    const done = () => { clearTimeout(timer); resolve(true); };
    promise.then(done, done);
  });
  function parseModelAuth() {
    try {
      const parsed = JSON.parse(modelAuth || "{}");
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch { return {}; }
  }
  const codexAccount = () => parseModelAuth()["openai-codex"]?.accountId || null;
  function accessTokenFor(entry, parsed) {
    const a = parsed?.[entry.authKey];
    if (a?.type !== "oauth" || typeof a.access !== "string" || !a.access) {
      return { token: null, present: false, expired: false, why: `no ${entry.label} OAuth login` };
    }
    if (!(a.expires > Date.now())) {
      return { token: null, present: true, expired: true, why: `the ${entry.label} login has expired` };
    }
    return { token: a.access, present: true, expired: false, why: null };
  }
  const activeModelProviders = () => FED_MODEL_PROVIDERS
    .filter(p => providerState[p.authKey].fed !== null || providerState[p.authKey].providerExists)
    .map(p => p.authKey);

  // Stores one provider's access token on the gateway; true when it did.
  async function feedOne(entry, token) {
    const st = providerState[entry.authKey];
    if (!token || token === st.fed) return false;
    st.providerExists ||= await succeeds(["provider", "get", entry.provider]);
    if (st.providerExists) {
      // Look again next time if this fails: the provider may have been deleted on the gateway.
      try {
        await run(["provider", "update", entry.provider, "--credential", entry.envVar, "--wait", "--timeout", "60"], 120_000, { key: entry.envVar, value: token });
      } catch (e) {
        // The CLI ends with this ("provider readiness wait did not complete for every selected sandbox; …") only after
        // the gateway stored the update, when an attached sandbox did not confirm it in time (a stopped one never does);
        // placeholders are rewritten by reconcile and settle, not by this wait.
        if (!e.message.includes("inspect the reported outcomes")) { st.providerExists = false; throw e; }
        log("workspaced: OpenShell stored the model login; some attached sandboxes did not confirm it (stopped ones never do; they get it on wake)");
      }
    } else {
      // shortcut: an existing profile is never re-imported; delete it on the gateway if the profile YAML changes.
      if (!await succeeds(["profile", "describe", entry.provider])) await run(["profile", "import", "-f", entry.profileFile]);
      await run(["provider", "create", "--name", entry.provider, "--type", entry.provider, "--credential", entry.envVar], 120_000, { key: entry.envVar, value: token });
      st.providerExists = true;
    }
    st.fed = token;
    st.feedError = null;
    log(entry.authKey === "anthropic"
      ? "workspaced: OpenShell gateway has the current model login"
      : `workspaced: OpenShell gateway has the current ${entry.label} model login`);
    return true;
  }

  // Stores all valid access tokens on the gateway independently; true when any changed.
  async function feed() {
    const parsed = parseModelAuth();
    const checks = FED_MODEL_PROVIDERS.filter(p => !p.external).map(entry => ({ entry, ...accessTokenFor(entry, parsed) }));
    const anyPresent = checks.some(c => c.present);
    if (!anyPresent) {
      if (!noLoginLogged) {
        log("workspaced: OpenShell model feed skipped: no Anthropic OAuth login");
        noLoginLogged = true;
      }
      for (const { entry } of checks) providerState[entry.authKey].skipped = null;
      return false;
    }
    noLoginLogged = false;
    let changed = false;
    let firstError = null;
    for (const { entry, token, expired, why } of checks) {
      const st = providerState[entry.authKey];
      if (!token) {
        if (expired && why !== st.skipped) log(`workspaced: OpenShell model feed skipped: ${why}`);
        st.skipped = expired ? why : null;
        continue;
      }
      st.skipped = null;
      try {
        if (await feedOne(entry, token)) changed = true;
      } catch (e) {
        st.feedError = e;
        if (!firstError) firstError = e;
      }
    }
    if (firstError) throw firstError;
    return changed;
  }
  const placeholderArgs = name => ["sandbox", "exec", "-n", sandboxName(name), "--no-login-shell", "--timeout", "60", "--", "sh", "-c", writePlaceholderScript(naming.placeholderFile, naming.placeholdersFile)];
  async function reconcile() {
    if (!FED_MODEL_PROVIDERS.some(p => providerState[p.authKey].fed !== null)) return;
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
  // Picks up an external provider the deployer added since: its sandboxes then count as outdated and are recreated.
  async function findExternal() {
    for (const p of FED_MODEL_PROVIDERS) {
      const st = providerState[p.authKey];
      if (!p.external || st.providerExists || !await succeeds(["provider", "get", p.provider])) continue;
      st.providerExists = true;
      log(`workspaced: OpenShell gateway has the ${p.label} key`);
    }
  }
  if (reconcileMs) {
    findExternal();
    setInterval(() => { findExternal(); tick(); }, reconcileMs).unref?.();
  }
  // Before a worker is created or woken: if the gateway may lack the current login, feed now, waiting at most feedWaitMs.
  async function feedFirst(name) {
    const anyFed = FED_MODEL_PROVIDERS.some(p => providerState[p.authKey].fed !== null);
    if (!feedError && (anyFed || !modelAuth)) return;
    if (!await within(feedAttempt(), feedWaitMs) || feedError) log(`workspaced: ws-${name} has no model login yet (the OpenShell model feed is failing); it gets one when a retry succeeds`);
  }
  async function probeGatewayProviders() {
    for (const p of FED_MODEL_PROVIDERS) {
      const st = providerState[p.authKey];
      // An external provider is asked for every time: naming one that was deleted since would fail the sandbox's create.
      if (p.external || (st.fed === null && !st.providerExists)) {
        st.providerExists = await succeeds(["provider", "get", p.provider]);
      }
    }
    return activeModelProviders();
  }
  // A sandbox just created or started accepts exec only after a few seconds; until then its worker uses its env.
  // Resolves once the placeholder is written or given up on. Skipped only when the gateway has no model provider: after a
  // restart this process has fed nothing yet, so it asks the gateway rather than trusting its own state.
  function settle(name) {
    return (async () => {
      let anyReady = FED_MODEL_PROVIDERS.some(p => providerState[p.authKey].fed !== null || providerState[p.authKey].providerExists);
      if (!anyReady) {
        for (const p of FED_MODEL_PROVIDERS) {
          if (await succeeds(["provider", "get", p.provider])) {
            providerState[p.authKey].providerExists = true;
            anyReady = true;
            break;
          }
        }
      }
      if (!anyReady) return;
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
    const currentModels = activeModelProviders();
    const current = { image: config.image, specOf: g => (all && all[g] ? sandboxSpec(config.image, all[g], currentModels, codexAccount(), { primeDm: Boolean(primeDmFor(g, all[g])) }) : null) };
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

  // The PVC OpenShell attaches: the labels mark it attachable to this workspace.
  // When exclusive=true (disposable role runs), never adopt an existing PVC (fail on 409).
  async function ensurePvc(name, repository, { exclusive = false } = {}) {
    if (!exclusive) {
      const got = await kube.request("GET", `${pvcs}/ws-${name}`);
      if (got.status === 200) return { uid: got.body?.metadata?.uid || null };
      if (got.status !== 404) throw httpError(`kubernetes ${got.status}`, 502, "kubernetes_error");
    }
    const pvc = pvcManifest({ name, repository, storage: config.storage, storageClassName: config.storageClassName, naming });
    Object.assign(pvc.metadata.labels, { "openshell.ai/sandbox-attachable": "true", "openshell.ai/sandbox-attachable-workspace": config.workspace });
    const res = await kube.request("POST", pvcs, pvc);
    if (res.status === 409) {
      if (exclusive) throw httpError(res.body?.message || `PVC ws-${name} already exists`, 409, "pvc_already_exists");
      return { uid: res.body?.metadata?.uid || null };
    }
    if (res.status >= 300) throw httpError(res.body?.message || `kubernetes ${res.status}`, 502, "kubernetes_error");
    return { uid: res.body?.metadata?.uid || null };
  }
  async function deletePvc(name, { expectedUid = null } = {}) {
    const deleteOptions = expectedUid ? { apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid: expectedUid } } : undefined;
    const res = await kube.request("DELETE", `${pvcs}/ws-${name}`, deleteOptions);
    if (res.status === 409 || res.status === 412) throw httpError(res.body?.message || "PVC uid mismatch", 409, "uid_mismatch");
    if (res.status >= 300 && res.status !== 404) throw httpError(`kubernetes ${res.status}`, 502, "kubernetes_error");
    await waitFor(async () => {
      const got = await kube.request("GET", `${pvcs}/ws-${name}`);
      if (got.status === 404) return true;
      return Boolean(expectedUid && got.status === 200 && got.body?.metadata?.uid && got.body.metadata.uid !== expectedUid);
    }, `PVC ws-${name} to go`);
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
    // Disposable role runs (r-<12hex>) keep their immutable pinned grant and UIDs, so never recreate them.
    async upgrade(name) {
      if (isRoleRunName(name)) return;
      const w = await mustFind(name);
      if (!w.outdated || w.state === "sleeping" || w.pinned) return;
      await recreate(w);
    },
    async create({ name, repository, grant, exclusive = false, sandboxUid = null }) {
      const existing = (await list()).find(w => w.name === name);
      if (existing) {
        if (exclusive || (existing.repository ?? null) !== (repository ?? null)) throw httpError("workspace name taken", 409, "workspace_name_taken");
        return existing;
      }
      const effectiveSandboxUid = sandboxUid || randomUUID();
      const pvc = await ensurePvc(name, repository, { exclusive });
      // First sandbox since this process started: store any valid model logins first, or attach ones already on the gateway.
      await feedFirst(name);
      const modelProviders = await probeGatewayProviders();
      if (!modelProviders.length) log(`workspaced: ws-${name} starts without a model login (pi-web has not shared one with this workspaced yet)`);
      const dir = mkdtempSync(path.join(tmpdir(), "openshell-policy-"));
      try {
        const policyFile = path.join(dir, "policy.yaml");
        const dm = primeDmFor(name, grant);
        writeFileSync(policyFile, YAML.stringify(sandboxPolicy(grant, { modelProviders, primeDmEndpoint: dm })));
        // --detach returns once OpenShell has the sandbox (~7 s), not when the worker answers; wake waits for it.
        await run(createArgs({ name, repository, grant, config, policyFile, modelProviders, codexAccount: codexAccount(), primeDm: dm, sandboxUid: effectiveSandboxUid }), 600_000);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      // Before create returns (and so before the worker is listed and reported ready).
      if (modelProviders.length) await within(settle(name), settleWaitMs);
      // What the gateway will list, until it does.
      const workspace = toWorkspace({
        phase: "Provisioning",
        labels: { [naming.openshellNameLabel]: name },
        annotations: {
          [naming.openshellGrantAnnotation]: grant?.name || DEFAULT_GRANT,
          [naming.openshellImageAnnotation]: config.image,
          [naming.openshellSandboxUidAnnotation]: effectiveSandboxUid,
          ...(repository ? { [naming.openshellRepoAnnotation]: repository } : {}),
        },
      }, null, naming);
      return { ...workspace, pvcUid: pvc?.uid || null, volumeUid: pvc?.uid || null, sandboxUid: effectiveSandboxUid };
    },
    async scale(name, replicas) {
      const w = await mustFind(name);
      if (replicas === 0 && w.state !== "sleeping") await run(["sandbox", "stop", sandboxName(name)]);
      if (replicas > 0 && w.state === "sleeping" && w.outdated && !isRoleRunName(name)) {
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
    async remove(name, { purge = false, expectedPvcUid = null, expectedSandboxUid = null } = {}) {
      if (expectedSandboxUid) {
        const current = (await list().catch(() => [])).find(x => x.name === name);
        if (current && current.uid !== expectedSandboxUid) {
          throw httpError("sandbox uid mismatch", 409, "uid_mismatch");
        }
      }
      try {
        await run(["sandbox", "delete", sandboxName(name)]);
      } catch (e) {
        const detail = `${e?.message || ""} ${e?.stderr || ""}`;
        if (!/\bnot found\b/i.test(detail)) throw e;
      }
      pinned.delete(name);
      if (purge) await deletePvc(name, { expectedUid: expectedPvcUid });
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
    // Never waits on the CLI: the feed runs in the background and failures are retried by the next tick.
    async setModelAuth(content) {
      modelAuth = content;
      // A running attempt may hold the old login: queue a new one for later wakes to join.
      attempt = null;
      feedAttempt();
    },
    // Out-of-band memory consolidation on ws-<name>'s PVC using a dedicated sandbox with the chosen model provider only.
    async consolidate(name, { model: modelName = null } = {}) {
      const pvc = await kube.request("GET", `${pvcs}/ws-${name}`);
      if (pvc.status === 404) throw httpError("no such workspace pvc", 404, "no_such_workspace");
      if (pvc.status !== 200) throw httpError(`kubernetes ${pvc.status}`, 502, "kubernetes_error");
      await feedFirst(name);
      const available = await probeGatewayProviders();
      const allGrants = (typeof grants === "function" ? grants() : grants) || null;
      const wsGrant = allGrants?.[name] || null;
      const agyGranted = Boolean(wsGrant?.providers?.includes(AGY_MODEL_PROVIDER));
      const agyMiddlewares = agyGranted
        ? (wsGrant.middlewares || []).filter(m => m?.middleware === "oauth" || m?.config?.login === "agy")
        : null;
      if (agyGranted && !available.includes("antigravity")) available.push("antigravity");
      if (!available.length) throw httpError("model login is not available on the OpenShell gateway yet", 503, "model_login_required");
      const parsed = parseModelAuth();
      const isKnownExpired = key => (key in FED_BY_KEY ? accessTokenFor(FED_BY_KEY[key], parsed).expired : false);
      const isValidNow = key => available.includes(key) && !isKnownExpired(key);
      const candidates = resolveConsolidateCandidates({ modelName, availableProviders: available, isValidNow, cooldowns: consolidateCooldowns });
      if (!candidates.length) throw httpError("model login is not available on the OpenShell gateway yet", 503, "model_login_required");
      const primaryCandidate = candidates[0];
      const providerAuthKeys = [...new Set(candidates.map(c => c.provider))];
      const mcName = consolidateSandboxName(name);
      await run(["sandbox", "delete", mcName], 30_000).catch(() => {});
      const dir = mkdtempSync(path.join(tmpdir(), "openshell-consolidate-"));
      try {
        const policyFile = path.join(dir, "policy.yaml");
        writeFileSync(policyFile, YAML.stringify(consolidatePolicy(providerAuthKeys, { agyMiddlewares, agentDir: naming.agentDir })));
        await run(consolidateCreateArgs({
          name,
          config,
          policyFile,
          modelName: primaryCandidate.model,
          providerAuthKey: primaryCandidate.provider,
          providerAuthKeys,
          candidates,
          codexAccount: codexAccount(),
        }), 300_000);
        const execArgs = ["sandbox", "exec", "-n", mcName, "--no-login-shell", "--timeout", "300", "--", "node", "/app/workspaced/consolidate-memory.mjs"];
        let stdout = "";
        let lastErr = null;
        for (let i = 0; i < 15; i++) {
          try { stdout = await run(execArgs, 330_000); lastErr = null; break; } catch (e) {
            lastErr = e;
            if (!/not running|not ready|connect|starting|unavailable|timeout/i.test(e.message) || i === 14) break;
            await new Promise(r => setTimeout(r, pollMs));
          }
        }
        if (lastErr) {
          for (const candidate of candidates) {
            consolidateCooldowns.recordFailure(candidate.provider, candidate.model, lastErr.message);
          }
          throw lastErr;
        }
        const line = stdout.trim().split("\n").filter(Boolean).pop() || "{}";
        let result;
        try { result = JSON.parse(line); } catch { result = { raw: line }; }
        if (Array.isArray(result.failedAttempts)) {
          for (const attempt of result.failedAttempts) {
            consolidateCooldowns.recordFailure(attempt.provider, attempt.model, attempt.message || "", attempt.status || 0);
          }
        }
        if (result.error) throw httpError(result.error, 502, "consolidate_failed");
        if (result.provider && result.model) {
          consolidateCooldowns.recordSuccess(result.provider, result.model);
        }
        return result;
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
      return made;
    },
    scale: routed("scale"),
    restart: routed("restart"),
    reset: routed("reset"),
    setPinned: routed("setPinned"),
    async remove(name, opts) {
      const owner = opts?.provider === "openshell"
        ? openshell
        : opts?.provider === "kubernetes"
          ? primary
          : ownerOf(name);
      await owner.remove(name, opts);
      if (owner === openshell) {
        sandboxes = new Map(sandboxes);
        sandboxes.delete(name);
        changed();
      }
    },
    upstream: name => ownerOf(name).upstream(name),
    async consolidate(name, opts) { return openshell.consolidate(name, opts); },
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
  if (primary.setGrant) {
    overrides.setGrant = async (name, grant) => {
      if (ownerOf(name) === openshell) throw grantError("an OpenShell worker keeps the grant it was created with; remove the project and add it again", 409, "grant_provider_mismatch");
      if (grant?.provider) throw mismatch();
      return primary.setGrant(name, grant);
    };
  }
  return Object.assign(Object.create(primary), overrides);
}
