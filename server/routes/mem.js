// Optional read-only bridge to the local `mem` CLI (github.com/bry-guy/mem).
// Degrades cleanly to { configured: false } when `mem` is not installed on this host.
import { execFile as defaultExecFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// No leading "-": these are passed to the CLI as arguments.
const SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{1,127}$/;
const TURN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{1,159}$/;
const REPO_RE = /^[a-zA-Z0-9_.][a-zA-Z0-9_./-]{0,79}$/;
const memBin = () => process.env.PI_WEB_MEM_BIN || "mem";

/** Whether the CLI is on this host; the UI hides mem without it. */
export function memInstalled(bin = memBin(), searchPath = process.env.PATH || "") {
  const candidates = bin.includes("/") ? [bin] : searchPath.split(path.delimiter).filter(Boolean).map(dir => path.join(dir, bin));
  return candidates.some(file => { try { fs.accessSync(file, fs.constants.X_OK); return true; } catch { return false; } });
}

const SEARCH_MODES = new Set(["fts", "fts+vec", "fts+vec+judge"]);

export function createMemRunner({ bin = memBin, execFileImpl = defaultExecFile } = {}) {
  function run(args, { timeoutMs = 8_000 } = {}) {
    return new Promise((resolve, reject) => {
      execFileImpl(bin(), args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          if (err.code === "ENOENT") {
            resolve({ available: false, data: null });
            return;
          }
          reject(Object.assign(new Error(stderr?.trim() || err.message || "mem_failed"), { code: err.code || "mem_failed" }));
          return;
        }
        try {
          resolve({ available: true, data: stdout.trim() ? JSON.parse(stdout) : null });
        } catch (parseErr) {
          reject(Object.assign(new Error(`Invalid JSON from mem: ${parseErr.message}`), { code: "mem_invalid_json" }));
        }
      });
    });
  }

  return { run };
}

export function memSyncConfigFromEnv(env = process.env) {
  const endpoint = String(env.PI_WEB_MEM_S3_ENDPOINT || "").trim();
  const buckets = String(env.PI_WEB_MEM_S3_BUCKETS || "").split(",").map(s => s.trim()).filter(Boolean);
  const region = String(env.PI_WEB_MEM_S3_REGION || "garage").trim() || "garage";
  const host = String(env.PI_WEB_MEM_HOST || "pi-web").trim() || "pi-web";
  const home = String(env.MEM_HOME || "").trim()
    || path.join(env.XDG_DATA_HOME || path.join(env.HOME || os.homedir(), ".local", "share"), "mem");
  const hasCredentials = !!(String(env.MEM_S3_ACCESS_KEY_ID || "").trim() && String(env.MEM_S3_SECRET_ACCESS_KEY || "").trim());
  const rawInterval = Number.parseInt(env.PI_WEB_MEM_SYNC_INTERVAL_MS || "", 10);
  const intervalMs = Number.isFinite(rawInterval) && rawInterval >= 10_000 ? rawInterval : 120_000;
  return {
    configured: !!(endpoint && buckets.length),
    endpoint,
    buckets,
    region,
    host,
    home,
    hasCredentials,
    intervalMs,
  };
}

/** Write/update the read-only `sync.pull` block in $MEM_HOME/config.json without storing secrets on disk. */
export function ensureMemSyncConfig(cfg) {
  if (!cfg?.configured) return false;
  fs.mkdirSync(cfg.home, { recursive: true });
  const file = path.join(cfg.home, "config.json");
  let existing = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) existing = parsed;
  } catch { /* start fresh */ }
  const next = {
    ...existing,
    sync: {
      host: cfg.host,
      endpoint: cfg.endpoint,
      region: cfg.region,
      pull: cfg.buckets,
    },
  };
  const body = `${JSON.stringify(next, null, 2)}\n`;
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return true;
}

export function createMemSyncer({
  env = process.env,
  mem = createMemRunner(),
  hasMem = () => memInstalled(),
  log = msg => console.error(msg),
} = {}) {
  const cfg = memSyncConfigFromEnv(env);
  let timer = null;
  let inFlight = null;
  let lastSyncAt = null;
  let lastError = null;
  let everStarted = false;

  async function pullOnce() {
    if (!cfg.configured || !cfg.hasCredentials || !hasMem()) return { skipped: true };
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        ensureMemSyncConfig(cfg);
        const timeoutMs = lastSyncAt ? 60_000 : 180_000;
        const res = await mem.run(["sync", "pull", "--json"], { timeoutMs });
        if (!res.available) {
          lastError = "mem binary not found";
          return { ok: false, error: lastError };
        }
        lastSyncAt = new Date().toISOString();
        lastError = null;
        return { ok: true, data: res.data };
      } catch (error) {
        lastError = String(error?.message || error);
        log(`pi-web: mem sync pull failed: ${lastError}`);
        return { ok: false, error: lastError };
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  function start() {
    if (everStarted || !cfg.configured || !cfg.hasCredentials || !hasMem()) return;
    everStarted = true;
    void pullOnce();
    timer = setInterval(() => { void pullOnce(); }, cfg.intervalMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  function status() {
    if (!hasMem()) {
      return { state: "off", status: "Not on this server", detail: "The mem CLI and its database are not installed where pi-web runs." };
    }
    if (!cfg.configured) {
      return { state: "ok", status: "Installed", detail: "Read from the mem CLI on this server." };
    }
    if (!cfg.hasCredentials) {
      return {
        state: "warn",
        status: "Needs S3 secret",
        detail: "Create secret pi-web-mem-s3 (MEM_S3_ACCESS_KEY_ID, MEM_S3_SECRET_ACCESS_KEY) in the pi-web namespace to sync mem.",
      };
    }
    const target = `${cfg.buckets.join(", ")} from ${cfg.endpoint}`;
    if (lastError) return { state: "warn", status: "Sync failed", detail: `${lastError} (${target}).` };
    if (inFlight && !lastSyncAt) return { state: "ok", status: "Syncing…", detail: `Pulling ${target}.` };
    if (lastSyncAt) return { state: "ok", status: "Synced", detail: `Last pulled ${lastSyncAt} (${target}).` };
    return { state: "ok", status: "Configured", detail: `Ready to pull ${target}.` };
  }

  return { config: cfg, pullOnce, start, stop, status };
}

export function register(api, { mem = createMemRunner() } = {}) {
  api.get("/mem/briefs", async c => {
    const limitRaw = Number.parseInt(c.req.query("limit") || "25", 10);
    const limit = Number.isFinite(limitRaw) && limitRaw >= 1 && limitRaw <= 100 ? limitRaw : 25;
    const args = ["brief", "--limit", String(limit), "--json"];
    const repo = String(c.req.query("repo") || "").trim();
    if (repo && REPO_RE.test(repo)) args.push("--repo", repo);
    try {
      const res = await mem.run(args);
      if (!res.available) return c.json({ configured: false, sessions: [] });
      const sessions = Array.isArray(res.data?.recent_sessions)
        ? res.data.recent_sessions
        : Array.isArray(res.data?.sessions) ? res.data.sessions : [];
      return c.json({ configured: true, sessions });
    } catch (error) {
      return c.json({ configured: true, sessions: [], error: error.message || "mem_failed" }, 502);
    }
  });

  api.get("/mem/briefs/:sessionId", async c => {
    const sessionId = c.req.param("sessionId");
    if (!SESSION_ID_RE.test(sessionId)) return c.json({ error: "invalid_session_id" }, 400);
    try {
      const res = await mem.run(["brief", sessionId, "--json"]);
      if (!res.available) return c.json({ configured: false, brief: null }, 503);
      return c.json({ configured: true, brief: res.data });
    } catch (error) {
      return c.json({ configured: true, brief: null, error: error.message || "mem_failed" }, 502);
    }
  });

  api.get("/mem/search", async c => {
    const q = String(c.req.query("q") || "").trim();
    if (!q) return c.json({ configured: true, results: [] });
    if (q.length > 300) return c.json({ error: "query_too_long" }, 400);
    const modeRaw = String(c.req.query("mode") || "fts").trim();
    const mode = SEARCH_MODES.has(modeRaw) ? modeRaw : "fts";
    const limitRaw = Number.parseInt(c.req.query("limit") || "20", 10);
    const limit = Number.isFinite(limitRaw) && limitRaw >= 1 && limitRaw <= 50 ? limitRaw : 20;
    const args = ["search", "--mode", mode, "--limit", String(limit), "--json"];
    const repo = String(c.req.query("repo") || "").trim();
    if (repo && REPO_RE.test(repo)) args.push("--repo", repo);
    args.push("--", q); // after "--", so a query that starts with "-" is never read as a flag
    try {
      const res = await mem.run(args, { timeoutMs: 12_000 });
      if (!res.available) return c.json({ configured: false, results: [] });
      const results = Array.isArray(res.data)
        ? res.data
        : Array.isArray(res.data?.results) ? res.data.results : [];
      return c.json({ configured: true, results });
    } catch (error) {
      return c.json({ configured: true, results: [], error: error.message || "mem_failed" }, 502);
    }
  });

  api.get("/mem/turns/:turnId", async c => {
    const turnId = c.req.param("turnId");
    if (!TURN_ID_RE.test(turnId)) return c.json({ error: "invalid_turn_id" }, 400);
    try {
      const res = await mem.run(["show", turnId, "--json"]);
      if (!res.available) return c.json({ configured: false, turns: [] }, 503);
      const turns = Array.isArray(res.data) ? res.data : (res.data ? [res.data] : []);
      return c.json({ configured: true, turns });
    } catch (error) {
      return c.json({ configured: true, turns: [], error: error.message || "mem_failed" }, 502);
    }
  });
}
