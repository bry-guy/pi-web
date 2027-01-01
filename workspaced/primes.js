// Loads data-only prime definitions from a mounted directory (WORKSPACED_PRIMES_DIR) with mtime
// reload, mirroring openshell.js's mtlsAgent. Supports both nested folders:
//   <dir>/<name>/{prime.yaml,brief.md,workflows/*.yaml}
// and flat Kubernetes ConfigMap mounts using "__" path separators:
//   <dir>/<name>__prime.yaml, <name>__brief.md, <name>__workflows__<wf>.yaml
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { compilePinnedPermissions, parsePin } from "./agent-grants.js";
import { DEFAULT_GRANT, parseGrants } from "./grants.js";

const K8S_NAME = /^[a-z0-9]([a-z0-9.-]{0,61}[a-z0-9])?$/;
const ROLE_ID = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;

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

function loadWorkflowMeta(primeDir) {
  const wfDir = path.join(primeDir, "workflows");
  if (!existsSync(wfDir)) return [];
  const files = readdirSync(wfDir).filter(f => /\.(?:ya?ml)$/i.test(f)).sort();
  return files.map(file => {
    const raw = YAML.parse(readFileSync(path.join(wfDir, file), "utf8")) || {};
    const id = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : file.replace(/\.(?:ya?ml)$/i, "");
    return {
      name: id,
      file,
      description: typeof raw.description === "string" ? raw.description : "",
      steps: Array.isArray(raw.steps) ? raw.steps.length : 0,
    };
  });
}

/** Parse one prime definition from raw text inputs into { prime, grant }. Throws on invalid schema. */
export function parsePrimeSpec(folderName, { primeYamlText, hasBrief = false, workflows = [] }, { permissionCatalog = null, serviceUrls = null } = {}) {
  const raw = YAML.parse(primeYamlText);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${folderName}/prime.yaml must be a YAML mapping`);
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : folderName;
  if (!K8S_NAME.test(name) || name === DEFAULT_GRANT) throw new Error(`invalid prime name ${name}`);
  if (raw.roles != null && (!Array.isArray(raw.roles) || !raw.roles.every(r => typeof r === "string" && ROLE_ID.test(r)))) {
    throw new Error(`${name}.roles must be a list of <repo>/<role> names`);
  }
  if (raw.memory != null && typeof raw.memory !== "boolean") throw new Error(`${name}.memory must be true or false`);
  if (raw.permissions != null && raw.grant != null) {
    throw new Error(`${name}: cannot set both permissions and legacy inline grant`);
  }
  if (raw.grant != null && (typeof raw.grant !== "object" || Array.isArray(raw.grant))) {
    throw new Error(`${name}.grant must be an object`);
  }

  let grantSpec;
  let permissionNames = null;
  let authorities = [];
  if (raw.permissions != null) {
    if (!Array.isArray(raw.permissions) || !raw.permissions.every(p => typeof p === "string")) {
      throw new Error(`${name}.permissions must be a list of <name>@<sha256> pins`);
    }
    if (!(permissionCatalog instanceof Map)) {
      throw new Error(`${name}.permissions requires a loaded permission catalog (WORKSPACED_AGENT_GRANTS_DIR)`);
    }
    if (raw.packages != null && (!Array.isArray(raw.packages) || !raw.packages.every(p => typeof p === "string" && p.trim()))) {
      throw new Error(`${name}.packages must be a list of strings`);
    }
    let extraEnvironment = {};
    if (raw.environment != null) {
      if (typeof raw.environment !== "object" || Array.isArray(raw.environment)) {
        throw new Error(`${name}.environment must be a mapping`);
      }
      extraEnvironment = Object.fromEntries(Object.entries(raw.environment).map(([k, v]) => [k, String(v)]));
    }
    if (raw.middlewares != null && !Array.isArray(raw.middlewares)) {
      throw new Error(`${name}.middlewares must be a list`);
    }
    const { authorities: compiledAuthorities = [], ...openShellGrant } = compilePinnedPermissions(raw.permissions, permissionCatalog, {
      label: `prime ${name}`,
      serviceUrls: serviceUrls ?? undefined,
      extraEnvironment,
      extraPackages: raw.packages || [],
      extraMiddlewares: raw.middlewares || [],
      allowAuthority: true,
    });
    grantSpec = openShellGrant;
    authorities = compiledAuthorities;
    permissionNames = raw.permissions.map(p => parsePin(p).name);
  } else {
    grantSpec = raw.grant || {};
    if (grantSpec.role != null) throw new Error(`${name}.grant cannot declare a role`);
    if (grantSpec.anyProject) throw new Error(`${name}.grant cannot set anyProject`);
  }

  const memory = raw.memory ?? grantSpec.memory ?? true;
  const parsed = parseGrants(JSON.stringify({
    [DEFAULT_GRANT]: { anyProject: true },
    [name]: {
      ...grantSpec,
      repos: [`project:${name}`],
      provider: "openshell",
      memory,
      description: typeof grantSpec.description === "string"
        ? grantSpec.description
        : typeof raw.description === "string" ? raw.description : `Prime ${name}`,
    },
  }))[name];
  return {
    prime: {
      name,
      description: typeof raw.description === "string" ? raw.description : "",
      model: typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : null,
      schedule: typeof raw.schedule === "string" && raw.schedule.trim() ? raw.schedule.trim() : null,
      timeZone: typeof raw.timeZone === "string" && raw.timeZone.trim() ? raw.timeZone.trim() : null,
      roles: raw.roles || [],
      ...(permissionNames ? { permissions: permissionNames } : {}),
      ...(authorities.length ? { authorities } : {}),
      memory,
      grant: name,
      hasBrief,
      workflows,
    },
    grant: parsed,
  };
}

/** Parse one prime folder into { prime, grant }. Throws on invalid schema. */
export function loadPrimeDir(primeDir, folderName, opts = {}) {
  return parsePrimeSpec(folderName, {
    primeYamlText: readFileSync(path.join(primeDir, "prime.yaml"), "utf8"),
    hasBrief: existsSync(path.join(primeDir, "brief.md")),
    workflows: loadWorkflowMeta(primeDir),
  }, opts);
}

/** Loads all primes from `dir` with stat-based reload at most every `checkMs`. */
export function createPrimesLoader(dir, { log = console.log, checkMs = 15_000, now = Date.now, getPermissionCatalog = null, serviceUrls = null } = {}) {
  let checked = -Infinity;
  let state = { sig: null, primes: {}, grants: {}, briefs: {}, error: null };

  function load() {
    if (!dir) return;
    try {
      if (!existsSync(dir)) {
        if (state.sig !== "missing") state = { sig: "missing", primes: {}, grants: {}, briefs: {}, error: null };
        return;
      }
      const catalogState = typeof getPermissionCatalog === "function" ? getPermissionCatalog() : null;
      const catalog = catalogState instanceof Map ? catalogState : (catalogState?.error ? null : catalogState?.catalog ?? null);
      const catalogSig = catalogState instanceof Map
        ? `map:${catalogState.size}`
        : `${catalogState?.sig ?? ""}:${catalogState?.error ?? ""}`;
      const sig = `${walkStats(dir).join("|")}||catalog:${catalogSig}`;
      if (sig === state.sig) return;
      const parseOpts = { permissionCatalog: catalog, serviceUrls };
      const primes = {};
      const grants = {};
      const briefs = {};
      const dirs = readdirSync(dir, { withFileTypes: true })
        .filter(d => !d.name.startsWith("."))
        .sort((a, b) => a.name.localeCompare(b.name));
      const flat = new Map();
      for (const entry of dirs) {
        const full = path.join(dir, entry.name);
        let st;
        try { st = statSync(full); } catch { continue; }
        if (st.isDirectory()) {
          if (!existsSync(path.join(full, "prime.yaml"))) continue;
          const loaded = loadPrimeDir(full, entry.name, parseOpts);
          primes[loaded.prime.name] = loaded.prime;
          grants[loaded.prime.name] = loaded.grant;
          if (loaded.prime.hasBrief) briefs[loaded.prime.name] = readFileSync(path.join(full, "brief.md"), "utf8");
        } else if (st.isFile() && entry.name.includes("__")) {
          const parts = entry.name.split("__");
          const primeKey = parts[0];
          if (!flat.has(primeKey)) flat.set(primeKey, { primeYamlText: null, hasBrief: false, workflows: [] });
          const bucket = flat.get(primeKey);
          if (parts.length === 2 && parts[1] === "prime.yaml") bucket.primeYamlText = readFileSync(full, "utf8");
          else if (parts.length === 2 && parts[1] === "brief.md") { bucket.hasBrief = true; bucket.brief = readFileSync(full, "utf8"); }
          else if (parts.length === 3 && parts[1] === "workflows" && /\.(?:ya?ml)$/i.test(parts[2])) {
            const rawWf = YAML.parse(readFileSync(full, "utf8")) || {};
            const id = typeof rawWf.name === "string" && rawWf.name.trim() ? rawWf.name.trim() : parts[2].replace(/\.(?:ya?ml)$/i, "");
            bucket.workflows.push({
              name: id,
              file: parts[2],
              description: typeof rawWf.description === "string" ? rawWf.description : "",
              steps: Array.isArray(rawWf.steps) ? rawWf.steps.length : 0,
            });
          }
        }
      }
      for (const [primeKey, bucket] of flat.entries()) {
        if (!bucket.primeYamlText || primes[primeKey]) continue;
        const loaded = parsePrimeSpec(primeKey, bucket, parseOpts);
        primes[loaded.prime.name] = loaded.prime;
        grants[loaded.prime.name] = loaded.grant;
        if (bucket.hasBrief) briefs[loaded.prime.name] = bucket.brief;
      }
      if (state.error) log(`workspaced: primes directory ${dir} loaded cleanly (${Object.keys(primes).length} prime(s))`);
      state = { sig, primes, grants, briefs, error: null };
    } catch (error) {
      const message = error?.message || String(error);
      if (message !== state.error) log(`workspaced: could not load primes from ${dir}: ${message}`);
      state = { ...state, error: message };
    }
  }

  return {
    /** The prime's current brief.md, or "" if it has none. Kept out of get(), which feeds listings. */
    brief(name) {
      this.get();
      return Object.hasOwn(state.briefs, name) ? state.briefs[name] : "";
    },
    get() {
      const t = now();
      if (t - checked >= checkMs) { checked = t; load(); }
      return { primes: state.primes, grants: state.grants, error: state.error };
    },
    reload() {
      checked = now();
      state.sig = null;
      load();
      return { primes: state.primes, grants: state.grants, error: state.error };
    },
  };
}

/**
 * Merges static grants with prime-defined grants. Prime grants may update a non-default, non-role
 * grant for `project:<name>`, but never override "default" or any role grant.
 */
export function mergeGrants(staticGrants, primeGrants, { log = console.log } = {}) {
  const merged = { ...staticGrants };
  for (const [name, grant] of Object.entries(primeGrants || {})) {
    if (name === DEFAULT_GRANT || merged[name]?.role) {
      log(`workspaced: ignoring prime grant ${name} (cannot override default or role grant)`);
      continue;
    }
    merged[name] = grant;
  }
  return merged;
}
