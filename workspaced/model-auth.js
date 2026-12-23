import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const WORKSPACED_REFRESH_PLACEHOLDER = "refreshed-by-workspaced";
export const PLACEHOLDER_REFRESH_TOKENS = new Set(["refreshed-by-pi-web", WORKSPACED_REFRESH_PLACEHOLDER]);
export const DEFAULT_REFRESH_INTERVAL_MS = 5 * 60_000;
export const DEFAULT_MIN_VALIDITY_MS = 30 * 60_000;

export function isPlaceholderRefreshToken(token) {
  return typeof token === "string" && PLACEHOLDER_REFRESH_TOKENS.has(token);
}

export function hasRealOAuthRefresh(auth) {
  if (!auth || typeof auth !== "object" || Array.isArray(auth)) return false;
  return Object.values(auth).some(entry =>
    entry?.type === "oauth" && typeof entry.refresh === "string" && entry.refresh && !isPlaceholderRefreshToken(entry.refresh),
  );
}

export function stripRefreshTokens(auth, placeholder = WORKSPACED_REFRESH_PLACEHOLDER) {
  if (!auth || typeof auth !== "object" || Array.isArray(auth)) return {};
  const copy = structuredClone(auth);
  for (const entry of Object.values(copy)) {
    if (entry?.type === "oauth" && typeof entry.refresh === "string") {
      entry.refresh = placeholder;
    }
  }
  return copy;
}

export function mergeAuthSeed(existing, incoming, { additive = false } = {}) {
  const prev = existing && typeof existing === "object" && !Array.isArray(existing) ? existing : {};
  const next = incoming && typeof incoming === "object" && !Array.isArray(incoming) ? incoming : {};
  const merged = additive ? structuredClone(prev) : {};
  for (const [providerId, entry] of Object.entries(next)) {
    const incomingIsPlaceholder = entry?.type === "oauth" && isPlaceholderRefreshToken(entry.refresh);
    const existingEntry = prev[providerId];
    const existingHasRealRefresh = existingEntry?.type === "oauth"
      && typeof existingEntry.refresh === "string"
      && existingEntry.refresh
      && !isPlaceholderRefreshToken(existingEntry.refresh);
    if (incomingIsPlaceholder && existingHasRealRefresh) {
      merged[providerId] = structuredClone(existingEntry);
    } else {
      merged[providerId] = structuredClone(entry);
    }
  }
  return merged;
}

function parseAuthObject(raw) {
  let parsed;
  try { parsed = JSON.parse(raw); } catch { parsed = null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return parsed;
}

function writePrivateAtomic(filePath, content) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(`${filePath}.tmp`, content, { mode: 0o600 });
  renameSync(`${filePath}.tmp`, filePath);
}

async function defaultRuntimeFactory(authPath) {
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  return ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
}

export function createModelAuthManager({
  ownOAuth = false,
  storage = null,
  publish,
  refreshIntervalMs = DEFAULT_REFRESH_INTERVAL_MS,
  minValidityMs = DEFAULT_MIN_VALIDITY_MS,
  authFilePath = path.join(tmpdir(), `pi-workspaced-auth-${process.pid}.json`),
  runtimeFactory = defaultRuntimeFactory,
  persistRetries = 3,
  retryDelayMs = 250,
  now = Date.now,
  log = console.log,
}) {
  let rawAuth = null;
  let loadedFromStorage = false;
  let lastPublished = null;
  let lastRefreshAt = null;
  let lastError = null;
  let dirtyPersist = false;
  let timer = null;
  let queue = Promise.resolve();

  const serial = fn => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  };

  async function persistRaw(authObj) {
    if (!storage?.write) return true;
    const serialized = JSON.stringify(authObj, null, 2);
    let err = null;
    for (let attempt = 1; attempt <= Math.max(1, persistRetries); attempt++) {
      try {
        await storage.write(serialized);
        dirtyPersist = false;
        return true;
      } catch (e) {
        err = e;
        if (attempt < persistRetries && retryDelayMs > 0) {
          await new Promise(r => setTimeout(r, retryDelayMs * attempt));
        }
      }
    }
    dirtyPersist = true;
    lastError = `persist failed: ${err?.message || err}`;
    log(`workspaced: could not persist model OAuth source: ${err?.message || err}`);
    return false;
  }

  async function loadOnce() {
    if (loadedFromStorage || !storage?.read) return true;
    try {
      const saved = await storage.read();
      loadedFromStorage = true;
      if (saved) {
        const parsed = parseAuthObject(saved);
        if (parsed) rawAuth = parsed;
      }
      return true;
    } catch (e) {
      lastError = `load failed: ${e?.message || e}`;
      log(`workspaced: could not read persisted model OAuth source: ${e?.message || e}`);
      return false;
    }
  }

  function expiringProviders(authObj) {
    const cutoff = now() + minValidityMs;
    const list = [];
    for (const [providerId, entry] of Object.entries(authObj || {})) {
      if (entry?.type !== "oauth") continue;
      if (typeof entry.refresh !== "string" || !entry.refresh || isPlaceholderRefreshToken(entry.refresh)) continue;
      if (typeof entry.access !== "string" || !entry.access || !(entry.expires > cutoff)) {
        list.push(providerId);
      }
    }
    return list;
  }

  async function refreshAndPublish() {
    if (!loadedFromStorage && storage?.read) {
      await loadOnce();
    }
    if (!rawAuth) return;
    if (dirtyPersist) {
      await persistRaw(rawAuth);
    }
    const due = expiringProviders(rawAuth);
    if (due.length > 0) {
      try {
        writePrivateAtomic(authFilePath, JSON.stringify(rawAuth, null, 2));
        const runtime = await runtimeFactory(authFilePath);
        for (const providerId of due) {
          try {
            await runtime.getAuth(providerId, { minOAuthValidityMs: minValidityMs });
          } catch (e) {
            lastError = `${providerId}: ${e?.message || e}`;
            log(`workspaced: OAuth refresh skipped/failed for ${providerId}: ${e?.message || e}`);
          }
        }
        const updated = parseAuthObject(readFileSync(authFilePath, "utf8"));
        if (updated) {
          const merged = { ...rawAuth };
          for (const [providerId, entry] of Object.entries(updated)) {
            merged[providerId] = entry;
          }
          const changed = JSON.stringify(merged) !== JSON.stringify(rawAuth);
          rawAuth = merged;
          if (changed) {
            lastRefreshAt = new Date(now()).toISOString();
            lastError = null;
            await persistRaw(rawAuth);
          }
        }
      } catch (e) {
        lastError = e?.message || String(e);
        log(`workspaced: OAuth refresh cycle failed: ${lastError}`);
      } finally {
        rmSync(authFilePath, { force: true });
      }
    }

    const stripped = JSON.stringify(stripRefreshTokens(rawAuth), null, 2);
    if (stripped !== lastPublished) {
      await publish(stripped);
      lastPublished = stripped;
    }
  }

  async function init() {
    if (!ownOAuth) return;
    await serial(async () => {
      await loadOnce();
      if (rawAuth) await refreshAndPublish();
    });
    if (refreshIntervalMs > 0) {
      timer = setInterval(() => {
        serial(() => refreshAndPublish()).catch(e => {
          lastError = e?.message || String(e);
          log(`workspaced: OAuth refresh tick error: ${lastError}`);
        });
      }, refreshIntervalMs);
      timer.unref?.();
    }
  }

  async function put(content, { merge = false } = {}) {
    const incoming = parseAuthObject(content);
    if (!incoming) throw Object.assign(new Error("invalid_model_auth"), { status: 400, code: "invalid_model_auth" });
    if (!ownOAuth) {
      await publish(content);
      return { ok: true, owned: false };
    }
    return serial(async () => {
      const loaded = await loadOnce();
      if (!loaded && (merge || !hasRealOAuthRefresh(incoming))) {
        throw Object.assign(new Error("could not read persisted model OAuth source"), { status: 502, code: "model_auth_read_failed" });
      }
      const merged = mergeAuthSeed(rawAuth, incoming, { additive: merge });
      const saved = await persistRaw(merged);
      if (!saved) {
        throw Object.assign(new Error("could not persist model OAuth source"), { status: 502, code: "model_auth_persist_failed" });
      }
      rawAuth = merged;
      await refreshAndPublish();
      return { ok: true, owned: true };
    });
  }

  async function refreshNow() {
    if (!ownOAuth) return;
    await serial(async () => {
      await loadOnce();
      await refreshAndPublish();
    });
  }

  function status() {
    const providers = Object.entries(rawAuth || {}).map(([id, entry]) => ({
      id,
      type: typeof entry?.type === "string" ? entry.type : "unknown",
      expires: typeof entry?.expires === "number" ? entry.expires : null,
      hasRefresh: Boolean(entry?.type === "oauth" && typeof entry.refresh === "string" && entry.refresh && !isPlaceholderRefreshToken(entry.refresh)),
    }));
    return {
      owned: Boolean(ownOAuth),
      dirtyPersist,
      lastRefreshAt,
      lastError,
      providers,
    };
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { init, put, refreshNow, status, stop };
}
