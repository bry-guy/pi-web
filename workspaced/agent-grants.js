import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { DEFAULT_GRANT, parseGrants } from "./grants.js";

const PERM_NAME = /^[a-z0-9][a-z0-9._:-]*$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const ROLE_ID = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;
const PROJECT_NAME = /^[a-z0-9][a-z0-9._-]*$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HTTP_METHOD = /^(GET|HEAD|OPTIONS|POST|PUT|PATCH|DELETE)$/;
const AUTHORITY_TARGET = /^[a-z0-9][a-z0-9-]{0,31}\/pi:(?:\*|[a-z0-9][a-z0-9._-]{0,127})$/;
const AUTHORITY_REPO = /^[a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99}$/;
const AUTHORITY_MAX_REPOS = 8;
const AUTHORITY_NOTE_MAX = 240;
const AUTHORITY_META_VAL_MAX = 512;
export const MAX_AUTHORITIES_PER_PRIME = 6;
export const AUTHORITY_ACTIONS = [
  "approve_decision",
  "approve_merge",
  "approve_publish",
  "assign_work",
];
const AUTHORITY_ACTION_SET = new Set(AUTHORITY_ACTIONS);
const AUTHORITY_REPO_SCOPED_ACTIONS = new Set(["approve_publish"]);
const ALLOWED_AUTHORITY_KEYS = new Set(["actions", "targets", "repos", "note"]);
const COLLISION_HEX_RE = /^-[0-9a-f]{8}$/;

function hasControlChar(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

export function formatAuthorityMetaValue({ grant, actions, repos, note }) {
  const parts = [
    grant,
    `actions=${actions.join(",")}`,
    repos?.length ? `repos=${repos.join(",")}` : "scope=general (non-deploy, non-CODEOWNERS)",
  ];
  if (note) parts.push(`note=${note}`);
  return parts.join(" | ");
}

function normalizeAuthority(rawAuthority, permName) {
  if (!rawAuthority || typeof rawAuthority !== "object" || Array.isArray(rawAuthority)) {
    throw new Error(`Permission "${permName}": authority must be a mapping`);
  }
  for (const key of Object.keys(rawAuthority)) {
    if (!ALLOWED_AUTHORITY_KEYS.has(key)) {
      throw new Error(`Permission "${permName}": unsupported authority key "${key}"`);
    }
  }
  const actions = [
    ...new Set(asArray(rawAuthority.actions).map((a) => String(a).trim().toLowerCase()).filter(Boolean)),
  ].sort();
  if (!actions.length) {
    throw new Error(`Permission "${permName}": authority requires at least one action`);
  }
  for (const action of actions) {
    if (!AUTHORITY_ACTION_SET.has(action)) {
      throw new Error(`Permission "${permName}": unsupported authority action "${action}"`);
    }
  }
  const targets = [
    ...new Set(asArray(rawAuthority.targets).map((t) => String(t).trim().toLowerCase()).filter(Boolean)),
  ].sort();
  if (!targets.length) {
    throw new Error(`Permission "${permName}": authority requires at least one target`);
  }
  for (const target of targets) {
    if (!AUTHORITY_TARGET.test(target)) {
      throw new Error(
        `Permission "${permName}": invalid authority target "${target}" (expected <host>/pi:* or <host>/pi:<slug>)`,
      );
    }
  }
  let repos;
  if (rawAuthority.repos !== undefined && rawAuthority.repos !== null) {
    repos = [
      ...new Set(asArray(rawAuthority.repos).map((r) => String(r).trim().toLowerCase()).filter(Boolean)),
    ].sort();
    if (!repos.length) {
      throw new Error(`Permission "${permName}": authority.repos must be non-empty when specified`);
    }
    if (repos.length > AUTHORITY_MAX_REPOS) {
      throw new Error(`Permission "${permName}": authority.repos exceeds max ${AUTHORITY_MAX_REPOS}`);
    }
    for (const repo of repos) {
      if (!AUTHORITY_REPO.test(repo)) {
        throw new Error(`Permission "${permName}": invalid authority repo "${repo}" (expected <owner>/<repo>)`);
      }
    }
  }
  for (const action of actions) {
    if (AUTHORITY_REPO_SCOPED_ACTIONS.has(action) && !repos?.length) {
      throw new Error(`Permission "${permName}": authority action "${action}" requires non-empty repos scope`);
    }
  }
  let note;
  if (rawAuthority.note !== undefined && rawAuthority.note !== null) {
    if (typeof rawAuthority.note !== "string") {
      throw new Error(`Permission "${permName}": authority.note must be a string`);
    }
    const trimmed = rawAuthority.note.trim();
    if (!trimmed || trimmed.length > AUTHORITY_NOTE_MAX || hasControlChar(trimmed)) {
      throw new Error(
        `Permission "${permName}": authority.note must be a single line of 1-${AUTHORITY_NOTE_MAX} printable characters`,
      );
    }
    note = trimmed;
  }
  const sampleMeta = formatAuthorityMetaValue({
    grant: `${permName}@000000000000`,
    actions,
    repos,
    note,
  });
  if (sampleMeta.length > AUTHORITY_META_VAL_MAX) {
    throw new Error(
      `Permission "${permName}": formatted authority metadata exceeds ${AUTHORITY_META_VAL_MAX} characters`,
    );
  }
  return {
    actions,
    targets,
    ...(repos ? { repos } : {}),
    ...(note ? { note } : {}),
  };
}

export const DEFAULT_CLUSTER_SERVICE_URLS = {
  "castaway-api": {
    CASTAWAY_API_URL: "http://castaway-web.castaway.svc.cluster.local:8080",
  },
  "labrat-restart-qbittorrent": {
    REDEXER_URL: "http://k8s-restart-media.lambdas.svc.cluster.local:8080",
  },
};

export function loadClusterServiceUrls(env = process.env) {
  const merged = {};
  for (const [provider, vars] of Object.entries(DEFAULT_CLUSTER_SERVICE_URLS)) {
    merged[provider] = { ...vars };
  }
  const rawJson = env.WORKSPACED_SERVICE_URLS;
  if (!rawJson) return merged;
  const parsed = JSON.parse(rawJson);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("WORKSPACED_SERVICE_URLS must be a JSON object");
  }
  for (const [provider, vars] of Object.entries(parsed)) {
    if (!vars || typeof vars !== "object" || Array.isArray(vars)) continue;
    const clean = {};
    for (const [k, v] of Object.entries(vars)) {
      if (typeof v === "string") clean[k] = v;
    }
    merged[provider] = { ...(merged[provider] ?? {}), ...clean };
  }
  return merged;
}

function walkStats(dir, prefix = "", out = []) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) walkStats(full, rel, out);
    else if (st.isFile()) out.push(`${rel}:${st.ino}:${st.mtimeMs}:${st.size}`);
  }
  return out;
}

export function canonicalJson(value) {
  const sort = (v) =>
    Array.isArray(v)
      ? v.map(sort)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .filter((k) => v[k] !== undefined)
              .map((k) => [k, sort(v[k])]),
          )
        : v;
  return JSON.stringify(sort(value));
}

function asArray(v) {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

function normalizeEgressRules(rawRules, permName) {
  return asArray(rawRules).map((r) => {
    if (!r || typeof r !== "object") throw new Error(`Permission "${permName}": invalid egress rule entry`);
    const method = String(r.method ?? "").trim().toUpperCase();
    const rulePath = String(r.path ?? "").trim();
    if (!HTTP_METHOD.test(method)) throw new Error(`Permission "${permName}": unsupported egress rule method "${r.method}"`);
    if (!rulePath.startsWith("/")) throw new Error(`Permission "${permName}": egress rule path must start with "/"`);
    return { method, path: rulePath };
  });
}

export function normalizePermission(raw, fallbackName) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Permission "${fallbackName}" YAML must be a mapping`);
  }
  const name = String(raw.name ?? fallbackName).trim();
  if (!PERM_NAME.test(name)) throw new Error(`Invalid permission name "${name}"`);
  if (raw.mac != null || raw.web != null) {
    throw new Error(`Permission "${name}": runner-specific mac/web blocks are not allowed`);
  }
  if (raw.mount != null || raw.mounts != null) {
    throw new Error(`Permission "${name}": host bind mounts are not allowed`);
  }

  const providers = [...new Set([...asArray(raw.provider), ...asArray(raw.providers)].map((p) => String(p).trim()).filter(Boolean))].sort();

  const egress = asArray(raw.egress).map((e) => {
    if (!e || typeof e !== "object") throw new Error(`Permission "${name}": invalid egress entry`);
    const host = String(e.host ?? "").trim();
    const port = Number(e.port);
    if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error(`Permission "${name}": egress requires valid host and port`);
    }
    const protocol = String(e.protocol ?? "rest").trim();
    if (protocol !== "rest" && protocol !== "tcp") {
      throw new Error(`Permission "${name}": unsupported egress protocol "${protocol}"`);
    }
    const rules = e.rules != null ? normalizeEgressRules(e.rules, name) : [];
    if (rules.length) {
      if (protocol !== "rest") throw new Error(`Permission "${name}": egress rules require protocol "rest"`);
      if (e.access != null) throw new Error(`Permission "${name}": egress cannot set both access and rules`);
    }
    let access;
    if (!rules.length) {
      const accessRaw = String(e.access ?? "read-only").trim();
      access = accessRaw === "read/write" ? "read-write" : accessRaw;
      if (access !== "read-only" && access !== "read-write" && access !== "full") {
        throw new Error(`Permission "${name}": unsupported egress access "${accessRaw}"`);
      }
    }
    const binaries = asArray(e.binaries).map((b) => String(b).trim()).filter(Boolean);
    const allowEncodedSlash = e.allowEncodedSlash === true || e.allow_encoded_slash === true;
    return {
      host,
      port,
      protocol,
      ...(rules.length ? { rules } : { access }),
      ...(binaries.length ? { binaries: [...new Set(binaries)].sort() } : {}),
      ...(allowEncodedSlash ? { allowEncodedSlash: true } : {}),
    };
  });

  let environment;
  if (raw.environment != null) {
    if (typeof raw.environment !== "object" || Array.isArray(raw.environment)) {
      throw new Error(`Permission "${name}": environment must be a mapping`);
    }
    const entries = Object.entries(raw.environment).map(([k, v]) => {
      if (!ENV_KEY.test(k)) throw new Error(`Permission "${name}": invalid env var "${k}"`);
      return [k, String(v)];
    });
    if (entries.length) {
      entries.sort(([a], [b]) => a.localeCompare(b));
      environment = Object.fromEntries(entries);
    }
  }

  const packages = [...new Set(asArray(raw.packages).map((p) => String(p).trim()).filter(Boolean))].sort();

  const middlewares = asArray(raw.middlewares).map((m) => {
    if (!m || typeof m !== "object" || !m.middleware) {
      throw new Error(`Permission "${name}": invalid middleware entry`);
    }
    const hosts = asArray(m.hosts).map((h) => String(h).trim()).filter(Boolean);
    if (!hosts.length) throw new Error(`Permission "${name}": middleware requires hosts`);
    return {
      middleware: String(m.middleware).trim(),
      hosts,
      ...(m.config && typeof m.config === "object" ? { config: m.config } : {}),
    };
  });

  const authority = raw.authority != null ? normalizeAuthority(raw.authority, name) : undefined;

  const hasAny =
    providers.length ||
    egress.length ||
    environment ||
    packages.length ||
    middlewares.length ||
    authority;
  if (!hasAny) {
    throw new Error(`Permission "${name}" must define at least one capability`);
  }
  return {
    name,
    providers,
    egress,
    ...(environment ? { environment } : {}),
    ...(packages.length ? { packages } : {}),
    ...(middlewares.length ? { middlewares } : {}),
    ...(authority ? { authority } : {}),
  };
}

export function matchesAuthorityTarget(pattern, to) {
  const p = String(pattern || "").trim().toLowerCase();
  const target = String(to || "").trim().toLowerCase();
  if (!AUTHORITY_TARGET.test(p)) return false;
  const pSlash = p.indexOf("/");
  const tSlash = target.indexOf("/");
  if (pSlash <= 0 || tSlash <= 0) return false;
  if (p.slice(0, pSlash) !== target.slice(0, tSlash)) return false;
  const pPeer = p.slice(pSlash + 1);
  const tPeer = target.slice(tSlash + 1);
  if (!tPeer.startsWith("pi:")) return false;
  const tSlug = tPeer.slice(3);
  if (!tSlug || /\s/.test(tSlug)) return false;
  if (pPeer === "pi:*") return true;
  const pSlug = pPeer.slice(3);
  if (tSlug === pSlug) return true;
  const prefix = pSlug.slice(0, 31);
  return tSlug.startsWith(prefix) && COLLISION_HEX_RE.test(tSlug.slice(prefix.length));
}

export function matchPrimeAuthorities(authorities, to) {
  if (!Array.isArray(authorities) || !authorities.length) return [];
  return authorities
    .filter((a) => a && Array.isArray(a.targets) && a.targets.some((pattern) => matchesAuthorityTarget(pattern, to)))
    .sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
}

export function formatPrimeAuthorityMeta(matches) {
  if (!Array.isArray(matches) || !matches.length) return undefined;
  const meta = {};
  const capped = matches.slice(0, MAX_AUTHORITIES_PER_PRIME);
  for (let i = 0; i < capped.length; i++) {
    meta[`grant.${i + 1}`] = formatAuthorityMetaValue(capped[i]);
  }
  return meta;
}

export function permissionDigest(def) {
  return createHash("sha256").update(canonicalJson(def)).digest("hex");
}

export function pinPermission(def) {
  return `${def.name}@${permissionDigest(def)}`;
}

export function parsePin(entry) {
  const at = entry.lastIndexOf("@");
  if (at <= 0) throw new Error(`Invalid pinned permission "${entry}": expected <name>@<sha256>`);
  const name = entry.slice(0, at);
  const digest = entry.slice(at + 1);
  if (!PERM_NAME.test(name) || !SHA256_HEX.test(digest)) {
    throw new Error(`Invalid pinned permission "${entry}": expected <name>@<64-hex-sha256>`);
  }
  return { name, digest };
}

export function readPermissionFiles(dir) {
  const catalog = new Map();
  if (!dir || !existsSync(dir)) return catalog;
  const permsSubdir = path.join(dir, "permissions");
  if (existsSync(permsSubdir)) {
    for (const file of readdirSync(permsSubdir).sort()) {
      if (!/\.(?:ya?ml)$/i.test(file)) continue;
      const raw = YAML.parse(readFileSync(path.join(permsSubdir, file), "utf8"));
      const fallback = file.replace(/\.(?:ya?ml)$/i, "");
      const def = normalizePermission(raw, fallback);
      if (catalog.has(def.name)) throw new Error(`Duplicate permission "${def.name}"`);
      catalog.set(def.name, def);
    }
  }
  for (const entry of readdirSync(dir).sort()) {
    if (!entry.startsWith("permissions__") || !/\.(?:ya?ml)$/i.test(entry)) continue;
    const stem = entry.slice("permissions__".length).replace(/\.(?:ya?ml)$/i, "");
    const raw = YAML.parse(readFileSync(path.join(dir, entry), "utf8"));
    const def = normalizePermission(raw, stem);
    if (!catalog.has(def.name)) catalog.set(def.name, def);
  }
  return catalog;
}

export function compilePinnedPermissions(
  pins,
  catalog,
  { label = "grant", serviceUrls, extraEnvironment = {}, extraPackages = [], extraMiddlewares = [], allowAuthority = false } = {},
) {
  if (!Array.isArray(pins)) throw new Error(`${label}: permissions must be a list of <name>@<sha256> pins`);
  if (!(catalog instanceof Map)) throw new Error(`${label}: permission catalog is not loaded`);
  const urlMap = serviceUrls ?? loadClusterServiceUrls();
  const resolvedPerms = [];
  const authorities = [];
  for (const pin of pins) {
    if (typeof pin !== "string") throw new Error(`${label}: invalid permission pin`);
    const { name, digest } = parsePin(pin);
    const def = catalog.get(name);
    if (!def) throw new Error(`${label} references unknown permission "${name}"`);
    const actual = permissionDigest(def);
    if (actual !== digest) {
      throw new Error(`${label} pin mismatch for "${name}" (pinned ${digest.slice(0, 12)}, actual ${actual.slice(0, 12)})`);
    }
    if (def.authority) {
      if (!allowAuthority) {
        throw new Error(`${label}: roles may not pin authority permission "${name}" (primes only)`);
      }
      if (!authorities.some((a) => a.name === def.name)) {
        authorities.push({
          grant: `${def.name}@${actual.slice(0, 12)}`,
          name: def.name,
          digest: actual,
          actions: [...def.authority.actions],
          targets: [...def.authority.targets],
          ...(def.authority.repos ? { repos: [...def.authority.repos] } : {}),
          ...(def.authority.note ? { note: def.authority.note } : {}),
        });
        if (authorities.length > MAX_AUTHORITIES_PER_PRIME) {
          throw new Error(`${label}: may pin at most ${MAX_AUTHORITIES_PER_PRIME} authority permissions`);
        }
      }
    }
    resolvedPerms.push(def);
  }

  const providers = [...new Set(resolvedPerms.flatMap((p) => p.providers))].sort();
  const runnerServiceEnv = {};
  for (const prov of providers) {
    if (urlMap[prov]) Object.assign(runnerServiceEnv, urlMap[prov]);
  }
  const egress = resolvedPerms.flatMap((p) =>
    p.egress.map((e) => ({
      host: e.host,
      port: e.port,
      ...(e.rules?.length ? { rules: e.rules } : { access: e.access }),
      ...(e.binaries?.length ? { binaries: e.binaries } : {}),
      ...(e.allowEncodedSlash ? { allowEncodedSlash: true } : {}),
    })),
  );
  const environment = Object.assign(
    {},
    runnerServiceEnv,
    ...resolvedPerms.map((p) => p.environment || {}),
    extraEnvironment && typeof extraEnvironment === "object" ? extraEnvironment : {},
  );
  const packages = [
    ...new Set([
      ...resolvedPerms.flatMap((p) => p.packages || []),
      ...asArray(extraPackages).map((p) => String(p).trim()).filter(Boolean),
    ]),
  ];
  const middlewares = [
    ...resolvedPerms.flatMap((p) => p.middlewares || []),
    ...asArray(extraMiddlewares),
  ];

  return {
    providers,
    egress,
    environment,
    packages,
    ...(middlewares.length ? { middlewares } : {}),
    ...(allowAuthority && authorities.length ? { authorities } : {}),
  };
}

function rolePermissions(entry) {
  if (Array.isArray(entry)) return entry;
  if (entry && typeof entry === "object" && Array.isArray(entry.permissions)) return entry.permissions;
  throw new Error("Role grant entry must be an array of pins or an object with a permissions array");
}

function safeGrantName(project, roleId, explicitName) {
  const base = explicitName || `${project}-${roleId.split("/").pop()}`;
  const slug = String(base).toLowerCase().replace(/[^a-z0-9.-]+/g, "-").replace(/^-+|-+$/g, "");
  return slug.slice(0, 63).replace(/-+$/, "");
}

export function loadAgentGrantsDir(dir, { serviceUrls, catalog: providedCatalog } = {}) {
  const grantsPath = path.join(dir, "grants.json");
  if (!existsSync(grantsPath)) return {};
  const raw = JSON.parse(readFileSync(grantsPath, "utf8"));
  if (!raw || typeof raw !== "object" || raw.version !== 2) {
    throw new Error(`agent-grants: expected version 2 in ${grantsPath}`);
  }
  if (!raw.projects || typeof raw.projects !== "object" || Array.isArray(raw.projects)) {
    throw new Error(`agent-grants: projects must be an object in ${grantsPath}`);
  }
  const urlMap = serviceUrls ?? loadClusterServiceUrls();
  const catalog = providedCatalog ?? readPermissionFiles(dir);
  const compiledRaw = { [DEFAULT_GRANT]: { anyProject: true } };

  for (const [project, pSpec] of Object.entries(raw.projects)) {
    if (!PROJECT_NAME.test(project)) throw new Error(`agent-grants: invalid project name "${project}"`);
    if (!pSpec || typeof pSpec !== "object" || !pSpec.roles || typeof pSpec.roles !== "object") {
      throw new Error(`agent-grants: project "${project}" must define a roles object`);
    }
    for (const [roleId, roleSpec] of Object.entries(pSpec.roles)) {
      if (!ROLE_ID.test(roleId)) throw new Error(`agent-grants: invalid role "${roleId}" in project "${project}"`);
      const pins = rolePermissions(roleSpec);
      const webOpts = roleSpec && typeof roleSpec === "object" && !Array.isArray(roleSpec) && roleSpec.web && typeof roleSpec.web === "object"
        ? roleSpec.web
        : {};
      if (webOpts.enabled === false) continue;

      const compiled = compilePinnedPermissions(pins, catalog, {
        label: `agent-grants: ${project}/${roleId}`,
        serviceUrls: urlMap,
        extraEnvironment: webOpts.environment,
        extraPackages: webOpts.packages,
        extraMiddlewares: webOpts.middlewares,
      });

      const grantName = safeGrantName(project, roleId, webOpts.grantName);
      if (!grantName || grantName === DEFAULT_GRANT) {
        throw new Error(`agent-grants: invalid grantName "${grantName}" for ${project}/${roleId}`);
      }

      const repoRef = `project:${project}-${grantName}`;
      const description =
        (roleSpec && typeof roleSpec === "object" && !Array.isArray(roleSpec) && typeof roleSpec.description === "string"
          ? roleSpec.description
          : "") || `Unified v2 role grant for ${roleId}`;

      const spec = {
        repos: [repoRef],
        role: roleId,
        provider: "openshell",
        ...compiled,
        ...(webOpts.memory === true ? { memory: true } : {}),
        description,
      };

      if (compiledRaw[grantName]) {
        const prev = compiledRaw[grantName];
        const prevKey = canonicalJson({ ...prev, repos: [] });
        const nextKey = canonicalJson({ ...spec, repos: [] });
        if (prevKey !== nextKey) {
          throw new Error(`agent-grants: conflicting definitions for grantName "${grantName}" across projects`);
        }
        if (!prev.repos.includes(repoRef)) prev.repos.push(repoRef);
      } else {
        compiledRaw[grantName] = spec;
      }
    }
  }

  const parsed = parseGrants(JSON.stringify(compiledRaw));
  delete parsed[DEFAULT_GRANT];
  return parsed;
}

export function createAgentGrantsLoader(dir, { log = console.log, checkMs = 15_000, now = Date.now, serviceUrls } = {}) {
  let checked = -Infinity;
  let state = { sig: null, grants: {}, catalog: new Map(), error: null };

  function load() {
    if (!dir) return;
    try {
      if (!existsSync(dir)) {
        if (state.sig !== "missing") state = { sig: "missing", grants: {}, catalog: new Map(), error: null };
        return;
      }
      const sig = walkStats(dir).join("|");
      if (sig === state.sig) return;
      const catalog = readPermissionFiles(dir);
      const grants = loadAgentGrantsDir(dir, { serviceUrls, catalog });
      if (state.error) log(`workspaced: agent-grants directory ${dir} loaded cleanly (${Object.keys(grants).length} grant(s))`);
      state = { sig, grants, catalog, error: null };
    } catch (error) {
      const message = error?.message || String(error);
      if (message !== state.error) log(`workspaced: could not load agent-grants from ${dir}: ${message}`);
      state = { ...state, error: message };
    }
  }

  return {
    get() {
      const t = now();
      if (t - checked >= checkMs) { checked = t; load(); }
      return { sig: state.sig, grants: state.grants, catalog: state.catalog, error: state.error };
    },
    reload() {
      checked = now();
      state.sig = null;
      load();
      return { sig: state.sig, grants: state.grants, catalog: state.catalog, error: state.error };
    },
  };
}

export function mergeAgentGrants(baseGrants, agentGrants, { log = console.log } = {}) {
  const merged = {};
  for (const [k, v] of Object.entries(baseGrants || {})) {
    merged[k] = { ...v, repos: Array.isArray(v.repos) ? [...v.repos] : [] };
  }
  const claimedRoleProjects = new Set();
  for (const [name, grant] of Object.entries(agentGrants || {})) {
    if (name === DEFAULT_GRANT) {
      log(`workspaced: ignoring agent grant ${name} (cannot override default)`);
      continue;
    }
    if (grant.role) {
      for (const r of grant.repos || []) {
        const prefix = "project:";
        const suffix = `-${name}`;
        if (r.startsWith(prefix) && r.endsWith(suffix)) {
          const proj = r.slice(prefix.length, -suffix.length);
          claimedRoleProjects.add(`${proj}::${grant.role}`);
        }
      }
    }
    merged[name] = grant;
  }
  for (const [name, grant] of Object.entries(merged)) {
    if (agentGrants && Object.prototype.hasOwnProperty.call(agentGrants, name)) continue;
    if (!grant.role || !Array.isArray(grant.repos)) continue;
    grant.repos = grant.repos.filter((r) => {
      const prefix = "project:";
      const suffix = `-${name}`;
      if (!r.startsWith(prefix) || !r.endsWith(suffix)) return true;
      const proj = r.slice(prefix.length, -suffix.length);
      return !claimedRoleProjects.has(`${proj}::${grant.role}`);
    });
  }
  return merged;
}
