// Machine History / Spawn / Resume modal and Chat -> "Continue in project…" graduation modal.
import { api } from "./api.js";
import { setHTML, store, toast } from "./store.js";
import { esc, icon, openSpawnedRemoteSession, selectArchivedSession, selectRemoteSession } from "./shell.js";

function shortWhen(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

const USAGE_POLL_MS = 1_500;
const USAGE_WAIT_MS = 75_000;

function resetsIn(iso) {
  const mins = Math.round((Date.parse(iso || "") - Date.now()) / 60_000);
  if (!Number.isFinite(mins)) return "";
  if (mins <= 0) return "resets now";
  const [d, h, m] = [Math.floor(mins / 1440), Math.floor(mins / 60) % 24, mins % 60];
  return `resets in ${d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`}`;
}

class PiMachinePanel extends HTMLElement {
  connectedCallback() {
    this.historyState = { key: null, device: null, loading: false, error: null, sessions: [], q: "", project: "" };
    this.spawnState = { key: null, project: "", cwd: "", label: "" };
    this.busy = false;
    this.error = null;
    this.gradDevice = "";
    this.gradProject = "";
    this.signIns = { device: null, loading: false, error: null, status: null };
    this.usage = null;
    this.flow = null;
    this.unsub = store.subscribe(w => { if (w === "state") this.render(); });
    this.addEventListener("click", e => { void this.onClick(e); });
    this.addEventListener("input", e => this.onInput(e));
    this.addEventListener("change", e => this.onChange(e));
    this.addEventListener("submit", e => { void this.onSubmit(e); });
    this.render();
  }

  disconnectedCallback() {
    clearTimeout(this.searchTimer);
    this.cancelSignIn();
    this.unsub?.();
  }

  close() {
    clearTimeout(this.searchTimer);
    this.error = null;
    this.busy = false;
    store.set({ machinePanel: null, graduateChat: null });
  }

  async loadSignIns(device) {
    const request = this.signIns = { device, loading: true, error: null, status: null };
    try {
      request.status = (await api.machineSignIns(device)).antigravity;
    } catch (err) {
      request.error = err.message || "Could not read this machine's sign-ins.";
    }
    request.loading = false;
    if (this.signIns === request) this.render();
  }

  /** Asks until the machine has heard from its providers. The last answer stays up meanwhile. */
  async loadUsage(device, refresh = false) {
    const kept = this.usage?.device === device ? this.usage.report : null;
    const request = this.usage = { device, loading: true, error: null, report: kept };
    if (refresh) this.render();
    const deadline = Date.now() + USAGE_WAIT_MS;
    try {
      let report = await api.machineUsage(device, refresh);
      while (report.state === "checking" && this.usage === request) {
        if (Date.now() > deadline) throw new Error(`${device} did not finish checking. Try again.`);
        await new Promise(resolve => setTimeout(resolve, USAGE_POLL_MS));
        if (this.usage === request) report = await api.machineUsage(device);
      }
      request.report = report;
    } catch (err) {
      request.error = err.message || "Could not read this machine's usage.";
    }
    request.loading = false;
    if (this.usage === request) this.render();
  }

  usageHtml(device) {
    const { loading, error, report } = this.usage || {};
    const problem = error ? `<div class="panel-error" role="alert">${esc(error)}</div>` : "";
    if (!report) return problem || `<div class="panel-empty">Asking ${esc(device)}'s providers…</div>`;
    if (!report.installed) return `${problem}<div class="panel-empty">Usage comes from CodexBar, which is not installed on ${esc(device)}.</div>`;
    const meter = w => {
      const left = Math.round(100 - w.usedPercent);
      const level = left <= 10 ? "low" : left <= 25 ? "warn" : "";
      return `<div class="usage-window ${level}"><div class="usage-line"><span>${esc(w.label)}</span><span><strong>${left}% left</strong>${w.resetAt ? ` · ${esc(resetsIn(w.resetAt))}` : ""}</span></div>
        <div class="usage-meter" role="meter" aria-label="${esc(w.label)}, percent left" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${left}"><span style="width:${left}%"></span></div></div>`;
    };
    const rows = (report.providers || []).map(p => `<section class="usage-provider">
      <div class="usage-head"><strong>${esc(p.name)}</strong><small>${esc([p.plan, p.account].filter(Boolean).join(" · "))}</small></div>
      ${(p.windows || []).map(meter).join("")}
      ${p.credits ? `<div class="usage-line"><span>Balance</span><strong>${esc(`${Math.round(p.credits.remaining * 100) / 100} ${p.credits.unit}`)}</strong></div>` : ""}
      ${p.error ? `<div class="usage-note">${esc(p.error)}</div>` : !p.windows?.length && !p.credits ? `<div class="usage-note">No quota reported.</div>` : ""}
    </section>`).join("");
    return `${problem}${rows || `<div class="panel-empty">No providers are turned on in CodexBar on ${esc(device)}.</div>`}
      <div class="usage-foot"><span>Checked ${esc(shortWhen(report.checkedAt))}</span><button type="button" class="btn btn-secondary btn-sm" data-act="refresh-usage" ${loading ? "disabled" : ""}>${loading ? "Checking…" : "Check again"}</button></div>`;
  }

  async startSignIn(device) {
    if (this.busy || this.flow) return;
    this.busy = true;
    this.error = null;
    this.render();
    try {
      const { flow } = await api.machineSignIn(device);
      if (store.state.machinePanel?.device !== device) { void api.authCancel(flow.id).catch(() => {}); return; }
      this.flow = { ...flow, device };
      void this.pollSignIn(flow.id);
    } catch (err) {
      this.error = err.message || "Could not start the sign-in.";
    } finally {
      this.busy = false;
      this.render();
    }
  }

  async pollSignIn(id) {
    clearTimeout(this.flowTimer);
    let flow;
    try {
      flow = (await api.authFlow(id)).flow;
    } catch (err) {
      flow = { state: "error", error: { message: err.message || "Lost track of the sign-in." } };
    }
    if (this.flow?.id !== id) return;
    const { device } = this.flow;
    if (["complete", "error", "cancelled"].includes(flow.state)) {
      this.flow = null;
      if (flow.state === "complete") {
        toast(`Antigravity is signed in on ${device}`);
        void this.loadSignIns(device);
      } else this.error = flow.error?.message || "The sign-in did not complete.";
    } else {
      this.flow = { ...flow, device };
      this.flowTimer = setTimeout(() => { void this.pollSignIn(id); }, 1000);
    }
    this.render();
  }

  cancelSignIn() {
    clearTimeout(this.flowTimer);
    const id = this.flow?.id;
    this.flow = null;
    if (id) void api.authCancel(id).catch(() => {});
  }

  async loadHistory(device, { q = this.historyState.q, project = this.historyState.project, key = this.historyState.key } = {}) {
    const reqId = (this.historyReqId || 0) + 1;
    this.historyReqId = reqId;
    this.historyState = { key, device, loading: true, error: null, sessions: this.historyState.device === device ? this.historyState.sessions : [], q, project };
    this.render();
    try {
      const res = await api.machineHistory(device, { q, project, limit: 100 });
      if (this.historyReqId !== reqId || store.state.machinePanel?.device !== device) return;
      this.historyState = { key, device, loading: false, error: null, sessions: res.sessions || [], q, project };
    } catch (err) {
      if (this.historyReqId !== reqId || store.state.machinePanel?.device !== device) return;
      this.historyState = { key, device, loading: false, error: err.message || err.error || "Could not load history.", sessions: [], q, project };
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
      this.searchTimer = setTimeout(() => {
        void this.loadHistory(panel.device, { q, project: this.historyState.project, key: this.historyState.key });
      }, 250);
    } else if (e.target.matches("[data-spawn-form] [name='cwd']")) {
      this.spawnState.cwd = e.target.value;
    } else if (e.target.matches("[data-spawn-form] [name='label']")) {
      this.spawnState.label = e.target.value;
    } else if (e.target.matches("[data-grad-project]")) {
      this.gradProject = e.target.value;
    }
  }

  onChange(e) {
    if (e.target.matches("[data-machine-project-filter]")) {
      const project = e.target.value;
      const panel = store.state.machinePanel;
      if (panel) void this.loadHistory(panel.device, { q: this.historyState.q, project, key: this.historyState.key });
    } else if (e.target.matches("[data-spawn-form] [name='project']")) {
      this.spawnState.project = e.target.value;
      this.render();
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
    if (form.matches("[data-sign-in-form]")) {
      const { id, prompt } = this.flow || {};
      const code = form.querySelector("[name='code']").value.trim();
      if (!prompt || !code) return;
      try {
        await api.authInput(id, prompt.id, code);
        if (this.flow?.id === id) this.flow = { ...this.flow, state: "pending", prompt: null };
      } catch (err) {
        this.error = err.message || "Could not send the code.";
      }
      this.render();
      return;
    }
    if (form.matches("[data-spawn-form]")) {
      const panel = store.state.machinePanel;
      if (!panel) return;
      const project = this.spawnState.project.trim();
      const cwd = this.spawnState.cwd.trim();
      const label = this.spawnState.label.trim();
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
          openSpawnedRemoteSession({
            sessionId: res.sessionId,
            device: panel.device,
            cwd: res.cwd || "",
            project: res.project || project || null,
            title: label || res.project || project || "New session",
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
      const device = (form.querySelector("[name='device']")?.value ?? this.gradDevice).trim();
      const project = (form.querySelector("[name='project']")?.value ?? this.gradProject).trim();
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
          openSpawnedRemoteSession({
            sessionId: res.sessionId,
            device,
            cwd: res.cwd || "",
            project,
            title: grad.title || project,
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
    if (e.target === this.querySelector(".session-picker-scrim")) { this.close(); return; }
    const t = e.target.closest("[data-act]");
    if (!t) return;
    const act = t.dataset.act;
    if (act === "close") { this.close(); return; }
    if (act === "sign-in") { void this.startSignIn(store.state.machinePanel?.device); return; }
    if (act === "sign-in-cancel") { this.cancelSignIn(); this.render(); return; }
    if (act === "refresh-usage") { void this.loadUsage(store.state.machinePanel?.device, true); return; }
    if (act === "tab") {
      this.cancelSignIn();
      const panel = store.state.machinePanel;
      if (panel) {
        this.error = null;
        store.set({ machinePanel: { ...panel, tab: t.dataset.tab } });
      }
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
        openSpawnedRemoteSession({
          sessionId,
          device: panel.device,
          cwd: item?.cwd || "",
          cwdShort: item?.cwdShort || "",
          project: item?.project || null,
          title: item?.title || "Resuming…",
          model: item?.model || null,
        });
      } catch (err) {
        this.busy = false;
        this.error = err.message || err.error || "Could not resume session.";
        this.render();
      }
    }
  }

  ensureFrame() {
    if (!this.querySelector(".session-picker")) {
      this.innerHTML = `<div class="session-picker-scrim"><section class="session-picker machine-modal" role="dialog" aria-modal="true"><div class="session-picker-head"></div><div class="prime-tabs-host" hidden></div><div class="session-picker-body"></div></section></div>`;
      this.__html = null;
    }
    return {
      dialog: this.querySelector(".session-picker"),
      head: this.querySelector(".session-picker-head"),
      tabsHost: this.querySelector(".prime-tabs-host"),
      body: this.querySelector(".session-picker-body"),
    };
  }

  clearFrame() {
    if (this.firstElementChild) {
      this.innerHTML = "";
      this.__html = null;
    }
  }

  captureFocus() {
    const active = document.activeElement;
    if (!active || !this.contains(active)) return null;
    if (active.matches("[data-machine-search]")) {
      return { selector: "[data-machine-search]", start: active.selectionStart, end: active.selectionEnd };
    }
    if (active.matches("[data-spawn-form] [name]")) {
      return { selector: `[data-spawn-form] [name='${active.name}']`, start: active.selectionStart, end: active.selectionEnd };
    }
    if (active.matches("[data-sign-in-form] [name]")) {
      return { selector: `[data-sign-in-form] [name='${active.name}']`, start: active.selectionStart, end: active.selectionEnd };
    }
    if (active.matches("[data-graduate-form] [name]")) {
      return { selector: `[data-graduate-form] [name='${active.name}']`, start: active.selectionStart, end: active.selectionEnd };
    }
    return null;
  }

  restoreFocus(saved) {
    if (!saved) return;
    const el = this.querySelector(saved.selector);
    if (!el || document.activeElement === el) return;
    el.focus();
    if (typeof saved.start === "number" && typeof el.setSelectionRange === "function") {
      try { el.setSelectionRange(saved.start, saved.end ?? saved.start); } catch { /* select or non-text input */ }
    }
  }

  render() {
    const { machinePanel, graduateChat } = store.state;
    if (graduateChat) {
      this.renderGraduate(graduateChat);
      return;
    }
    if (!machinePanel) {
      // Esc closes the panel by clearing the state, without close().
      this.cancelSignIn();
      this.signIns = { device: null, loading: false, error: null, status: null };
      this.usage = null; // also stops its asking
      this.historyState.key = null;
      this.historyState.device = null;
      // A load still running is dropped, so the next open must start its own.
      this.historyState.loading = false;
      this.historyReqId = (this.historyReqId || 0) + 1;
      this.spawnState.key = null;
      this.clearFrame();
      return;
    }

    const { device, tab = "history", project: initialProject = "" } = machinePanel;
    const machine = store.machine(device);
    const projects = machine?.projects || [];
    const canSpawn = !!machine?.capabilities?.spawn;
    const hasHistory = !!machine?.capabilities?.history;
    const activeTab = tab === "spawn" && canSpawn ? "spawn" : tab === "usage" ? "usage" : tab === "sign-ins" || !hasHistory ? "sign-ins" : "history";
    if (this.flow && this.flow.device !== device) this.cancelSignIn();
    if (activeTab === "usage" && this.usage?.device !== device) void this.loadUsage(device);
    if (activeTab === "sign-ins" && this.signIns.device !== device) void this.loadSignIns(device);

    const panelKey = `${device}::${initialProject}`;
    if (this.spawnState.key !== panelKey) {
      const defaultProject = initialProject && projects.some(p => p.name === initialProject)
        ? initialProject
        : (projects[0]?.name || "");
      this.spawnState = { key: panelKey, project: defaultProject, cwd: "", label: "" };
    }
    if (activeTab === "history" && this.historyState.key !== panelKey && !this.historyState.loading) {
      void this.loadHistory(device, { q: "", project: initialProject, key: panelKey });
    }

    const { dialog, head, tabsHost, body } = this.ensureFrame();
    const scrollTop = body.scrollTop;
    const focus = this.captureFocus();

    dialog.setAttribute("aria-label", `Machine ${device}`);
    setHTML(head, `<button type="button" class="ghost-btn session-picker-back" data-act="close" aria-label="Close" title="Close">${icon("chevronLeft")}</button>
      <div class="panel-head-title"><div class="modal-title">${esc(device)}</div><div class="session-picker-subtitle">Machine</div></div>`);

    tabsHost.hidden = false;
    setHTML(tabsHost, `<div class="prime-tabs"><div class="segmented" role="tablist" aria-label="Machine views">
        ${[hasHistory && ["history", "History"], canSpawn && ["spawn", "+ New"], ["usage", "Usage"], ["sign-ins", "Sign-ins"]].filter(Boolean).map(([id, label]) => `<button type="button" role="tab" aria-selected="${activeTab === id}" aria-pressed="${activeTab === id}" data-act="tab" data-tab="${id}">${label}</button>`).join("")}
      </div></div>`);

    const errBanner = this.error ? `<div class="panel-error" role="alert">${esc(this.error)}</div>` : "";
    let bodyHtml = "";

    if (activeTab === "usage") {
      bodyHtml = this.usageHtml(device);
    } else if (activeTab === "sign-ins") {
      bodyHtml = `${errBanner}${this.signInsHtml(device)}`;
    } else if (activeTab === "spawn") {
      const selectedProject = this.spawnState.project;
      const showCwd = projects.length === 0 || !selectedProject;
      const projOpts = projects.map(p => `<option value="${esc(p.name)}" ${selectedProject === p.name ? "selected" : ""}>${esc(p.name)}</option>`).join("");
      bodyHtml = `${errBanner}<form class="panel-form" data-spawn-form>
        ${projects.length ? `<label class="field"><span>Project</span><select name="project">${projOpts}<option value="" ${selectedProject === "" ? "selected" : ""}>(Custom directory)</option></select></label>` : ""}
        ${showCwd ? `<label class="field"><span>Directory (optional, allowlisted)</span><input type="text" name="cwd" placeholder="~ or allowlisted path" value="${esc(this.spawnState.cwd)}"></label>` : ""}
        <label class="field"><span>Tab label (optional)</span><input type="text" name="label" placeholder="Short label in Herdr" value="${esc(this.spawnState.label)}"></label>
        <div class="panel-actions">
          <button type="button" class="btn btn-secondary" data-act="close">Cancel</button>
          <button type="submit" class="btn btn-primary" ${this.busy ? "disabled" : ""}>${this.busy ? "Starting…" : `Start on ${esc(device)}`}</button>
        </div>
      </form>`;
    } else {
      const liveSessions = (store.state.remoteSessions || []).filter(r => r.device === device && (!this.historyState.project || r.project === this.historyState.project));
      const liveIds = new Set((store.state.remoteSessions || []).filter(r => r.device === device).map(r => r.id));
      const archivedSessions = (this.historyState.sessions || []).filter(s => !s.live && !liveIds.has(s.sessionId));

      const activeSection = liveSessions.length ? `<section class="panel-section">
        <div class="panel-section-title">Active (${liveSessions.length})</div>
        ${liveSessions.map(r => `<div class="history-entry">
          <button type="button" class="history-entry-head" data-act="open-live" data-id="${esc(r.id)}">
            <span class="history-main"><strong>${esc(r.title)}</strong>${r.project ? `<small>${esc(r.project)}</small>` : ""}</span>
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
                    <small>${esc([item.project, shortWhen(item.updatedAt), `${item.messageCount} msgs`].filter(Boolean).join(" · "))}</small>
                  </span>
                </button>
                ${canSpawn ? `<button type="button" class="btn btn-secondary btn-sm" data-act="resume-history" data-id="${esc(item.sessionId)}" ${this.busy ? "disabled" : ""}>Resume</button>` : ""}
              </div>`).join("");

      bodyHtml = `${errBanner}${activeSection}<section class="panel-section">
        <div class="panel-section-title">Archived History (read-only)</div>
        ${filterBar}
        <div class="machine-history-results">${histBody}</div>
      </section>`;
    }

    setHTML(body, bodyHtml);
    body.scrollTop = scrollTop;
    this.restoreFocus(focus);
  }

  signInsHtml(device) {
    const { loading, error, status } = this.signIns;
    if (loading) return `<div class="panel-empty">Checking ${esc(device)}…</div>`;
    if (error) return `<div class="panel-error">${esc(error)}</div>`;
    if (!status) return "";
    const detail = !status.installed ? `agy is not installed on ${device}.`
      : status.signedIn ? `Signed in${status.account ? ` as ${status.account}` : ""}` : "Not signed in";
    const flow = this.flow;
    const url = flow?.notification?.type === "auth_url" ? flow.notification.url : null;
    const steps = !flow ? "" : `<div class="auth-flow-card">
      <div class="auth-flow-head"><strong>Sign in on ${esc(device)}</strong><button type="button" class="ghost-btn" data-act="sign-in-cancel" aria-label="Cancel sign-in">×</button></div>
      ${url ? `<div class="auth-note">${esc(flow.notification.instructions)} <a href="${esc(url)}" target="_blank" rel="noopener">Open authorization page</a></div>` : ""}
      ${flow.prompt ? `<form class="panel-form" data-sign-in-form><label class="field"><span>${esc(flow.prompt.message)}</span><input type="text" name="code" autocomplete="off" placeholder="${esc(flow.prompt.placeholder || "")}" required></label><div class="panel-actions"><button type="submit" class="btn btn-primary">Submit</button></div></form>`
        : `<div class="auth-note">Waiting for ${esc(device)}…</div>`}
    </div>`;
    const button = status.installed && !flow
      ? `<button type="button" class="btn ${status.signedIn ? "btn-secondary" : "btn-primary"} btn-sm" data-act="sign-in" ${this.busy ? "disabled" : ""}>${status.signedIn ? "Sign in again" : "Sign in"}</button>` : "";
    return `<section class="panel-section"><div class="history-entry sign-in-entry"><span class="history-main"><strong>Antigravity</strong><small>${esc(detail)}</small></span>${button}</div>${steps}</section>`;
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
    const { dialog, head, tabsHost, body } = this.ensureFrame();
    const scrollTop = body.scrollTop;
    const focus = this.captureFocus();

    dialog.setAttribute("aria-label", "Continue chat in project");
    setHTML(head, `<button type="button" class="ghost-btn session-picker-back" data-act="close" aria-label="Close" title="Close">${icon("chevronLeft")}</button>
      <div class="panel-head-title"><div class="modal-title">${esc(grad.title || "Chat")}</div><div class="session-picker-subtitle">Continue in project</div></div>`);
    tabsHost.hidden = true;
    setHTML(tabsHost, "");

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
              : `<input type="text" name="project" data-grad-project placeholder="Project name" value="${esc(this.gradProject)}" required>`}
          </label>
          <div class="panel-actions">
            <button type="button" class="btn btn-secondary" data-act="close">Cancel</button>
            <button type="submit" class="btn btn-primary" ${this.busy ? "disabled" : ""}>${this.busy ? "Continuing…" : "Continue in project"}</button>
          </div>
        </form>`;

    setHTML(body, `${errBanner}${content}`);
    body.scrollTop = scrollTop;
    this.restoreFocus(focus);
  }
}

customElements.define("pi-machine-panel", PiMachinePanel);
