// Runs a granted role in its own OpenShell worker, as pi-projects' `writ run --remote` does: same worker, same session
// request. Everything that decides what a run may touch comes from workspaced's grants, never from the browser.
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const RUN_TTL_MS = 10 * 60_000;
const MAX_TASK = 50_000;
const failed = (code, message, status = 502) => Object.assign(new Error(message), { code, status });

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

export function createRoleRuns({ call, workerPath, list, grants, pushModelAuth, onSession, webModels = async () => [], readyTimeoutMs = 180_000, pollMs = 1_500, log = console.log }) {
  const runs = new Map();
  const ensuring = new Map();
  const seenModels = new Map();

  const roles = async () => { const [g, w] = await Promise.all([grants(), list()]); return roleEntries(g, w); };

  async function find(project, role) {
    const entry = (await roles()).find(item => item.project === project && item.role === role);
    if (!entry) throw failed("role_not_granted", `${role} is not granted to ${project}.`, 404);
    if (entry.state === "conflict") throw failed("role_worker_conflict", entry.problem, 409);
    return entry;
  }

  const post = async (path, body, timeoutMs = 30_000) => {
    const res = await call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}), signal: AbortSignal.timeout(timeoutMs) });
    return { ok: res.ok, status: res.status, body: await res.json().catch(() => ({})) };
  };
  const refused = (what, { status, body }) => failed("role_run_failed", `${what} (${status}): ${body?.message || body?.error || "no answer"}`);

  async function start(entry, say) {
    let name = entry.workspace;
    if (!name) {
      say("Creating the worker…");
      await pushModelAuth();
      const created = await post("/workspaces", { project: entry.workspaceProject, grant: entry.grant }, 120_000);
      if (!created.ok) throw refused("Could not create the worker", created);
      name = created.body.name || entry.workspaceProject;
    }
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

  // Two runs of one role started together share its worker, so only one of them creates it.
  function ensure(entry, say) {
    const key = entry.workspaceProject;
    if (!ensuring.has(key)) ensuring.set(key, start(entry, say).finally(() => ensuring.delete(key)));
    else say("Waiting for the worker…");
    return ensuring.get(key);
  }

  async function createSession(name, entry, task) {
    const projectId = `pp-${entry.workspaceProject}`;
    const title = `${entry.role.split("/").pop()}: ${task.split("\n")[0].slice(0, 80)}`;
    const deadline = Date.now() + readyTimeoutMs;
    for (;;) {
      const res = await post(workerPath(name, `/projects/${encodeURIComponent(projectId)}/sessions`), { name: title, agent: entry.role, kind: "run" });
      if (res.ok && res.body.id) return { sessionId: res.body.id, projectId };
      // A new worker answers before its project folder exists.
      if (![404, 502, 503].includes(res.status) || Date.now() >= deadline) throw refused("Could not create the session", res);
      await sleep(pollMs);
    }
  }

  async function run(record, entry, task, model) {
    const say = message => { record.message = message; };
    try {
      const name = await ensure(entry, say);
      say("Starting the run…");
      const { sessionId, projectId } = await createSession(name, entry, task);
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
      setTimeout(() => runs.delete(record.id), RUN_TTL_MS).unref?.();
    }
  }

  return {
    roles,
    get: id => runs.get(id) || null,
    /** Checks the request and starts it; creating a worker takes too long to answer in one request, so callers poll. */
    async begin({ project, role, task, model } = {}) {
      const text = typeof task === "string" ? task.trim() : "";
      if (!text || text.length > MAX_TASK) throw failed("invalid_task", "Describe the task for this role.", 400);
      const entry = await find(project, role);
      const record = { id: randomUUID(), role: entry.id, state: "starting", message: "Starting…", projectId: null, sessionId: null };
      runs.set(record.id, record);
      void run(record, entry, text, typeof model === "string" && model ? model : null);
      return record;
    },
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
  api.get("/roles/runs/:id", c => {
    const run = roleRuns.get(c.req.param("id"));
    return run ? c.json({ run }) : c.json({ error: "no_such_run", message: "Lost track of this run. Check the role's runs in the sidebar." }, 404);
  });
}
