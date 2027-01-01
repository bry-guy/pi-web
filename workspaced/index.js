import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { createLifecycle, PASSIVE, upstreamFetch, upstreamOf } from "./lifecycle.js";
import { CHATS_WORKSPACE, validName } from "./manifests.js";
import { grantAllows, parseGrants, resolveGrant, withGrantCheck } from "./grants.js";
import { createPrimesLoader, mergeGrants } from "./primes.js";
import { createAgentGrantsLoader, loadClusterServiceUrls, mergeAgentGrants } from "./agent-grants.js";
import { createModelAuthManager } from "./model-auth.js";
import { followWorkspaceImage } from "./image-ref.js";
import { openshellConfig, openshellProvider, withOpenShell } from "./openshell.js";
import { createPrimeDeliverer, createWorkerDms } from "./dm.js";
import { createPrimeDmHub } from "./prime-dm.js";
import { callerAllows, createCallers, isFullCaller } from "./callers.js";

// Hop-by-hop and length/encoding headers; fetch() re-frames bodies itself.
const DROP_HEADERS = ["connection", "keep-alive", "transfer-encoding", "upgrade", "host", "content-length", "content-encoding", "authorization"];

// workspaced: manages codeless chats, primes, and OpenShell role sandboxes,
// holds grants, and routes API traffic to each workspace's worker.
// auth "network" means a NetworkPolicy admits only web; otherwise a bearer token.
export function createWorkspaced({ provider, grants = parseGrants(""), primes = null, modelAuth = null, token, auth = "token", fetchImpl = upstreamFetch, lifecycle = createLifecycle({ provider, fetchImpl, idleMs: 0 }), callers = null, callersDir = "", roleGrants = null, primeGrants = null, log = console.log }) {
  if (auth !== "network" && !token && !callers && !callersDir) throw new Error("WORKSPACED_TOKEN is required unless WORKSPACED_AUTH=network");
  const currentGrants = () => (typeof grants === "function" ? grants() : grants);
  const currentRoleGrants = () => (typeof roleGrants === "function" ? roleGrants() : roleGrants) || {};
  const currentPrimeGrants = () => (typeof primeGrants === "function" ? primeGrants() : primeGrants) || {};
  const authCallers = auth === "network" ? null : callers ?? createCallers({ dir: callersDir, legacyToken: token || "", log });
  const app = new Hono();
  const named = handler => async c => {
    const name = c.req.param("name");
    return validName(name) ? handler(c, name) : c.json({ error: "invalid_name" }, 400);
  };

  function classifyGrant(name) {
    if (!name) return { kind: "other", grant: null };
    const role = currentRoleGrants()[name];
    if (role?.role) return { kind: "role", grant: role };
    const prime = currentPrimeGrants()[name];
    if (prime && !prime.role) return { kind: "prime", grant: prime };
    return { kind: "other", grant: currentGrants()[name] || null };
  }

  function primeRoleAllowed(primeHeader, grantName, { workspace = null, project = null } = {}) {
    if (!primeHeader) return { ok: false, message: "role sandboxes require the x-pi-prime header" };
    const loaded = primes?.get?.() || { primes: {} };
    const prime = loaded.primes?.[primeHeader];
    if (!prime) return { ok: false, message: "unknown prime" };
    const classified = classifyGrant(grantName);
    if (classified.kind !== "role" || !classified.grant?.role) return { ok: false, message: "not a role sandbox" };
    if (!Array.isArray(prime.roles) || !prime.roles.includes(classified.grant.role)) return { ok: false, message: "role is not listed for this prime" };
    const expectedRepo = `project:${primeHeader}-${grantName}`;
    if (workspace) {
      if (workspace.repository !== expectedRepo) return { ok: false, message: "workspace does not belong to this prime" };
    } else if (project) {
      if (project !== `${primeHeader}-${grantName}`) return { ok: false, message: "role workspace does not belong to this prime" };
      if (Array.isArray(classified.grant.repos) && !classified.grant.repos.includes(`project:${project}`)) return { ok: false, message: "role is not granted to this project" };
    }
    return { ok: true };
  }

  function parseRoute(method, path, purge) {
    if (path === "/v1/workspaces" && method === "GET") return { action: "read" };
    if (path === "/v1/grants" && method === "GET") return { action: "read" };
    if (path === "/v1/primes" && method === "GET") return { action: "read" };
    if (path === "/v1/model-auth/status" && method === "GET") return { action: "read" };
    if (path === "/v1/workspaces" && method === "POST") return { action: "create" };
    if (path === "/v1/model-auth" && (method === "PUT" || method === "PATCH")) return { action: "model-auth" };
    const match = /^\/v1\/workspaces\/([^/]+)(\/.*)?$/.exec(path);
    if (!match) return { action: "unknown" };
    let name;
    try { name = decodeURIComponent(match[1]); } catch { return { action: "unknown" }; }
    const rest = match[2] || "";
    if (!rest) {
      if (method === "DELETE") return { action: purge ? "purge" : "delete", workspaceName: name };
      return { action: "unknown", workspaceName: name };
    }
    const routes = [
      ["/wake", "POST", "wake"], ["/restart", "POST", "restart"], ["/reset", "POST", "reset"],
      ["/reload", "POST", "reload"], ["/sleep", "POST", "sleep"], ["/pin", "PUT", "pin"],
      ["/consolidate", "POST", "consolidate"], ["/grant", "PUT", "grant"],
    ];
    for (const [suffix, routeMethod, action] of routes) {
      if (rest === suffix && method === routeMethod) return { action, workspaceName: name };
    }
    if (rest === "/api" || rest.startsWith("/api/")) return { action: "api", workspaceName: name, rest };
    return { action: "unknown", workspaceName: name };
  }

  function shouldLog(route, method, status) {
    if (status === 403) return true;
    if (route.action === "read" || route.action === "unknown") return false;
    if (route.action === "api") {
      if (["GET", "HEAD", "OPTIONS"].includes(method)) return false;
      if (route.rest && PASSIVE.test(route.rest)) return false;
    }
    return true;
  }

  app.get("/healthz", c => c.json({ ok: true }));
  app.use("/v1/*", async (c, next) => {
    const caller = auth === "network" ? "local" : authCallers.identify(c.req.header("authorization"))?.name || null;
    if (!caller) return c.json({ error: "unauthorized" }, 401);
    const route = parseRoute(c.req.method, c.req.path, c.req.query("purge") === "1");
    const prime = String(c.req.header("x-pi-prime") || "").trim() || null;
    let workspaceName = route.workspaceName || null;
    let grantName = null;
    let kind = "other";
    if (route.action === "create") {
      const body = await c.req.raw.clone().json().catch(() => null);
      if (body?.chats === true) {
        workspaceName = CHATS_WORKSPACE;
        grantName = "default";
      } else {
        workspaceName = typeof body?.project === "string" ? body.project.trim() || null : null;
        grantName = typeof body?.grant === "string" && body.grant.trim() ? body.grant.trim() : "default";
        kind = classifyGrant(grantName).kind;
      }
    }
    if (!isFullCaller(caller)) {
      let allowed = false;
      let message = "";
      if (route.action === "read") {
        allowed = true;
      } else if (route.action === "unknown") {
        message = "unknown route";
      } else if (route.action === "create") {
        allowed = callerAllows(caller, "create", kind);
        if (allowed && caller === "prime-runner" && kind === "role") {
          const check = primeRoleAllowed(prime, grantName, { project: workspaceName });
          allowed = check.ok;
          message = check.message || "";
        } else if (allowed && caller === "prime-runner" && kind === "prime") {
          const grant = classifyGrant(grantName).grant;
          if (!grant || workspaceName !== grant.name) { allowed = false; message = "prime workspace name does not match its grant"; }
        }
        if (!allowed && !message) message = `caller may not create a ${kind} sandbox`;
      } else if (["wake", "sleep", "restart", "reload", "consolidate", "api", "delete", "purge"].includes(route.action)) {
        let workspace = null;
        if (workspaceName) {
          const list = await provider.list().catch(() => null);
          workspace = list?.find?.(w => w.name === workspaceName) || null;
        }
        if (!workspace) {
          message = "workspace not found or not allowed";
        } else {
          grantName = workspace.grant || "default";
          const classified = classifyGrant(grantName);
          kind = classified.kind;
          allowed = callerAllows(caller, route.action, kind);
          if (allowed && caller === "prime-runner" && kind === "role") {
            const check = primeRoleAllowed(prime, grantName, { workspace });
            allowed = check.ok;
            message = check.message || "";
          }
          if (!allowed && !message) message = `caller may not ${route.action} a ${kind} sandbox`;
        }
      } else {
        message = `caller may not ${route.action}`;
      }
      if (!allowed) {
        log(JSON.stringify({ event: "workspaced.request", caller, prime, action: route.action, workspace: workspaceName, grant: grantName, status: 403 }));
        return c.json({ error: "caller_not_allowed", message: message || `caller ${caller} is not allowed` }, 403);
      }
    } else if (route.workspaceName && route.action !== "read" && route.action !== "create") {
      const list = await provider.list().catch(() => []);
      const workspace = list.find?.(w => w.name === workspaceName);
      if (workspace?.grant) grantName = workspace.grant;
    }
    await next();
    const status = c.res?.status ?? 500;
    if (shouldLog(route, c.req.method, status)) {
      log(JSON.stringify({ event: "workspaced.request", caller, prime, action: route.action, workspace: workspaceName, grant: grantName, status }));
    }
  });

  app.get("/v1/workspaces", async c => {
    const list = await provider.list();
    if (c.req.query("detail") !== "1") return c.json({ workspaces: list });
    const usage = await provider.usage?.() ?? null;
    const workspaces = await Promise.all(list.map(async w => ({
      ...w, lastUsed: lifecycle.lastUsedAt(w.name), busy: await lifecycle.busy(w.name), usage: usage?.[w.name] ?? null,
    })));
    return c.json({ workspaces, usageAvailable: usage !== null });
  });

  // Grant shapes, optionally only those a repository may use (the add-project picker).
  app.get("/v1/grants", c => {
    const repository = c.req.query("repository");
    const shown = Object.values(currentGrants()).filter(g => !repository || grantAllows(g, repository));
    return c.json({ grants: shown });
  });

  app.get("/v1/primes", c => {
    const loaded = primes?.get?.() || { primes: {}, error: null };
    return c.json({ primes: Object.values(loaded.primes), ...(loaded.error ? { error: loaded.error } : {}) });
  });

  app.post("/v1/workspaces", async c => {
    const body = await c.req.json().catch(() => null);
    // The chats worker holds plain codeless chats and only uses a grant any project may use.
    if (body?.chats === true) {
      const grant = resolveGrant(currentGrants(), body.grant, null);
      await lifecycle.makeRoom(CHATS_WORKSPACE, 1).catch(() => {});
      await provider.create({ name: CHATS_WORKSPACE, repository: null, grant });
      return c.json({ name: CHATS_WORKSPACE }, 201);
    }
    // Interactive per-repo and non-OpenShell dev project workers are retired; only OpenShell
    // prime and role sandboxes may be created here (interactive dev runs on tau/laptop via remote control).
    const project = typeof body?.project === "string" ? body.project.trim() : "";
    if (!project) {
      return c.json({
        error: "interactive_project_workers_retired",
        message: "Interactive repository workers are retired; use a remote machine or an OpenShell prime/role grant.",
      }, 400);
    }
    if (!validName(project)) return c.json({ error: "invalid_project" }, 400);
    const repository = `project:${project}`;
    const grant = resolveGrant(currentGrants(), body.grant, repository);
    if (grant.provider !== "openshell") {
      return c.json({
        error: "interactive_project_workers_retired",
        message: "Interactive dev project workers are retired; use a remote machine or an OpenShell prime/role grant.",
      }, 400);
    }
    await lifecycle.makeRoom(project, 1).catch(() => {}); // best effort; never blocks adding a sandbox
    await provider.create({ name: project, repository, grant });
    return c.json({ name: project }, 201);
  });

  app.delete("/v1/workspaces/:name", async c => {
    const name = c.req.param("name");
    if (!validName(name)) return c.json({ error: "invalid_name" }, 400);
    await provider.remove(name, { purge: c.req.query("purge") === "1" });
    return c.json({ ok: true });
  });

  app.post("/v1/workspaces/:name/wake", named(async (c, name) => {
    lifecycle.touch(name);
    return await lifecycle.ensureAwake(name) ? c.json({ ok: true }) : await starting(c, name);
  }));
  // Busy workers refuse disruptive actions (sleep, restart, reset) unless ?force=1.
  const refuseBusy = async (c, name) => c.req.query("force") !== "1" && await lifecycle.busy(name)
    ? c.json({ error: "workspace_busy", name, message: "This project is busy. Try again when it is idle, or force it." }, 409)
    : null;
  // Restart and reset need an awake worker; a sleeping one is never woken by them.
  const refuseAsleep = async (c, name) => (await lifecycle.info(name))?.state === "sleeping"
    ? c.json({ error: "asleep", name, message: "This project is asleep. Wake it first." }, 409)
    : null;
  app.post("/v1/workspaces/:name/restart", named(async (c, name) => {
    const refusal = await refuseAsleep(c, name) || await refuseBusy(c, name);
    if (refusal) return refusal;
    await lifecycle.restart(name);
    return c.json({ ok: true });
  }));
  app.post("/v1/workspaces/:name/reset", named(async (c, name) => {
    const body = await c.req.json().catch(() => null);
    if (body?.confirm !== name) return c.json({ error: "confirm_required", message: `Send {"confirm": "${name}"} to wipe this project's data.` }, 400);
    const refusal = await refuseAsleep(c, name) || await refuseBusy(c, name);
    if (refusal) return refusal;
    await provider.reset(name);
    return c.json({ ok: true });
  }));
  // Re-fetches the profile and dotfiles resources and reloads Pi; the worker answers 409 when busy.
  app.post("/v1/workspaces/:name/reload", named(async (c, name) => {
    const refusal = await refuseAsleep(c, name);
    if (refusal) return refusal;
    const up = upstreamOf(provider, name);
    if (!up) return c.json({ error: "workspace_unavailable", name }, 502);
    if (up.error) return c.json({ error: up.error.code, name, message: up.error.message }, 502);
    lifecycle.begin(name);
    try {
      const res = await fetchImpl(`${up.url}/api/pi/reload`, { method: "POST", headers: up.headers, agent: up.agent, signal: AbortSignal.timeout(120_000) });
      return c.json(await res.json().catch(() => ({ error: "workspace_unavailable", name })), res.status);
    } catch {
      return c.json({ error: "workspace_unavailable", name }, 502);
    } finally {
      lifecycle.end(name);
    }
  }));
  app.post("/v1/workspaces/:name/sleep", named(async (c, name) => {
    const refusal = await refuseBusy(c, name);
    if (refusal) return refusal;
    await lifecycle.sleep(name, "requested");
    return c.json({ ok: true });
  }));
  app.put("/v1/workspaces/:name/pin", named(async (c, name) => {
    const body = await c.req.json().catch(() => null);
    await provider.setPinned(name, !!body?.pinned);
    lifecycle.touch(name);
    return c.json({ ok: true, pinned: !!body?.pinned });
  }));

  app.post("/v1/workspaces/:name/consolidate", named(async (c, name) => {
    if (!provider.consolidate) return c.json({ error: "consolidate_unsupported" }, 501);
    const body = await c.req.json().catch(() => ({}));
    const allGrants = currentGrants();
    const w = (await provider.list()).find(x => x.name === name);
    const grant = w ? allGrants[w.grant] : allGrants[name];
    if (!grant?.memory) return c.json({ error: "memory_not_enabled", message: `workspace ${name} does not have canonical memory enabled` }, 400);
    const model = typeof body?.model === "string" && body.model.trim() ? body.model.trim() : null;
    const result = await provider.consolidate(name, { model });
    return c.json({ ok: true, workspace: name, result });
  }));

  app.put("/v1/workspaces/:name/grant", named(async (c, name) => {
    const body = await c.req.json().catch(() => null);
    const w = (await provider.list()).find(x => x.name === name);
    if (!w) return c.json({ error: "no_such_workspace" }, 404);
    const grant = resolveGrant(currentGrants(), body?.grant, w.repository);
    if (!provider.setGrant) return c.json({ error: "grants_unsupported" }, 501);
    await provider.setGrant(name, grant);
    return c.json({ ok: true, grant: grant.name });
  }));

  app.get("/v1/model-auth/status", c => c.json(modelAuth ? modelAuth.status() : { owned: false, providers: [] }));

  const updateModelAuth = async (c, { merge = false } = {}) => {
    const content = await c.req.text();
    let parsed;
    try { parsed = JSON.parse(content); } catch { parsed = null; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return c.json({ error: "invalid_model_auth" }, 400);
    if (modelAuth) {
      const result = await modelAuth.put(content, { merge });
      return c.json(result);
    }
    await provider.setModelAuth(content);
    return c.json({ ok: true, owned: false });
  };
  app.put("/v1/model-auth", c => updateModelAuth(c, { merge: false }));
  app.patch("/v1/model-auth", c => updateModelAuth(c, { merge: true }));

  app.all("/v1/workspaces/:name/api/*", async c => {
    const name = c.req.param("name");
    if (!validName(name)) return c.json({ error: "invalid_name" }, 400);
    const rest = c.req.path.slice(`/v1/workspaces/${name}`.length);
    // Web's own polling never wakes a worker; anything the user does does.
    const w = PASSIVE.test(rest) ? await lifecycle.info(name) : null;
    if (PASSIVE.test(rest)) {
      if (w?.state === "sleeping") return c.json({ error: "workspace_sleeping", name }, 503);
      // A failed worker would otherwise pass its gateway's own 412 to web's polling.
      if (w?.provider === "openshell" && w?.problem?.fatal) return await starting(c, name);
    } else if (!await lifecycle.ensureAwake(name)) return await starting(c, name);
    const up = upstreamOf(provider, name);
    if (!up) return c.json({ error: "workspace_unavailable", name }, 502);
    if (up.error) return c.json({ error: up.error.code, name, message: up.error.message }, 502);
    const raw = c.req.url;
    const search = raw.includes("?") ? raw.slice(raw.indexOf("?")) : "";
    const target = up.url + rest + search;
    const active = !PASSIVE.test(rest);
    const headers = new Headers(c.req.raw.headers);
    for (const h of DROP_HEADERS) headers.delete(h);
    for (const [k, v] of Object.entries(up.headers)) headers.set(k, v);
    const hasBody = !["GET", "HEAD"].includes(c.req.method);
    let upstream;
    if (active) lifecycle.begin(name);
    try {
      upstream = await fetchImpl(target, { method: c.req.method, headers, agent: up.agent, body: hasBody ? c.req.raw.body : undefined, duplex: "half", signal: c.req.raw.signal, redirect: "manual" });
    } catch {
      return c.json({ error: "workspace_unavailable", name }, 502);
    } finally {
      if (active) lifecycle.end(name);
    }
    // The gateway answers 412 for a sandbox that isn't serving yet; web's polling should see a starting worker.
    if (!active && w?.provider === "openshell" && upstream.status === 412) {
      await upstream.body?.cancel().catch(() => {});
      return await starting(c, name);
    }
    const out = new Headers(upstream.headers);
    for (const h of DROP_HEADERS) out.delete(h);
    return new Response(upstream.body, { status: upstream.status, headers: out });
  });

  async function starting(c, name) {
    const w = await lifecycle.info(name).catch(() => null);
    if (w?.problem?.fatal) return c.json({ error: "workspace_failed", name, problem: w.problem, message: `This project's worker is not running. ${w.problem.message}` }, 503);
    c.header("retry-after", "5");
    return c.json({ error: "workspace_starting", name, message: "This project is starting. Try again in a few seconds." }, 503);
  }

  app.onError((e, c) => c.json({ error: e.code || "internal_error", message: e.message }, e.status || 500));
  return app;
}

async function providerFromEnv(grants, env = process.env, localOptions = {}) {
  if ((env.WORKSPACED_PROVIDER || "local") === "kubernetes") {
    const { inClusterKube } = await import("./kube.js");
    const { kubernetesConfig, kubernetesProvider } = await import("./kubernetes.js");
    return kubernetesProvider({ kube: inClusterKube(), config: kubernetesConfig(env), grants });
  }
  const { localProvider } = await import("./local.js");
  const provider = localProvider({ root: env.WORKSPACED_ROOT || `${env.HOME}/.pi-workspaced`, ...localOptions });
  await provider.init();
  return provider;
}

// Everything workspaced needs from its environment; shared by the standalone
// gateway below and the one web embeds (embedded.js).
export async function workspacedFromEnv(env = process.env, { token = env.WORKSPACED_TOKEN, auth = env.WORKSPACED_AUTH, local = {} } = {}) {
  const staticGrants = parseGrants(env.WORKSPACED_GRANTS || "");
  const serviceUrls = loadClusterServiceUrls(env);
  const agentGrants = env.WORKSPACED_AGENT_GRANTS_DIR ? createAgentGrantsLoader(env.WORKSPACED_AGENT_GRANTS_DIR, { serviceUrls }) : null;
  const primes = env.WORKSPACED_PRIMES_DIR
    ? createPrimesLoader(env.WORKSPACED_PRIMES_DIR, { getPermissionCatalog: agentGrants ? () => agentGrants.get() : null, serviceUrls })
    : null;
  const getGrants = () => mergeAgentGrants(mergeGrants(staticGrants, primes?.get().grants), agentGrants?.get().grants);
  const dmPort = Number(env.WORKSPACED_DM_PORT || 3151);
  const primeDmUrl = String(env.WORKSPACED_PRIME_DM_URL || `http://pi-workspaced.pi-workspaced.svc.cluster.local:${dmPort}`).trim().replace(/\/+$/, "");
  const primeDmParsed = (() => { try { const u = new URL(primeDmUrl); return { host: u.hostname, port: Number(u.port) || dmPort }; } catch { return { host: "pi-workspaced.pi-workspaced.svc.cluster.local", port: dmPort }; } })();
  let primeDeliverer = null;
  const primeDmHub = env.SWITCHBOARD_RELAY_URL && env.SWITCHBOARD_RELAY_TOKEN
    ? createPrimeDmHub({
        relayUrl: String(env.SWITCHBOARD_RELAY_URL).trim(),
        relayToken: String(env.SWITCHBOARD_RELAY_TOKEN).trim(),
        hostName: String(env.SWITCHBOARD_PRIME_HOST || "prime").trim() || "prime",
        getPrimeNames: () => Object.keys(primes?.get().primes || {}),
        getPrimeAuthorities: name => primes?.get().primes?.[name]?.authorities || [],
        deliverToPrime: (name, msg) => primeDeliverer(name, msg),
      })
    : null;
  const primeDmConfig = primeDmHub?.enabled
    ? {
        enabled: true,
        url: primeDmUrl,
        host: primeDmParsed.host,
        port: primeDmParsed.port,
        isPrime: name => primeDmHub.isPrime(name),
        tokenForPrime: name => primeDmHub.tokenForPrime(name),
      }
    : null;
  const raw = await providerFromEnv(getGrants(), env, local);
  // Sandboxes for grants with provider "openshell", only when its gateway is configured.
  const config = openshellConfig(env);
  const openshell = config && openshellProvider({ kube: (await import("./kube.js")).inClusterKube(), config, grants: getGrants, primeDm: primeDmConfig });
  const provider = withGrantCheck(withOpenShell(raw, openshell), getGrants);
  const idleMinutes = Number(env.WORKSPACED_IDLE_MINUTES ?? 0);
  const maxAwake = Number(env.WORKSPACED_MAX_AWAKE ?? 3);
  const lifecycle = createLifecycle({
    provider, idleMs: idleMinutes * 60_000, maxAwake,
    isRole: w => w.provider === "openshell" && Boolean(getGrants()[w.grant]?.role),
  });
  primeDeliverer = createPrimeDeliverer({ provider, lifecycle });
  const ownOAuth = ["1", "true", "yes", "on"].includes(String(env.WORKSPACED_OWN_OAUTH || "").trim().toLowerCase());
  const modelAuth = createModelAuthManager({
    ownOAuth,
    storage: {
      read: () => raw.getModelAuthSource?.() ?? null,
      write: content => raw.setModelAuthSource?.(content),
    },
    publish: content => provider.setModelAuth(content),
  });
  await modelAuth.init();
  const app = createWorkspaced({
    provider, grants: getGrants, primes, modelAuth, lifecycle, token, auth,
    callersDir: env.WORKSPACED_CALLERS_DIR || "",
    roleGrants: () => agentGrants?.get().grants || {},
    primeGrants: () => primes?.get().grants || {},
  });
  // Existing workers keep the manifest they were created with; re-apply the current one (Kubernetes
  // only rolls a worker whose template actually changed, e.g. new env).
  const refreshGrants = async () => {
    const current = getGrants();
    if (provider.setGrant) for (const w of await provider.list().catch(() => [])) {
      const grant = current[w.grant];
      if (grant && !w.provider) await provider.setGrant(w.name, grant).catch(e => console.warn(`workspaced: could not refresh ${w.name}: ${e.message}`));
    }
  };
  // Off unless it has its own token or Prime Switchboard DMs are enabled.
  const dms = (env.WORKSPACED_DM_TOKEN || primeDmHub?.enabled)
    ? createWorkerDms({ provider, lifecycle, token: env.WORKSPACED_DM_TOKEN || "", primeDmHub, primeBrief: name => primes?.brief(name) || "" })
    : null;
  return { app, dms, primeDmHub, provider: raw, modelAuth, refreshGrants };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3150);
  const env = process.env.WORKSPACED_PROVIDER === "kubernetes" ? await followWorkspaceImage(process.env) : process.env;
  const { app, dms, primeDmHub, refreshGrants } = await workspacedFromEnv(env);
  serve({ fetch: app.fetch, port, hostname: process.env.WORKSPACED_HOST || "0.0.0.0" });
  console.log(`workspaced (${process.env.WORKSPACED_PROVIDER || "local"}) → :${port}`);
  if (dms) {
    const dmPort = Number(process.env.WORKSPACED_DM_PORT || 3151);
    serve({ fetch: dms.fetch, port: dmPort, hostname: process.env.WORKSPACED_HOST || "0.0.0.0" });
    console.log(`workspaced worker DMs → :${dmPort}`);
  }
  primeDmHub?.start();
  await refreshGrants();
}
