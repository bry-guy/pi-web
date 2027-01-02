import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, watchFile, writeFileSync } from "node:fs";
import os from "node:os";
import { Hono } from "hono";
import { etag } from "hono/etag";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureHome, exportSyncEnvironment, loadConfig } from "./config.js";
import { ensureProjectFolder } from "./pi-projects.js";
import { hub } from "./events.js";
import { sandboxModelAuthFor, sandboxPlaceholders } from "./sandbox-models.js";
import { buildApi } from "./routes.js";
import { createMemSyncer } from "./routes/mem.js";
import { createSupervisor } from "./supervisor/index.js";
import { publicError } from "./pi-configuration.js";
import { writeLog } from "./logging.js";
import { BUILD_ID } from "./version.js";

function detectSandboxModelProviders(env) {
  const found = Object.keys(sandboxPlaceholders(env));
  // An Anthropic-only sandbox whose placeholder file is not written yet.
  return found.length || !env.PI_ANTHROPIC_PLACEHOLDER_FILE ? found : ["anthropic"];
}

// Workers borrow web's model logins from a read-only secret file. Pi locks a file beside auth.json (following links),
// so workers get a writable copy, refreshed whenever web republishes the secret.
export function copyModelAuth(env = process.env, { watch = true } = {}) {
  const target = env.PI_WEB_MODEL_AUTH_FILE;
  const dir = env.PI_CODING_AGENT_DIR;
  if ((env.PI_MODEL_PLACEHOLDERS_FILE || env.PI_ANTHROPIC_PLACEHOLDER_FILE) && dir) {
    const file = path.join(dir, "auth.json");
    const writeSandboxAuth = () => {
      try {
        mkdirSync(dir, { recursive: true });
        const providers = detectSandboxModelProviders(env);
        writeFileSync(`${file}.tmp`, JSON.stringify(sandboxModelAuthFor(providers), null, 2), { mode: 0o600 });
        renameSync(`${file}.tmp`, file); // replaces a link without writing through it
      } catch (error) { console.error(`pi-web: could not write sandbox model auth: ${error.message}`); }
    };
    writeSandboxAuth();
    if (watch && env.PI_MODEL_PLACEHOLDERS_FILE) watchFile(env.PI_MODEL_PLACEHOLDERS_FILE, { interval: 5_000 }, writeSandboxAuth).unref();
    return;
  }
  if (!target || !dir) return;
  const file = path.join(dir, "auth.json");
  const copy = () => {
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(`${file}.tmp`, readFileSync(target), { mode: 0o600 });
      renameSync(`${file}.tmp`, file); // replaces an older link without writing through it
    } catch (error) { console.error(`pi-web: could not copy the shared model login: ${error.message}`); }
  };
  copy();
  if (watch) watchFile(target, { interval: 5_000 }, copy).unref();
}

// Pi compiles extensions with jiti into os.tmpdir()/jiti, which a restarted
// container loses (~9s of recompiling). Point it at the persistent cache dir.
// TMPDIR itself stays put: the agent's scratch files belong in /tmp.
export function linkJitiCache(env = process.env, tmp = os.tmpdir()) {
  const target = path.join(env.XDG_CACHE_HOME || path.join(env.HOME || os.homedir(), ".cache"), "pi-web", "jiti");
  const link = path.join(tmp, "jiti");
  try {
    try { if (readlinkSync(link) === target) return; } catch (e) { if (e.code === "EINVAL" && lstatSync(link).isDirectory()) rmSync(link, { recursive: true, force: true }); }
    mkdirSync(target, { recursive: true });
    rmSync(link, { force: true });
    symlinkSync(target, link);
  } catch (error) { console.error(`pi-web: could not persist the extension cache: ${error.message}`); }
}

const here = path.dirname(fileURLToPath(import.meta.url));
const UI_ONLY_CONFIG = Object.freeze({
  preview: true,
  productionData: true,
  apiBasePath: "/api",
  label: "Preview UI · production data",
});
const DEFAULT_PRESTART_TIMEOUT_MS = 120_000;

function prestartFailure(message) {
  return Object.assign(new Error(message), { code: "prestart_failed" });
}

function prestartTimeout() {
  const raw = process.env.PI_WEB_PRESTART_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_PRESTART_TIMEOUT_MS;
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw prestartFailure("PI_WEB_PRESTART_TIMEOUT_MS must be a positive integer.");
  }
  return value;
}

export function runPrestartCommand() {
  const command = process.env.PI_WEB_PRESTART_COMMAND;
  if (typeof command !== "string" || !command.trim()) return;
  const timeout = prestartTimeout();
  console.log(`pi-web: running prestart command (+${Math.round(performance.now())}ms)`);
  try {
    execFileSync("/bin/sh", ["-c", command], {
      stdio: ["ignore", "inherit", "inherit"],
      timeout,
      killSignal: "SIGTERM",
    });
  } catch (error) {
    const detail = error?.code === "ETIMEDOUT"
      ? `timed out after ${timeout}ms`
      : typeof error?.status === "number"
        ? `exited with status ${error.status}`
        : error?.signal
          ? `was terminated by ${error.signal}`
          : "failed";
    throw prestartFailure(`Prestart command ${detail}.`);
  }
  console.log(`pi-web: prestart command completed (+${Math.round(performance.now())}ms)`);
}

function uiOnlyEnabled() {
  return ["1", "true", "yes", "on"].includes(String(process.env.PI_WEB_UI_ONLY || "").trim().toLowerCase());
}

function addStaticRoutes(app, { uiOnly }) {
  app.get("/ui-health", c => {
    c.header("cache-control", "no-store");
    return c.json({ ok: true, mode: uiOnly ? "ui-only" : "full", buildId: BUILD_ID });
  });
  app.get("/ui-config.json", c => {
    c.header("cache-control", "no-store");
    return c.json(uiOnly ? UI_ONLY_CONFIG : { ...UI_ONLY_CONFIG, preview: false, productionData: false, label: null });
  });
  // PWA clients must always revalidate the shell and service worker after a
  // rollout. Weak ETags allow 304 responses through reverse-proxy compression
  // without pinning an older UI or worker in Safari.
  const staticEtag = etag({ weak: true });
  app.use("/*", async (c, next) => {
    if (c.req.path.startsWith("/api/") || c.req.path === "/ui-health" || c.req.path === "/ui-config.json") {
      return next();
    }
    c.header("cache-control", "no-cache");
    return staticEtag(c, next);
  });
  const root = path.join(here, "..");
  // Expose only the two browser assets needed for rich, sanitized Markdown;
  // do not make node_modules generally web-accessible.
  app.get("/vendor/marked.umd.js", serveStatic({ root, path: "node_modules/marked/lib/marked.umd.js" }));
  app.get("/vendor/dompurify.min.js", serveStatic({ root, path: "node_modules/dompurify/dist/purify.min.js" }));
  // The page carries the build it came from and loads CSS/JS under a build-scoped
  // prefix so browsers (especially Safari's ES module and service-worker caches)
  // can never mix CSS and JS modules from different deploys.
  const safeBuild = BUILD_ID.replace(/[^\w.-]/g, "") || "dev";
  const assetPrefix = `./v/${safeBuild}/`;
  const page = readFileSync(path.join(root, "public/index.html"), "utf8")
    .replace('<meta name="pi-build" content="">', () => `<meta name="pi-build" content="${safeBuild}">`)
    .replace('href="./app.css"', () => `href="${assetPrefix}app.css"`)
    .replaceAll('href="./js/', () => `href="${assetPrefix}js/`)
    .replace('src="./js/main.js"', () => `src="${assetPrefix}js/main.js"`);
  const sw = readFileSync(path.join(root, "public/sw.js"), "utf8")
    .replace(/const CACHE_NAME = "[^"]+";/, () => `const CACHE_NAME = "pi-web-shell-${safeBuild}";`)
    .replace('"./app.css"', () => `"${assetPrefix}app.css"`)
    .replaceAll('"./js/', () => `"${assetPrefix}js/`);
  app.get("/", c => c.html(page));
  app.get("/index.html", c => c.html(page));
  app.get("/sw.js", c => {
    c.header("content-type", "text/javascript; charset=utf-8");
    return c.body(sw);
  });
  const versionPrefix = `/v/${safeBuild}`;
  app.use(`${versionPrefix}/*`, serveStatic({
    root: path.join(root, "public"),
    rewriteRequestPath: p => p.slice(versionPrefix.length) || "/",
  }));
  app.use("/*", serveStatic({ root: path.join(root, "public") }));
}

export function createApp({ uiOnly = uiOnlyEnabled() } = {}) {
  const app = new Hono();
  let sup = null;
  let attach = null;
  app.onError((error, c) => {
    const requestId = c.get("requestId") || randomUUID();
    const stack = publicError(error instanceof Error ? error.stack : String(error));
    const details = { requestId, method: c.req.method, path: c.req.path, stack };
    writeLog("error", "Request failed", { source: "request", ...details });
    console.error("pi-web request failed", details);
    c.header("x-request-id", requestId);
    const code = typeof error?.code === "string" ? error.code : "";
    const status = Number(error?.status);
    if (status >= 400 && status < 500 && ["session_busy", "session_streaming", "session_compacting", "sync_open_failed", "sync_detached", "workspace_mismatch", "workspace_required"].includes(code)) {
      return c.json({ error: code, ...(error.message ? { message: error.message } : {}), ...(error.details ? { details: error.details } : {}) }, status);
    }
    return c.json({ error: "internal_error", requestId }, 500);
  });
  if (!uiOnly) {
    ensureHome();
    copyModelAuth();
    if ((process.env.PI_WEB_MODE || "real") !== "mock") linkJitiCache();
    sup = createSupervisor(hub);
    const realMode = (process.env.PI_WEB_MODE || "real") !== "mock";
    // Mock mode has no SDK sessions, so no extension UI to bind.
    const extensionUi = realMode ? sup.extensionUi : null;
    if (realMode) exportSyncEnvironment();
    app.use("/api/*", async (c, next) => {
      const requestId = randomUUID();
      c.set("requestId", requestId);
      c.header("x-request-id", requestId);
      await next();
    });
    const memSync = realMode ? createMemSyncer() : null;
    if (memSync) memSync.start();
    const api = buildApi(sup, { extensionUi, memSync });
    attach = api.attach || null;
    app.route("/api", api);
  }
  addStaticRoutes(app, { uiOnly });
  return { app, sup, attach };
}

export function startServer(port, options = {}) {
  runPrestartCommand();
  // A project worker fetches its project folder in the background; /api/state lists its repositories once they land.
  if (!(options.uiOnly ?? uiOnlyEnabled())) ensureProjectFolder().catch(error => console.error(`pi-projects: could not prepare ${process.env.PI_WEB_PROJECT}: ${error.message}`));
  const uiOnly = options.uiOnly ?? uiOnlyEnabled();
  const cfg = uiOnly ? null : loadConfig();
  // Git is observed live; startup must not prune worktrees or inspect/mutate
  // application-owned transfer stashes.
  const { app, sup, attach } = createApp({ ...options, uiOnly });
  const server = serve({ fetch: app.fetch, port: port ?? Number(process.env.PORT || cfg?.port || 3141) });
  return { server, app, sup, attach };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { server, sup, attach } = startServer();
  const shutdown = (signal) => {
    attach?.closeAll("sleeping");
    server.close?.();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
  server.once("listening", () => {
    const repo = loadConfig().projects[0]?.repoPath;
    if (sup?.prewarm) setTimeout(() => void sup.prewarm(repo || process.cwd()), 0);
  });
  server.on("error", (e) => {
    if (e.code === "EADDRINUSE") {
      console.error(`pi-web-ui: port ${e.port} is already in use (another instance running?). Set PORT to change it.`);
      process.exit(1);
    }
    throw e;
  });
  const announce = () => {
    const addr = server.address();
    if (addr) console.log(`pi-web-ui (${process.env.PI_WEB_MODE || "real"} mode) → http://localhost:${addr.port} (+${Math.round(performance.now())}ms)`);
  };
  if (server.listening) announce();
  else server.on("listening", announce);
}
