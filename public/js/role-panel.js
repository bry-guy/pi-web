// A granted role: what it may reach, its runs, and its worker's stop and reset. New starts its runs.
import { api, refreshState } from "./api.js";
import { formatWhen } from "./browse-panel.js";
import { workerErrorMessage } from "./panel-utils.js";
import { openNew } from "./new-panel.js";
import { esc, icon, restoreConversation, roleStateLabel, selectSession } from "./shell.js";
import { roleRuns } from "./sidebar-model.js";
import { setHTML, store, toast } from "./store.js";

class PiRolePanel extends HTMLElement {
  connectedCallback() {
    this.reset();
    this.unsub = store.subscribe(w => { if (w === "state") this.render(); });
    this.addEventListener("click", e => { void this.onClick(e); });
    this.render();
  }
  disconnectedCallback() { this.unsub?.(); }

  reset(id = null) {
    this.shown = id;
    this.busy = false;
    this.confirming = false;
    this.error = null;
  }
  role() { return (store.state.roles || []).find(item => item.id === store.state.rolePanel) || null; }
  close() { store.set({ rolePanel: null }); }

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
    const t = e.target.closest("[data-act]");
    const act = t?.dataset.act;
    if (act === "close") this.close();
    else if (act === "run") {
      const role = this.role();
      if (role) store.set({ rolePanel: null });
      if (role) openNew({ project: role.project, target: `role:${role.id}` });
    }
    else if (act === "open-run") {
      const { id, pid, closed } = t.dataset;
      if (this.busy) return;
      if (closed) {
        this.busy = true;
        this.render();
        const opened = await restoreConversation(id);
        this.busy = false;
        this.render();
        if (!opened) return;
      }
      this.close();
      selectSession(pid, id, { showOperation: true });
    }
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
          <div data-worker></div><div data-runs></div></div></section></div>`;
    }
    const reach = role.egress.map(e => `${e.host}${e.port === 443 ? "" : `:${e.port}`}${({ "read-only": " (read only)", limited: " (some requests only)" })[e.access] || ""}`);
    setHTML(this.querySelector("[data-facts]"), `<dl class="worker-facts">
      ${role.description ? `<div class="worker-fact"><dt>Access</dt><dd>${esc(role.description)}</dd></div>` : ""}
      ${role.providers.length ? `<div class="worker-fact"><dt>Logins</dt><dd>${role.providers.map(esc).join(", ")}<small>Held by the gateway. The role never sees them.</small></dd></div>` : ""}
      ${reach.length ? `<div class="worker-fact"><dt>Network</dt><dd>${reach.map(esc).join(", ")}</dd></div>` : ""}
      <div class="worker-fact"><dt>Worker</dt><dd>${esc(roleStateLabel(role))}${role.problem ? `<small>${esc(role.problem)}</small>` : ""}</dd></div></dl>`);
    const blocked = this.busy || role.state === "conflict";
    const off = blocked ? "disabled" : "";
    setHTML(this.querySelector("[data-worker]"), `${this.error ? `<div class="panel-error" role="alert">${esc(this.error)}</div>` : ""}${this.confirming
      ? `<p class="panel-hint">Reset deletes this role's files and past runs, and stops anything it is doing. This can't be undone.</p><div class="panel-actions"><button type="button" class="btn btn-secondary" data-act="keep">Keep it</button><button type="button" class="btn btn-primary" data-act="reset-confirmed" ${this.busy ? "disabled" : ""}>Reset role</button></div>`
      : `<div class="panel-actions">${role.workspace ? `<button type="button" class="btn btn-secondary" data-act="reset" ${off}>Reset…</button>` : ""}${role.state === "running" ? `<button type="button" class="btn btn-secondary" data-act="stop" ${off}>Stop worker</button>` : ""}<button type="button" class="btn btn-primary" data-act="run" ${off}>New run</button></div>`}`);
    const runs = roleRuns(store.state, role);
    setHTML(this.querySelector("[data-runs]"), runs.length ? `<div class="browse-subhead">Runs</div><div class="browse-list">${runs.map(run =>
      `<div class="browse-row browse-row-clickable" role="button" tabindex="0" data-act="open-run" data-id="${esc(run.id)}" data-pid="${esc(run.pid)}" ${run.closed ? `data-closed="1"` : ""} aria-disabled="${this.busy}"><div class="browse-row-main"><div class="browse-row-title">${esc(run.title)}</div><div class="browse-row-sub">${esc([run.closed ? "Closed" : "Open", formatWhen(run.updatedAt)].filter(Boolean).join(" · "))}</div></div></div>`).join("")}</div>` : "");
  }
}

customElements.define("pi-role-panel", PiRolePanel);
