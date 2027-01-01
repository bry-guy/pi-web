import { timingSafeEqual } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export const CALLER_NAMES = ["pi-web", "prime-runner", "mac", "tau"];
const MIN_TOKEN_LENGTH = 32;

const ROLE_ONLY = {
  read: true,
  create: ["role"],
  wake: ["role"],
  sleep: ["role"],
  restart: ["role"],
  reload: ["role"],
  api: ["role"],
  delete: ["role"],
  purge: ["role"], // role storage is disposable
};

const PRIME_OR_ROLE = {
  read: true,
  create: ["prime", "role"],
  wake: ["prime", "role"],
  sleep: ["prime", "role"],
  restart: ["prime", "role"],
  reload: ["prime", "role"],
  consolidate: ["prime", "role"],
  api: ["prime", "role"],
  delete: ["prime", "role"],
};

// Actions not listed for a caller (model-auth changes, grant changes, pin, reset,
// consolidate for mac/tau, purging a prime, unknown routes) are refused.
export const POLICY = {
  "pi-web": { all: true },
  legacy: { all: true },
  local: { all: true },
  mac: ROLE_ONLY,
  tau: ROLE_ONLY,
  "prime-runner": PRIME_OR_ROLE,
};

export function isFullCaller(caller) {
  return POLICY[caller]?.all === true;
}

export function callerAllows(caller, action, kind = null) {
  const rule = POLICY[caller]?.[action];
  if (rule === true) return true;
  if (Array.isArray(rule)) return typeof kind === "string" && rule.includes(kind);
  return false;
}

let legacyWarned = false;

function tokenMatches(given, token) {
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

// One file per caller in dir: file name = caller name, content = token.
// Re-read when any file's stat changes so a rotated mounted Secret works without restart.
export function createCallers({ dir = "", legacyToken = "", log = console.log } = {}) {
  if (legacyToken && !legacyWarned) {
    legacyWarned = true;
    log('workspaced: WORKSPACED_TOKEN is set; accepting it as caller "legacy" with full rights until callers use their own tokens');
  }
  let legacyDisabled = false;
  let state = { sig: "unloaded", tokens: new Map(), error: null };

  function load() {
    if (!dir) {
      if (state.sig !== "none") state = { sig: "none", tokens: new Map(), error: null };
      return;
    }
    let entries;
    try {
      entries = readdirSync(dir);
    } catch (error) {
      const missing = error?.code === "ENOENT";
      const sig = missing ? "missing" : `error:${error?.code || "read"}`;
      if (sig !== state.sig) {
        if (!missing) log(`workspaced: could not read callers directory ${dir}: ${error?.message || error}`);
        state = { sig, tokens: new Map(), error: missing ? null : error?.message || String(error) };
      }
      return;
    }
    const files = [];
    for (const name of entries) {
      if (!CALLER_NAMES.includes(name)) continue;
      try {
        // Follow links: Kubernetes mounts each Secret key as a symlink and swaps the target on rotation.
        const st = statSync(path.join(dir, name));
        if (st.isFile()) files.push({ name, sig: `${name}:${st.ino}:${st.mtimeMs}:${st.size}` });
      } catch {
        // A file removed between readdir and stat is handled on the next request.
      }
    }
    files.sort((a, b) => a.name.localeCompare(b.name));
    const sig = files.map(f => f.sig).join("|") || "empty";
    if (sig === state.sig) return;
    const raw = new Map();
    for (const { name } of files) {
      try {
        raw.set(name, readFileSync(path.join(dir, name), "utf8").trim());
      } catch {
        // Unreadable now; stat change will reload it.
      }
    }
    const counts = new Map();
    for (const token of raw.values()) counts.set(token, (counts.get(token) || 0) + 1);
    const tokens = new Map();
    for (const [name, token] of raw) {
      if (token.length < MIN_TOKEN_LENGTH) {
        log(`workspaced: caller ${name} disabled: token is shorter than ${MIN_TOKEN_LENGTH} characters`);
        continue;
      }
      if (counts.get(token) > 1 || token === legacyToken) {
        log(`workspaced: caller ${name} disabled: duplicate token shared with another caller`);
        continue;
      }
      tokens.set(name, token);
    }
    if (legacyToken && counts.has(legacyToken) && !legacyDisabled) {
      legacyDisabled = true;
      log("workspaced: legacy credential shared with a named caller; replace it before restarting");
    }
    state = { sig, tokens, error: null };
  }

  function identify(header) {
    load();
    const given = Buffer.from(String(header || "").replace(/^Bearer /, ""));
    let matched = null;
    if (legacyToken && !legacyDisabled && tokenMatches(given, legacyToken)) matched = "legacy";
    for (const [name, token] of state.tokens) {
      if (tokenMatches(given, token)) matched = name;
    }
    return matched ? { name: matched } : null;
  }

  return { identify, reload: load };
}
