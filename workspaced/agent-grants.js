// Loads unified harness-agnostic agent permissions & v2 role grants from a mounted directory
// (WORKSPACED_AGENT_GRANTS_DIR) with mtime reload, mirroring primes.js. Supports both nested folders:
//   <dir>/grants.json, <dir>/permissions/<name>.yaml
// and flat Kubernetes ConfigMap mounts using "__" separators:
//   <dir>/grants.json, <dir>/permissions__<name>.yaml
//
// Canonicalization and SHA-256 digest pinning match infra/agents/verify.mjs and pi-projects/src/grants-v2.ts.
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

function normalizeTargetBlock(raw, permName, { isTopLevel = false } = {}) {
  const providers = [...asArray(raw.provider), ...asArray(raw.providers)]
    .map((p) => String(p).trim())
    .filter(Boolean);

  const egress = asArray(raw.egress).map((e) => {
    if (!e || typeof e !== "object") throw new Error(`Permission "${permName}": invalid egress entry`);
    const host = String(e.host ?? "").trim();
    const port = Number(e.port);
    if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error(`Permission "${permName}": egress requires valid host and port`);
    }
    const protocol = String(e.protocol ?? "rest").trim();
    if (protocol !== "rest" && protocol !== "tcp") {
      throw new Error(`Permission "${permName}": unsupported egress protocol "${protocol}"`);
    }
    const accessRaw = String(e.access ?? "read-only").trim();
    const access = accessRaw === "read/write" ? "read-write" : accessRaw;
    if (access !== "read-only" && access !== "read-write" && access !== "full") {
      throw new Error(`Permission "${permName}": unsupported egress access "${accessRaw}"`);
    }
    const binaries = asArray(e.binaries).map((b) => String(b).trim()).filter(Boolean);
    const allowEncodedSlash = e.allowEncodedSlash === true || e.allow_encoded_slash === true;
    return {
      host,
      port,
      protocol,
      access,
      ...(binaries.length ? { binaries: [...new Set(binaries)].sort() } : {}),
      ...(allowEncodedSlash ? { allowEncodedSlash: true } : {}),
    };
  });

  const mounts = [...asArray(raw.mount), ...asArray(raw.mounts)].map((m) => {
    if (!m || typeof m !== "object") throw new Error(`Permission "${permName}": invalid mount entry`);
    const source = String(m.source ?? m.path ?? "").trim();
    if (!source.startsWith("/")) throw new Error(`Permission "${permName}": mount source must be an absolute path`);
    const target = String(m.target ?? `/workspace/${path.basename(source)}`).trim();
    if (!target.startsWith("/")) throw new Error(`Permission "${permName}": mount target must be an absolute path`);
    const accessRaw =
      m.readOnly === true || m.read_only === true
        ? "read-only"
        : m.readOnly === false || m.read_only === false
          ? "read-write"
          : String(m.access ?? "read-only").trim();
    const access = accessRaw === "read/write" ? "read-write" : accessRaw;
    if (access !== "read-only" && access !== "read-write") {
      throw new Error(`Permission "${permName}": unsupported mount access "${accessRaw}"`);
    }
    return { source, target, access };
  });

  let environment;
  if (raw.environment != null) {
    if (typeof raw.environment !== "object" || Array.isArray(raw.environment)) {
      throw new Error(`Permission "${permName}": environment must be a mapping`);
    }
    const entries = Object.entries(raw.environment).map(([k, v]) => {
      if (!ENV_KEY.test(k)) throw new Error(`Permission "${permName}": invalid env var "${k}"`);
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
      throw new Error(`Permission "${permName}": invalid middleware entry`);
    }
    const hosts = asArray(m.hosts).map((h) => String(h).trim()).filter(Boolean);
    if (!hosts.length) throw new Error(`Permission "${permName}": middleware requires hosts`);
    return {
      middleware: String(m.middleware).trim(),
      hosts,
      ...(m.config && typeof m.config === "object" ? { config: m.config } : {}),
    };
  });

  const noop = raw.noop === true;

  if (isTopLevel) {
    return {
      providers: [...new Set(providers)].sort(),
      egress,
      mounts,
      ...(environment ? { environment } : {}),
      ...(packages.length ? { packages } : {}),
      ...(middlewares.length ? { middlewares } : {}),
    };
  }

  const block = {};
  if (providers.length) block.providers = [...new Set(providers)].sort();
  if (egress.length) block.egress = egress;
  if (mounts.length) block.mounts = mounts;
  if (environment) block.environment = environment;
  if (packages.length) block.packages = packages;
  if (middlewares.length) block.middlewares = middlewares;
  if (noop) block.noop = true;
  if (!Object.keys(block).length) {
    throw new Error(`Permission "${permName}": empty target block (set noop: true if intentional)`);
  }
  return block;
}

export function normalizePermission(raw, fallbackName) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Permission "${fallbackName}" YAML must be a mapping`);
  }
  const name = String(raw.name ?? fallbackName).trim();
  if (!PERM_NAME.test(name)) throw new Error(`Invalid permission name "${name}"`);
  const top = normalizeTargetBlock(raw, name, { isTopLevel: true });
  const mac = raw.mac != null ? normalizeTargetBlock(raw.mac, name) : undefined;
  const web = raw.web != null ? normalizeTargetBlock(raw.web, name) : undefined;

  const hasAny =
    top.providers.length ||
    top.egress.length ||
    top.mounts.length ||
    top.environment ||
    top.packages ||
    top.middlewares ||
    mac ||
    web;
  if (!hasAny) {
    throw new Error(`Permission "${name}" must define at least one capability or target block`);
  }
  return {
    name,
    ...top,
    ...(mac ? { mac } : {}),
    ...(web ? { web } : {}),
  };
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

export function resolvePermissionForWeb(def) {
  if (!def.web && def.mac) {
    throw new Error(`Permission "${def.name}" is defined for "mac" only and cannot run on "web"`);
  }
  const block = def.web;
  return {
    name: def.name,
    providers: [...new Set([...def.providers, ...(block?.providers ?? [])])].sort(),
    egress: [...def.egress, ...(block?.egress ?? [])],
    mounts: [...def.mounts, ...(block?.mounts ?? [])],
    environment: { ...(def.environment ?? {}), ...(block?.environment ?? {}) },
    packages: [...new Set([...(def.packages ?? []), ...(block?.packages ?? [])])].sort(),
    middlewares: [...(def.middlewares ?? []), ...(block?.middlewares ?? [])],
  };
}

function readPermissionFiles(dir) {
  const catalog = new Map();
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

/**
 * Load and validate a mounted agent-grants directory into workspaced's normalized grant map.
 * Fails closed (throws) on any schema error, unknown permission, digest mismatch, or mac-only permission.
 */
export function loadAgentGrantsDir(dir) {
  const grantsPath = path.join(dir, "grants.json");
  if (!existsSync(grantsPath)) return {};
  const raw = JSON.parse(readFileSync(grantsPath, "utf8"));
  if (!raw || typeof raw !== "object" || raw.version !== 2) {
    throw new Error(`agent-grants: expected version 2 in ${grantsPath}`);
  }
  if (!raw.projects || typeof raw.projects !== "object" || Array.isArray(raw.projects)) {
    throw new Error(`agent-grants: projects must be an object in ${grantsPath}`);
  }
  const catalog = readPermissionFiles(dir);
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

      const resolvedPerms = [];
      for (const pin of pins) {
        const { name, digest } = parsePin(pin);
        const def = catalog.get(name);
        if (!def) throw new Error(`agent-grants: ${project}/${roleId} references unknown permission "${name}"`);
        const actual = permissionDigest(def);
        if (actual !== digest) {
          throw new Error(`agent-grants: ${project}/${roleId} pin mismatch for "${name}" (pinned ${digest.slice(0, 12)}, actual ${actual.slice(0, 12)})`);
        }
        resolvedPerms.push(resolvePermissionForWeb(def));
      }

      const grantName = safeGrantName(project, roleId, webOpts.grantName);
      if (!grantName || grantName === DEFAULT_GRANT) {
        throw new Error(`agent-grants: invalid grantName "${grantName}" for ${project}/${roleId}`);
      }

      const providers = [...new Set(resolvedPerms.flatMap((p) => p.providers))];
      const egress = resolvedPerms.flatMap((p) =>
        p.egress.map((e) => ({
          host: e.host,
          port: e.port,
          access: e.access,
          ...(e.binaries?.length ? { binaries: e.binaries } : {}),
          ...(e.allowEncodedSlash ? { allowEncodedSlash: true } : {}),
        })),
      );
      const environment = Object.assign(
        {},
        ...resolvedPerms.map((p) => p.environment),
        webOpts.environment && typeof webOpts.environment === "object" ? webOpts.environment : {},
      );
      const packages = [
        ...new Set([
          ...resolvedPerms.flatMap((p) => p.packages),
          ...asArray(webOpts.packages).map((p) => String(p).trim()).filter(Boolean),
        ]),
      ];
      const middlewares = [
        ...resolvedPerms.flatMap((p) => p.middlewares),
        ...asArray(webOpts.middlewares),
      ];
      const repoRef = `project:${project}-${grantName}`;
      const description =
        (roleSpec && typeof roleSpec === "object" && !Array.isArray(roleSpec) && typeof roleSpec.description === "string"
          ? roleSpec.description
          : "") || `Unified v2 role grant for ${roleId}`;

      const spec = {
        repos: [repoRef],
        role: roleId,
        provider: "openshell",
        providers,
        egress,
        environment,
        packages,
        ...(middlewares.length ? { middlewares } : {}),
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

/** Loads unified agent grants from `dir` with stat-based reload at most every `checkMs`. */
export function createAgentGrantsLoader(dir, { log = console.log, checkMs = 15_000, now = Date.now } = {}) {
  let checked = -Infinity;
  let state = { sig: null, grants: {}, error: null };

  function load() {
    if (!dir) return;
    try {
      if (!existsSync(dir)) {
        if (state.sig !== "missing") state = { sig: "missing", grants: {}, error: null };
        return;
      }
      const sig = walkStats(dir).join("|");
      if (sig === state.sig) return;
      const grants = loadAgentGrantsDir(dir);
      if (state.error) log(`workspaced: agent-grants directory ${dir} loaded cleanly (${Object.keys(grants).length} grant(s))`);
      state = { sig, grants, error: null };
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
      return { grants: state.grants, error: state.error };
    },
    reload() {
      checked = now();
      state.sig = null;
      load();
      return { grants: state.grants, error: state.error };
    },
  };
}

/**
 * Merges unified v2 agent grants over static/prime grants.
 * Never overrides "default". When an agent grant covers a `(role, project)` pair that also appears in a
 * legacy static grant under a different grant name, strips that migrated project entry from the legacy
 * grant so role-runs never sees duplicate role grants for the same project.
 */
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
  // Remove superseded legacy repos on differently-named grants for the same (project, role).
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
