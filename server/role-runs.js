// Runs a granted role in its own OpenShell worker, as pi-projects' `writ run --remote` does: same worker, same session
// request. Everything that decides what a run may touch comes from workspaced's grants, never from the browser.
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const RUN_TTL_MS = 10 * 60_000;
const MAX_TASK = 50_000;
const DEFAULT_CALLER = "pi-web";
const ACTIVE_STATES = new Set(["started", "active"]);
const failed = (code, message, status = 502) => Object.assign(new Error(message), { code, status });
const trimmed = value => typeof value === "string" && value.trim() ? value.trim() : null;

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => [key, canonical(value[key])]));
  }
  return value;
}

/** Stable digest of the authoritative grant fields that authorized a run. */
export function roleGrantDigest(grant) {
  if (trimmed(grant?.pinnedDigest)) return trimmed(grant.pinnedDigest);
  if (trimmed(grant?.digest)) return trimmed(grant.digest);
  const payload = {
    name: grant?.name ?? null,
    role: grant?.role ?? null,
    provider: grant?.provider ?? "openshell",
    repos: Array.isArray(grant?.repos) ? [...grant.repos].sort() : [],
    description: grant?.description ?? "",
    providers: Array.isArray(grant?.providers) ? [...grant.providers].sort() : [],
    egress: grant?.egress ?? [],
    environment: grant?.environment && typeof grant.environment === "object" ? grant.environment : {},
    packages: Array.isArray(grant?.packages) ? [...grant.packages].sort() : [],
    middlewares: grant?.middlewares ?? [],
    memory: grant?.memory === true,
  };
  return createHash("sha256").update(JSON.stringify(canonical(payload))).digest("hex");
}

const newRunId = () => `r-${randomBytes(6).toString("hex")}`;

/** Each project a role is granted to, with the worker it runs in (if one exists). */
export function roleEntries(grants, workers) {
  const out = [];
  for (const grant of grants) {
    if (!grant.role || grant.provider !== "openshell") continue;
    for (const ref of grant.repos || []) {
      // A role grant names its callers as project:<project>-<grant name>, which is also the worker's project.
      const suffix = `-${grant.name}`;
      if (!ref.startsWith("project:") || !ref.endsWith(suffix)) continue;
      const project = ref.slice("project:".length, -suffix.length);
      if (!project) continue;
      const worker = workers.find(w => w.repository === ref) || null;
      // One project can hold several roles, so a worker counts only under its own grant.
      const mismatch = !!worker && ((worker.grant || "default") !== grant.name || (worker.provider || "openshell") !== "openshell");
      out.push({
        id: `${project}/${grant.name}`,
        project,
        role: grant.role,
        grant: grant.name,
        repository: ref,
        digest: roleGrantDigest(grant),
        description: grant.description || "",
        providers: grant.providers || [],
        egress: (grant.egress || []).map(e => ({ host: e.host, port: e.port, access: e.rules?.length ? "limited" : e.access || "full" })),
        workspaceProject: `${project}${suffix}`,
        workspace: mismatch ? null : worker?.name || null,
        state: mismatch ? "conflict" : !worker ? "none" : worker.state || (worker.ready ? "running" : "starting"),
        problem: mismatch ? `Its worker runs under the grant "${worker.grant || "default"}".` : worker?.problem?.message || null,
      });
    }
  }
  return out.sort((a, b) => a.project.localeCompare(b.project) || a.role.localeCompare(b.role));
}

export function createRoleRuns({ call, workerPath, list, grants, pushModelAuth, onSession, webModels = async () => [], readyTimeoutMs = 180_000, pollMs = 1_500, log = console.log, caller, owner, store = new Map() }) {
  const defaultCaller = trimmed(caller) || DEFAULT_CALLER;
  const defaultOwner = trimmed(owner) || defaultCaller;
  const records = store;
  const expiry = new Map();
  const seenModels = new Map();

  const identity = context => {
    const contextOwner = trimmed(context?.owner) || trimmed(context?.caller);
    const contextCaller = trimmed(context?.caller) || trimmed(context?.owner);
    return { owner: contextOwner || defaultOwner, caller: contextCaller || defaultCaller };
  };
  const authorized = (record, context) => {
    const actor = identity(context);
    return record.owner === actor.owner && record.caller === actor.caller;
  };
  const put = record => {
    records.set(record.id, record);
    if (record.runId && record.runId !== record.id) records.set(record.runId, record);
  };
  const findRecord = id => typeof id === "string" && id ? records.get(id) || null : null;
  const drop = record => {
    const timer = expiry.get(record);
    if (timer) clearTimeout(timer);
    expiry.delete(record);
    records.delete(record.id);
    if (record.runId) records.delete(record.runId);
  };
  const keep = record => {
    const timer = setTimeout(() => drop(record), RUN_TTL_MS);
    timer.unref?.();
    const previous = expiry.get(record);
    if (previous) clearTimeout(previous);
    expiry.set(record, timer);
  };

  const roles = async () => { const [g, w] = await Promise.all([grants(), list()]); return roleEntries(g, w); };

  async function find(project, role) {
    const entry = (await roles()).find(item => item.project === project && item.role === role);
    if (!entry) throw failed("role_not_granted", `${role} is not granted to ${project}.`, 404);
    if (entry.state === "conflict") throw failed("role_worker_conflict", entry.problem, 409);
    return entry;
  }

  async function entryForRun(record) {
    const entry = (await roles()).find(item => item.project === record.project && item.role === record.roleId && item.grant === record.grant);
    if (!entry) throw failed("role_grant_changed", `${record.roleId} is no longer granted to ${record.project}; start a new run.`, 409);
    if (entry.state === "conflict") throw failed("role_worker_conflict", entry.problem, 409);
    if (entry.digest !== record.grantDigest || entry.workspaceProject !== record.workspaceProject || entry.repository !== record.repository) {
      throw failed("role_grant_changed", "This role's grant changed; start a new run.", 409);
    }
    return entry;
  }

  const post = async (path, body, timeoutMs = 30_000) => {
    const res = await call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}), signal: AbortSignal.timeout(timeoutMs) });
    return { ok: res.ok, status: res.status, body: await res.json().catch(() => ({})) };
  };
  const refused = (what, { status, body }) => failed("role_run_failed", `${what} (${status}): ${body?.message || body?.error || "no answer"}`);

  async function start(record, entry, say) {
    // A start is always a fresh run: never adopt a workspace found by project/grant or another run's handle.
    say("Creating the worker…");
    await pushModelAuth();
    const created = await post("/workspaces", { project: entry.workspaceProject, grant: entry.grant }, 120_000);
    if (!created.ok) throw refused("Could not create the worker", created);
    const body = created.body || {};
    const name = trimmed(body.name) || trimmed(body.workspaceName);
    if (!name) throw failed("role_run_failed", "The worker service did not return a workspace handle.");
    const serverRunId = trimmed(body.runId);
    if (serverRunId) {
      record.runId = serverRunId;
      put(record);
    }
    const serverOwner = trimmed(body.owner) || trimmed(body.caller);
    if (serverOwner && serverOwner !== record.owner && serverOwner !== record.caller) {
      throw failed("role_run_failed", "The worker was bound to another caller.");
    }
    if (trimmed(body.grant) && trimmed(body.grant) !== record.grant) throw failed("role_run_failed", "The worker was bound to another grant.");
    if (trimmed(body.role) && trimmed(body.role) !== record.roleId) throw failed("role_run_failed", "The worker was bound to another role.");
    record.name = name;
    record.workspace = name;
    record.workspaceName = name;
    record.sandboxUid = trimmed(body.sandboxUid);
    record.pvcUid = trimmed(body.pvcUid) || trimmed(body.volumeUid);
    record.volumeUid = record.pvcUid;
    record.projectId = trimmed(body.projectId) || `pp-${entry.workspaceProject}`;
    const pinned = trimmed(body.pinnedDigest) || trimmed(body.digest);
    if (pinned) { record.pinnedDigest = pinned; record.digest = pinned; }
    say("Waiting for the worker…");
    const deadline = Date.now() + readyTimeoutMs;
    for (;;) {
      const res = await post(`/workspaces/${encodeURIComponent(name)}/wake`, {}, 120_000);
      if (res.ok) return name;
      if (res.body?.error !== "workspace_starting") throw refused("The worker did not start", res);
      if (Date.now() >= deadline) throw failed("role_run_failed", "The worker took too long to start.");
      await sleep(pollMs);
    }
  }

  async function createSession(record, entry, task) {
    const projectId = record.projectId || `pp-${entry.workspaceProject}`;
    const title = `${entry.role.split("/").pop()}: ${task.split("\n")[0].slice(0, 80)}`;
    const deadline = Date.now() + readyTimeoutMs;
    for (;;) {
      const res = await post(workerPath(record.workspace, `/projects/${encodeURIComponent(projectId)}/sessions`), { name: title, agent: entry.role, kind: "run" });
      if (res.ok && res.body.id) return { sessionId: res.body.id, projectId };
      // A new worker answers before its project folder exists.
      if (![404, 502, 503].includes(res.status) || Date.now() >= deadline) throw refused("Could not create the session", res);
      await sleep(pollMs);
    }
  }

  async function run(record, entry, task, model) {
    const say = message => { record.message = message; };
    try {
      const name = await start(record, entry, say);
      say("Starting the run…");
      const { sessionId, projectId } = await createSession(record, entry, task);
      record.projectId = projectId;
      record.sessionId = sessionId;
      onSession(name, projectId, sessionId);
      const session = rest => workerPath(name, `/sessions/${encodeURIComponent(sessionId)}${rest}`);
      if (model) {
        const set = await post(session("/model"), { model });
        if (!set.ok) throw refused(`Could not use ${model}, so the task was not sent`, set);
      }
      const sent = await post(session("/message"), { text: task });
      if (!sent.ok) throw refused("Could not send the task", sent);
      record.state = "started";
      record.message = null;
    } catch (e) {
      record.state = "error";
      record.message = e.code ? e.message : "The worker service did not answer.";
      log(`pi-web: role run ${entry.id} failed: ${e.message}`);
    } finally {
      keep(record);
    }
  }

  async function followUp({ runId, id, task, model } = {}, context = {}) {
    const key = trimmed(runId) || trimmed(id);
    if (!key) throw failed("no_such_run", "Lost track of this run. Check the role's runs in the sidebar.", 404);
    const record = findRecord(key);
    if (!record) throw failed("no_such_run", "Lost track of this run. Check the role's runs in the sidebar.", 404);
    if (!authorized(record, context)) throw failed("role_run_forbidden", "This run belongs to another caller.", 403);
    if (record.fenced === true || !ACTIVE_STATES.has(record.state)) {
      throw failed("role_run_not_active", record.fenced === true || record.state === "fenced" ? "This run is fenced and cannot accept follow-ups." : "This run is not active.", 409);
    }
    if (!record.workspace || !record.sessionId) throw failed("role_run_not_active", "This run has no session to resume.", 409);
    const followTask = typeof task === "string" ? task.trim() : "";
    if (!followTask || followTask.length > MAX_TASK) throw failed("invalid_task", "Describe the task for this role.", 400);
    await entryForRun(record);
    const session = rest => workerPath(record.workspace, `/sessions/${encodeURIComponent(record.sessionId)}${rest}`);
    const modelName = typeof model === "string" && model ? model : null;
    if (modelName) {
      const set = await post(session("/model"), { model: modelName });
      if (!set.ok) throw refused(`Could not use ${modelName}, so the follow-up was not sent`, set);
    }
    const sent = await post(session("/message"), { text: followTask });
    if (!sent.ok) throw refused("Could not send the follow-up", sent);
    record.message = null;
    keep(record);
    return record;
  }

  return {
    roles,
    get: (id, context) => {
      const record = findRecord(id);
      if (!record) return null;
      if (context && typeof context === "object" && (trimmed(context.caller) || trimmed(context.owner)) && !authorized(record, context)) return null;
      return record;
    },
    /** Checks the request and starts a fresh run; creating a worker takes too long to answer in one request, so callers poll. */
    async begin({ project, role, task, model } = {}, context = {}) {
      const text = typeof task === "string" ? task.trim() : "";
      if (!text || text.length > MAX_TASK) throw failed("invalid_task", "Describe the task for this role.", 400);
      const entry = await find(project, role);
      const actor = identity(context);
      const id = newRunId();
      const record = {
        id,
        runId: id,
        owner: actor.owner,
        caller: actor.caller,
        project: entry.project,
        role: entry.id,
        roleId: entry.role,
        grant: entry.grant,
        repository: entry.repository,
        workspaceProject: entry.workspaceProject,
        digest: entry.digest,
        pinnedDigest: entry.digest,
        grantDigest: entry.digest,
        state: "starting",
        message: "Starting…",
        name: null,
        workspace: null,
        workspaceName: null,
        sandboxUid: null,
        pvcUid: null,
        volumeUid: null,
        projectId: null,
        sessionId: null,
      };
      put(record);
      void run(record, entry, text, typeof model === "string" && model ? model : null);
      return record;
    },
    followUp,
    resume: followUp,
    /**
     * Models the role can run. Asking a sleeping worker would wake it, so until one has answered this is web's own
     * Claude list: a role worker's only model login is the Claude one web shares through the gateway.
     */
    async models(project, role) {
      const entry = await find(project, role);
      if (entry.state === "running") {
        const res = await call(workerPath(entry.workspace, "/models")).catch(() => null);
        const models = res?.ok ? (await res.json().catch(() => ({}))).models : null;
        if (models?.length) seenModels.set(entry.id, models);
      }
      return seenModels.get(entry.id) || (await webModels().catch(() => [])).filter(m => m.provider === "anthropic");
    },
  };
}

export function registerRoleRoutes(api, roleRuns) {
  const guarded = handler => async c => {
    try { return await handler(c); } catch (e) {
      if (e.status) return c.json({ error: e.code, message: e.message }, e.status);
      throw e;
    }
  };
  api.get("/roles/models", guarded(async c => c.json({ models: await roleRuns.models(c.req.query("project"), c.req.query("role")) })));
  api.post("/roles/runs", guarded(async c => c.json({ run: await roleRuns.begin(await c.req.json().catch(() => ({}))) }, 202)));
  api.post("/roles/runs/:id/follow-up", guarded(async c => {
    const body = await c.req.json().catch(() => ({}));
    return c.json({ run: await roleRuns.followUp({ ...body, runId: c.req.param("id") }) }, 202);
  }));
  api.get("/roles/runs/:id", c => {
    const run = roleRuns.get(c.req.param("id"));
    return run ? c.json({ run }) : c.json({ error: "no_such_run", message: "Lost track of this run. Check the role's runs in the sidebar." }, 404);
  });
}
