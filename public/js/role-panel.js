// A granted role: what it may reach, a form to run it, and its worker's stop and reset.
import { api, refreshState } from "./api.js";
import { workerErrorMessage } from "./panel-utils.js";
import { esc, icon, roleStateLabel, selectSession } from "./shell.js";
import { setHTML, store, toast } from "./store.js";

class PiRolePanel extends HTMLElement {
  connectedCallback() {
    this.reset();
    this.unsub = store.subscribe(w => { if (w === "state") this.render(); });
    this.addEventListener("click", e => { void this.onClick(e); });
    this.addEventListener("submit", e => { e.preventDefault(); void this.start(e.target); });
    this.render();
  }
  disconnectedCallback() { this.unsub?.(); }

  reset(id = null) {
    this.shown = id;
    this.run = null;
    this.busy = false;
    this.confirming = false;
    this.error = null;
    this.models = [];
  }
  role() { return (store.state.roles || []).find(item => item.id === store.state.rolePanel) || null; }
  close() { store.set({ rolePanel: null }); }

  async loadModels(role) {
    const { models } = await api.roleModels(role.project, role.role).catch(() => ({ models: [] }));
    if (this.shown !== role.id) return;
    this.models = models;
    this.render();
  }

  async start(form) {
    const role = this.role();
    const task = form.elements.task.value.trim();
    if (!role || !task || this.run) return;
    this.error = null;
    this.run = { message: "Starting…" };
    this.render();
    try {
      let { run } = await api.startRoleRun({ project: role.project, role: role.role, task, model: form.elements.model?.value || null });
      while (run.state === "starting") {
        if (this.shown === role.id) { this.run = run; this.render(); }
        await new Promise(resolve => setTimeout(resolve, 1000));
        ({ run } = await api.roleRun(run.id));
      }
      if (run.state === "error") throw new Error(run.message);
      await refreshState();
      store.state.openTree[`role:${role.id}`] = true;
      // Closed meanwhile: the run goes on, so say so rather than pull the user away from what they're doing.
      if (this.shown !== role.id) { toast(`${role.role} is running`); return; }
      this.close();
      selectSession(run.projectId, run.sessionId);
    } catch (err) {
      if (this.shown !== role.id) { toast(`${role.role} did not start: ${err.message}`); return; }
      this.run = null;
      this.error = err.message || "Could not start this role.";
      this.render();
    }
  }

  async worker(action, done) {
    const role = this.role();
    if (!role?.workspace || this.busy) return;
    this.busy = true;
    this.error = null;
    this.render();
    try {
      await action(role.workspace);
      await refreshState();
      toast(done);
    } catch (err) {
      this.error = workerErrorMessage(err);
    }
    this.busy = false;
    this.confirming = false;
    this.render();
  }

  async onClick(e) {
    if (e.target === this.querySelector(".session-picker-scrim")) return this.close();
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (act === "close") this.close();
    else if (act === "stop") await this.worker(name => api.sleepWorkspace(name), "Worker stopped");
    else if (act === "reset") { this.confirming = true; this.render(); }
    else if (act === "keep") { this.confirming = false; this.render(); }
    else if (act === "reset-confirmed") await this.worker(name => api.deleteWorkspace(name, true), "Role reset");
  }

  render() {
    const role = this.role();
    if (!role) {
      if (this.shown) this.reset();
      if (this.firstElementChild) this.innerHTML = "";
      return;
    }
    if (this.shown !== role.id) {
      this.reset(role.id);
      this.innerHTML = `<div class="session-picker-scrim"><section class="session-picker machine-modal" role="dialog" aria-modal="true" aria-label="Role ${esc(role.role)}">
        <div class="session-picker-head"><button type="button" class="ghost-btn session-picker-back" data-act="close" aria-label="Close" title="Close">${icon("chevronLeft")}</button>
          <div class="panel-head-title"><div class="modal-title">${esc(role.role)}</div><div class="session-picker-subtitle">Role for ${esc(role.project)}</div></div></div>
        <div class="session-picker-body"><div data-facts></div>
          <form class="panel-form"><label class="field"><span>Task</span><textarea name="task" required></textarea></label><div data-model></div><div data-actions></div></form>
          <div data-worker></div></div></section></div>`;
      if (role.state === "running") void this.loadModels(role);
    }
    const reach = role.egress.map(e => `${e.host}${e.port === 443 ? "" : `:${e.port}`}${({ "read-only": " (read only)", limited: " (some requests only)" })[e.access] || ""}`);
    setHTML(this.querySelector("[data-facts]"), `<dl class="worker-facts">
      ${role.description ? `<div class="worker-fact"><dt>Access</dt><dd>${esc(role.description)}</dd></div>` : ""}
      ${role.providers.length ? `<div class="worker-fact"><dt>Logins</dt><dd>${role.providers.map(esc).join(", ")}<small>Held by the gateway. The role never sees them.</small></dd></div>` : ""}
      ${reach.length ? `<div class="worker-fact"><dt>Network</dt><dd>${reach.map(esc).join(", ")}</dd></div>` : ""}
      <div class="worker-fact"><dt>Worker</dt><dd>${esc(roleStateLabel(role))}${role.problem ? `<small>${esc(role.problem)}</small>` : ""}</dd></div></dl>`);
    setHTML(this.querySelector("[data-model]"), this.models.length
      ? `<label class="field"><span>Model</span><select name="model"><option value="">Role default</option>${this.models.map(m => `<option value="${esc(m.id)}">${esc(m.label || m.id)}</option>`).join("")}</select></label>` : "");
    const blocked = !!this.run || this.busy || role.state === "conflict";
    this.querySelector("[name='task']").disabled = !!this.run;
    setHTML(this.querySelector("[data-actions]"), `${this.error ? `<div class="panel-error" role="alert">${esc(this.error)}</div>` : ""}
      <div class="panel-actions">${this.run ? `<span class="panel-hint" role="status">${esc(this.run.message || "Starting…")}</span>` : ""}<button type="submit" class="btn btn-primary" ${blocked ? "disabled" : ""}>Start run</button></div>`);
    const off = blocked ? "disabled" : "";
    setHTML(this.querySelector("[data-worker]"), !role.workspace ? "" : `<section class="panel-section"><div class="panel-section-title">Worker</div>
      ${this.confirming
        ? `<p class="panel-hint">Reset deletes this role's files and past runs, and stops anything it is doing. This can't be undone.</p><div class="panel-actions"><button type="button" class="btn btn-secondary" data-act="keep">Keep it</button><button type="button" class="btn btn-primary" data-act="reset-confirmed" ${off}>Reset role</button></div>`
        : `<div class="panel-actions">${role.state === "running" ? `<button type="button" class="btn btn-secondary" data-act="stop" ${off}>Stop worker</button>` : ""}<button type="button" class="btn btn-secondary" data-act="reset" ${off}>Reset…</button></div>`}</section>`);
  }
}

customElements.define("pi-role-panel", PiRolePanel);
