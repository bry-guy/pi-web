// Machine History / Spawn / Resume modal and Chat -> "Continue in project…" graduation modal.
import { api } from "./api.js";
import { setHTML, store, toast } from "./store.js";
import { esc, icon, selectArchivedSession, selectRemoteSession } from "./shell.js";

function shortWhen(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

class PiMachinePanel extends HTMLElement {
  connectedCallback() {
    this.historyState = { device: null, loading: false, error: null, sessions: [], q: "", project: "" };
    this.busy = false;
    this.error = null;
    this.gradDevice = "";
    this.gradProject = "";
    this.unsub = store.subscribe(w => { if (w === "state") this.render(); });
    this.addEventListener("click", e => { void this.onClick(e); });
    this.addEventListener("input", e => this.onInput(e));
    this.addEventListener("change", e => this.onChange(e));
    this.addEventListener("submit", e => { void this.onSubmit(e); });
    this.render();
  }
  disconnectedCallback() { this.unsub?.(); }

  close() {
    this.error = null;
    this.busy = false;
    store.set({ machinePanel: null, graduateChat: null });
  }

  async loadHistory(device, { q = this.historyState.q, project = this.historyState.project } = {}) {
    this.historyState = { device, loading: true, error: null, sessions: [], q, project };
    this.render();
    try {
      const res = await api.machineHistory(device, { q, project, limit: 100 });
      if (this.historyState.device !== device) return;
      this.historyState = { device, loading: false, error: null, sessions: res.sessions || [], q, project };
    } catch (err) {
      if (this.historyState.device !== device) return;
      this.historyState = { device, loading: false, error: err.message || err.error || "Could not load history.", sessions: [], q, project };
    }
    this.render();
  }

  onInput(e) {
    if (e.target.matches("[data-machine-search]")) {
      const q = e.target.value;
      this.historyState.q = q;
      const panel = store.state.machinePanel;
      if (!panel) return;
      clearTimeout(this.searchTimer);
      this.searchTimer = setTimeout(() => { void this.loadHistory(panel.device, { q, project: this.historyState.project }); }, 250);
    }
  }

  onChange(e) {
    if (e.target.matches("[data-machine-project-filter]")) {
      const project = e.target.value;
      const panel = store.state.machinePanel;
      if (panel) void this.loadHistory(panel.device, { q: this.historyState.q, project });
    } else if (e.target.matches("[data-grad-device]")) {
      this.gradDevice = e.target.value;
      const m = store.machine(this.gradDevice);
      this.gradProject = m?.projects?.[0]?.name || "";
      this.render();
    } else if (e.target.matches("[data-grad-project]")) {
      this.gradProject = e.target.value;
    }
  }

  async onSubmit(e) {
    e.preventDefault();
    if (this.busy) return;
    const form = e.target;
    if (form.matches("[data-spawn-form]")) {
      const panel = store.state.machinePanel;
      if (!panel) return;
      const project = form.querySelector("[name='project']")?.value?.trim() || "";
      const cwd = form.querySelector("[name='cwd']")?.value?.trim() || "";
      const label = form.querySelector("[name='label']")?.value?.trim() || "";
      this.busy = true;
      this.error = null;
      this.render();
      try {
        const res = await api.spawnOnMachine(panel.device, {
          ...(project ? { project } : {}),
          ...(!project && cwd ? { cwd } : {}),
          ...(label ? { label } : {}),
        });
        this.close();
        toast(`Started new session on ${panel.device}`);
        if (res.sessionId) {
          store.set({
            remoteSessionId: res.sessionId,
            remoteSessionMeta: {
              id: res.sessionId,
              sessionId: res.sessionId,
              device: panel.device,
              cwd: res.cwd || "",
              project: res.project || null,
              title: label || res.project || "New session",
              online: true,
            },
            archivedSession: null,
            chatId: null,
            sessionId: null,
            projectId: null,
            view: "chat",
          });
        }
      } catch (err) {
        this.busy = false;
        this.error = err.message || err.error || "Could not start session.";
        this.render();
      }
    } else if (form.matches("[data-graduate-form]")) {
      const grad = store.state.graduateChat;
      if (!grad) return;
      const device = form.querySelector("[name='device']")?.value?.trim() || "";
      const project = form.querySelector("[name='project']")?.value?.trim() || "";
      if (!device || !project) {
        this.error = "Choose a machine and project.";
        this.render();
        return;
      }
      this.busy = true;
      this.error = null;
      this.render();
      try {
        const res = await api.continueChatInProject(grad.id, { device, project, label: grad.title || project });
        this.close();
        toast(`Continued chat in ${project} on ${device}`);
        if (res.sessionId) {
          store.set({
            remoteSessionId: res.sessionId,
            remoteSessionMeta: {
              id: res.sessionId,
              sessionId: res.sessionId,
              device,
              cwd: res.cwd || "",
              project,
              title: grad.title || project,
              online: true,
            },
            archivedSession: null,
            chatId: null,
            sessionId: null,
            projectId: null,
            view: "chat",
          });
        }
      } catch (err) {
        this.busy = false;
        this.error = err.message || err.error || "Could not continue chat in project.";
        this.render();
      }
    }
  }

  async onClick(e) {
    if (e.target === this.querySelector(".modal-backdrop")) { this.close(); return; }
    const t = e.target.closest("[data-act]");
    if (!t) return;
    const act = t.dataset.act;
    if (act === "close") { this.close(); return; }
    if (act === "tab") {
      const panel = store.state.machinePanel;
      if (panel) store.set({ machinePanel: { ...panel, tab: t.dataset.tab } });
      return;
    }
    if (act === "open-live") {
      this.close();
      selectRemoteSession(t.dataset.id);
      return;
    }
    if (act === "open-history") {
      const panel = store.state.machinePanel;
      const item = this.historyState.sessions.find(s => s.sessionId === t.dataset.id);
      if (panel && item) {
        this.close();
        selectArchivedSession(panel.device, item);
      }
      return;
    }
    if (act === "resume-history") {
      e.stopPropagation();
      const panel = store.state.machinePanel;
      if (!panel || this.busy) return;
      const sessionId = t.dataset.id;
      this.busy = true;
      this.error = null;
      this.render();
      try {
        await api.resumeOnMachine(panel.device, sessionId);
        const item = this.historyState.sessions.find(s => s.sessionId === sessionId);
        this.close();
        toast(`Resuming session on ${panel.device}…`);
        store.set({
          remoteSessionId: sessionId,
          remoteSessionMeta: {
            id: sessionId,
            sessionId,
            device: panel.device,
            cwd: item?.cwd || "",
            cwdShort: item?.cwdShort || "",
            project: item?.project || null,
            title: item?.title || "Resuming…",
            online: true,
          },
          archivedSession: null,
          chatId: null,
          sessionId: null,
          projectId: null,
          view: "chat",
        });
      } catch (err) {
        this.busy = false;
        this.error = err.message || err.error || "Could not resume session.";
        this.render();
      }
    }
  }

  render() {
    const { machinePanel, graduateChat } = store.state;
    if (graduateChat) {
      this.renderGraduate(graduateChat);
      return;
    }
    if (!machinePanel) {
      this.historyState.device = null;
      setHTML(this, "");
      return;
    }
    const { device, tab = "history" } = machinePanel;
    const machine = store.machine(device);
    if (tab === "history" && this.historyState.device !== device && !this.historyState.loading) {
      void this.loadHistory(device, { q: "", project: "" });
    }
    const canSpawn = !!machine?.capabilities?.spawn;
    const liveSessions = (store.state.remoteSessions || []).filter(r => r.device === device);
    const liveIds = new Set(liveSessions.map(r => r.id));
    const archivedSessions = (this.historyState.sessions || []).filter(s => !s.live && !liveIds.has(s.sessionId));
    const projects = machine?.projects || [];

    const tabs = `<div class="panel-tabs" role="tablist">
      <button type="button" class="btn ${tab === "history" ? "btn-primary" : "btn-secondary"}" data-act="tab" data-tab="history" role="tab" aria-selected="${tab === "history"}">History</button>
      ${canSpawn ? `<button type="button" class="btn ${tab === "spawn" ? "btn-primary" : "btn-secondary"}" data-act="tab" data-tab="spawn" role="tab" aria-selected="${tab === "spawn"}">+ New session</button>` : ""}
    </div>`;

    const errBanner = this.error ? `<div class="panel-error" role="alert">${esc(this.error)}</div>` : "";

    let body = "";
    if (tab === "spawn" && canSpawn) {
      const projOpts = projects.map(p => `<option value="${esc(p.name)}">${esc(p.name)}</option>`).join("");
      body = `<form class="panel-form" data-spawn-form>
        ${projects.length ? `<label class="field"><span>Project</span><select name="project">${projOpts}<option value="">(Custom directory)</option></select></label>` : ""}
        <label class="field"><span>Directory (optional, allowlisted)</span><input type="text" name="cwd" placeholder="~ or allowlisted path"></label>
        <label class="field"><span>Tab label (optional)</span><input type="text" name="label" placeholder="Short label in Herdr"></label>
        <div class="panel-actions">
          <button type="submit" class="btn btn-primary" ${this.busy ? "disabled" : ""}>${this.busy ? "Starting…" : `Start on ${esc(device)}`}</button>
        </div>
      </form>`;
    } else {
      const activeSection = liveSessions.length ? `<section class="panel-section">
        <div class="panel-section-title">Active (${liveSessions.length})</div>
        ${liveSessions.map(r => `<div class="history-entry">
          <button type="button" class="history-entry-head" data-act="open-live" data-id="${esc(r.id)}">
            <span class="history-main"><strong>${esc(r.title)}</strong><small>${esc([r.project, r.cwdShort, "Live"].filter(Boolean).join(" · "))}</small></span>
            <span class="history-status"><span class="sync-label">Live</span></span>
          </button>
        </div>`).join("")}
      </section>` : "";

      const filterBar = `<div class="machine-history-filters">
        <input type="search" class="rail-search" data-machine-search placeholder="Filter history…" value="${esc(this.historyState.q)}">
        ${projects.length ? `<select data-machine-project-filter aria-label="Filter by project"><option value="">All projects</option>${projects.map(p => `<option value="${esc(p.name)}" ${this.historyState.project === p.name ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select>` : ""}
      </div>`;

      const histBody = this.historyState.loading
        ? `<div class="panel-empty">Loading history from ${esc(device)}…</div>`
        : this.historyState.error
          ? `<div class="panel-error">${esc(this.historyState.error)}</div>`
          : archivedSessions.length === 0
            ? `<div class="panel-empty">No archived sessions on ${esc(device)}.</div>`
            : archivedSessions.map(item => `<div class="history-entry archived-entry">
                <button type="button" class="history-entry-head" data-act="open-history" data-id="${esc(item.sessionId)}">
                  <span class="history-main">
                    <strong>${esc(item.title || "Untitled session")}</strong>
                    <small>${esc([item.project, item.cwdShort, shortWhen(item.updatedAt), `${item.messageCount} msgs`].filter(Boolean).join(" · "))}</small>
                  </span>
                </button>
                ${canSpawn ? `<button type="button" class="btn btn-secondary btn-sm" data-act="resume-history" data-id="${esc(item.sessionId)}" ${this.busy ? "disabled" : ""}>Resume</button>` : ""}
              </div>`).join("");

      body = `${activeSection}<section class="panel-section">
        <div class="panel-section-title">Archived History (read-only)</div>
        ${filterBar}
        ${histBody}
      </section>`;
    }

    setHTML(this, `<div class="modal-backdrop" role="dialog" aria-modal="true" aria-label="Machine ${esc(device)}">
      <div class="modal sheet machine-modal">
        <div class="sheet-head">
          <div><div class="sheet-kicker">Machine</div><div class="sheet-title">${esc(device)}</div></div>
          <button type="button" class="ghost-btn" data-act="close" aria-label="Close">${icon("close")}</button>
        </div>
        <div class="sheet-body">${tabs}${errBanner}${body}</div>
      </div>
    </div>`);
  }

  renderGraduate(grad) {
    const spawnMachines = (store.state.remoteMachines || []).filter(m => m.capabilities?.spawn);
    if (!this.gradDevice || !spawnMachines.some(m => m.device === this.gradDevice)) {
      const preferred = spawnMachines.find(m => m.device === "tau" || m.device.startsWith("tau-")) || spawnMachines[0];
      this.gradDevice = preferred?.device || "";
      this.gradProject = preferred?.projects?.[0]?.name || "";
    }
    const chosen = spawnMachines.find(m => m.device === this.gradDevice);
    const projects = chosen?.projects || [];
    const errBanner = this.error ? `<div class="panel-error" role="alert">${esc(this.error)}</div>` : "";
    const content = spawnMachines.length === 0
      ? `<div class="panel-empty">No spawn-enabled machine is online (e.g. tau).</div>`
      : `<form class="panel-form" data-graduate-form>
          <p class="panel-hint">Copies this codeless chat one-way into a project session on the target machine and launches it in Herdr. The original chat stays untouched.</p>
          <label class="field"><span>Machine</span>
            <select name="device" data-grad-device>${spawnMachines.map(m => `<option value="${esc(m.device)}" ${m.device === this.gradDevice ? "selected" : ""}>${esc(m.device)}</option>`).join("")}</select>
          </label>
          <label class="field"><span>Project</span>
            ${projects.length
              ? `<select name="project" data-grad-project>${projects.map(p => `<option value="${esc(p.name)}" ${p.name === this.gradProject ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select>`
              : `<input type="text" name="project" placeholder="Project name" required>`}
          </label>
          <div class="panel-actions">
            <button type="button" class="btn btn-secondary" data-act="close">Cancel</button>
            <button type="submit" class="btn btn-primary" ${this.busy ? "disabled" : ""}>${this.busy ? "Continuing…" : "Continue in project"}</button>
          </div>
        </form>`;

    setHTML(this, `<div class="modal-backdrop" role="dialog" aria-modal="true" aria-label="Continue chat in project">
      <div class="modal sheet machine-modal">
        <div class="sheet-head">
          <div><div class="sheet-kicker">Continue in project</div><div class="sheet-title">${esc(grad.title || "Chat")}</div></div>
          <button type="button" class="ghost-btn" data-act="close" aria-label="Close">${icon("close")}</button>
        </div>
        <div class="sheet-body">${errBanner}${content}</div>
      </div>
    </div>`);
  }
}

customElements.define("pi-machine-panel", PiMachinePanel);
