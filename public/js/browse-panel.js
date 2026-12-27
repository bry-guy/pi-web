import { api } from "./api.js";
import { openNew } from "./new-panel.js";
import { esc, icon, machineDot, newPiProject, openSpawnedRemoteSession, restoreConversation, roleStateLabel, selectArchivedSession, selectChat, selectSession } from "./shell.js";
import { NO_PROJECT, roleName, roleRuns, targetsFor, workModel } from "./sidebar-model.js";
import { setHTML, store } from "./store.js";

function timeValue(value) {
  const ts = Date.parse(String(value || ""));
  return Number.isFinite(ts) ? ts : 0;
}

export function formatWhen(value) {
  const ts = timeValue(value);
  if (!ts) return "";
  const mins = Math.max(0, Math.round((Date.now() - ts) / 60_000));
  if (mins < 60) return `${mins || 1}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(ts).toLocaleDateString();
}

export function openBrowse({ tab = "closed", q = "", source = "all", project = "" } = {}) {
  store.set({ browsePanel: { tab, q, source, project }, drawerOpen: false });
}

class PiBrowsePanel extends HTMLElement {
  connectedCallback() {
    this.shown = false;
    this.reset();
    this.unsub = store.subscribe(w => { if (w === "state") this.render(); });
    this.addEventListener("click", e => void this.onClick(e));
    this.addEventListener("input", e => this.onInput(e));
    this.render();
  }
  disconnectedCallback() { this.unsub?.(); }

  reset() {
    this.history = { loading: false, loadedKey: null, items: [], errors: [], reqId: (this.history?.reqId || 0) + 1 };
    this.busyId = null;
    this.error = null;
  }

  close() {
    this.reset();
    store.set({ browsePanel: null });
  }

  onInput(e) {
    if (!e.target.matches("[data-browse-search]")) return;
    const panel = store.state.browsePanel;
    if (!panel) return;
    store.state.browsePanel = { ...panel, q: e.target.value };
    this.renderBody();
  }

  async loadHistory(force = false) {
    const machines = (store.state.remoteMachines || []).filter(m => m.online !== false && m.capabilities?.history);
    // Asked for by project, so its older sessions are found too, not only those among each machine's latest.
    const project = store.state.browsePanel?.project || "";
    const key = JSON.stringify([project, ...machines.map(m => m.device).sort()]);
    if (!force && this.history.loadedKey === key) return;
    const reqId = ++this.history.reqId;
    this.history = { loading: machines.length > 0, loadedKey: key, items: [], errors: [], reqId };
    this.renderBody();
    if (!machines.length) return;
    const results = await Promise.allSettled(
      machines.map(async m => {
        const res = await api.machineHistory(m.device, { project, limit: 60 });
        return (Array.isArray(res?.sessions) ? res.sessions : []).map(item => ({ ...item, device: m.device }));
      }),
    );
    if (this.history.reqId !== reqId || !store.state.browsePanel) return;
    const items = [];
    const errors = [];
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (r.status === "fulfilled") items.push(...r.value);
      else errors.push(`${machines[i].device}: ${r.reason?.message || "history unavailable"}`);
    }
    this.history = { loading: false, loadedKey: key, items, errors, reqId };
    this.renderBody();
  }

  async onClick(e) {
    if (e.target === this.querySelector(".session-picker-scrim")) { this.close(); return; }
    const t = e.target.closest("[data-act], [data-browse-tab], [data-browse-source]");
    if (!t) return;
    const panel = store.state.browsePanel;
    if (!panel) return;

    if (t.dataset.browseTab) {
      store.set({ browsePanel: { ...panel, tab: t.dataset.browseTab, project: "" } });
      return;
    }
    if (t.dataset.browseSource) {
      store.set({ browsePanel: { ...panel, source: t.dataset.browseSource, project: "" } });
      return;
    }

    const act = t.dataset.act;
    if (act === "close") { this.close(); return; }
    if (act === "refresh-history") { void this.loadHistory(true); return; }
    if (act === "clear-project-filter") { store.set({ browsePanel: { ...panel, project: "" } }); return; }

    if (act === "restore-chat") {
      e.stopPropagation();
      const id = t.dataset.id;
      if (!id || this.busyId) return;
      this.busyId = id;
      this.error = null;
      this.renderBody();
      try {
        const res = await restoreConversation(id);
        if (res) {
          const pid = t.dataset.pid;
          this.close();
          if (pid) selectSession(pid, id, { showOperation: true });
          else selectChat(id);
        }
      } finally {
        this.busyId = null;
        if (store.state.browsePanel) this.renderBody();
      }
      return;
    }

    if (act === "open-archived") {
      const device = t.dataset.device;
      const sessionId = t.dataset.sessionId;
      const item = this.history.items.find(x => x.device === device && x.sessionId === sessionId);
      if (!item) return;
      this.close();
      void selectArchivedSession(device, item);
      return;
    }

    if (act === "resume-archived") {
      e.stopPropagation();
      const device = t.dataset.device;
      const sessionId = t.dataset.sessionId;
      const item = this.history.items.find(x => x.device === device && x.sessionId === sessionId);
      if (!device || !sessionId || this.busyId) return;
      this.busyId = `${device}:${sessionId}`;
      this.error = null;
      this.renderBody();
      try {
        const res = await api.resumeOnMachine(device, sessionId);
        this.close();
        openSpawnedRemoteSession({
          sessionId: res?.sessionId || sessionId,
          device,
          cwd: res?.cwd || item?.cwd || "",
          project: item?.project || null,
          title: item?.title || "Resumed session",
        });
      } catch (err) {
        this.error = err?.message || err?.error || "Could not resume session.";
      } finally {
        this.busyId = null;
        if (store.state.browsePanel) this.renderBody();
      }
      return;
    }

    if (act === "open-legacy") {
      this.close();
      selectSession(t.dataset.pid, t.dataset.id, { showOperation: true });
      return;
    }

    if (act === "project-new") {
      const project = t.dataset.project;
      this.close();
      openNew({ project });
      return;
    }

    if (act === "project-closed") {
      store.set({ browsePanel: { ...panel, tab: "closed", project: t.dataset.project, source: "all" } });
      return;
    }

    if (act === "add-project") {
      this.close();
      if (store.state.piProjectsEnabled) void newPiProject();
      else store.set({ repoPickerOpen: true, drawerOpen: false });
      return;
    }

    if (act === "machine-new") {
      const device = t.dataset.device;
      this.close();
      openNew({ project: NO_PROJECT, target: `machine:${device}` });
      return;
    }

    if (act === "machine-panel") {
      const device = t.dataset.device;
      this.close();
      store.set({ machinePanel: { device, tab: "history", project: "" }, drawerOpen: false });
      return;
    }

    if (act === "connect-machine") {
      this.close();
      store.set({ view: "settings", settingsCategory: "sync", drawerOpen: false });
      return;
    }

    if (act === "open-role") {
      this.close();
      store.set({ rolePanel: t.dataset.id, drawerOpen: false });
      return;
    }

    if (act === "open-prime") {
      const agent = t.dataset.agent;
      this.close();
      store.set({ primePanelAgent: agent, drawerOpen: false });
    }
  }

  render() {
    const panel = store.state.browsePanel;
    if (!panel) {
      if (this.shown) { this.shown = false; this.reset(); this.innerHTML = ""; }
      return;
    }
    if (!this.shown) {
      this.shown = true;
      this.innerHTML = `<div class="session-picker-scrim"><section class="session-picker machine-modal browse-panel" role="dialog" aria-modal="true" aria-label="History">
        <div class="session-picker-head">
          <div class="panel-head-title"><div class="modal-title">History</div></div>
          <button type="button" class="ghost-btn" data-act="close" aria-label="Close" title="Close">${icon("close")}</button>
        </div>
        <div class="browse-tabs" data-browse-tabs></div>
        <div class="session-picker-body browse-body" data-browse-body></div>
      </section></div>`;
    }
    if (panel.tab === "closed") void this.loadHistory(false);
    this.renderTabs();
    this.renderBody();
  }

  renderTabs() {
    const panel = store.state.browsePanel;
    if (!panel) return;
    const s = store.state;
    const tabs = [
      ["closed", "Closed"],
      ["projects", "Projects"],
      ["machines", "Machines"],
    ];
    if ((s.roles || []).length > 0) tabs.push(["roles", "Roles"]);
    if ((s.primes || []).length > 0) tabs.push(["primes", "Primes"]);
    const activeTab = tabs.some(([id]) => id === panel.tab) ? panel.tab : "closed";
    setHTML(this.querySelector("[data-browse-tabs]"), `<div class="segmented browse-segmented" role="tablist">${tabs.map(([id, label]) =>
      `<button type="button" role="tab" data-browse-tab="${id}" aria-selected="${id === activeTab}" aria-pressed="${id === activeTab}">${label}</button>`
    ).join("")}</div>`);
  }

  renderBody() {
    const panel = store.state.browsePanel;
    const body = this.querySelector("[data-browse-body]");
    if (!panel || !body) return;
    const s = store.state;
    const tab = panel.tab || "closed";

    if (tab === "closed") {
      const q = (panel.q || "").trim().toLowerCase();
      const source = panel.source || "all";
      const projectFilter = panel.project || "";
      const liveIds = new Set((s.remoteSessions || []).map(r => r.id));
      const machinesWithHistory = (s.remoteMachines || []).filter(m => m.online !== false && m.capabilities?.history);

      const entries = [];
      for (const chat of s.endedChats || []) {
        entries.push({
          kind: "chat",
          id: chat.id,
          title: chat.title || "Closed chat",
          source: "chats",
          meta: "Chat",
          project: null,
          updatedAt: chat.activityAt || chat.updatedAt || "",
        });
      }
      for (const role of s.roles || []) {
        for (const run of roleRuns(s, role)) {
          if (run.closed) entries.push({ ...run, kind: "run", source: "roles", meta: `${roleName(role)} · ${role.project}`, project: role.project });
        }
      }
      for (const item of this.history.items || []) {
        if (!item?.sessionId || liveIds.has(item.sessionId)) continue;
        entries.push({
          kind: "machine",
          id: item.sessionId,
          device: item.device,
          title: item.title || "Session",
          source: item.device,
          meta: [item.device, item.project].filter(Boolean).join(" · "),
          project: item.project || null,
          updatedAt: item.updatedAt || "",
        });
      }
      entries.sort((a, b) => timeValue(b.updatedAt) - timeValue(a.updatedAt));

      const filtered = entries.filter(e => {
        if (projectFilter && e.project !== projectFilter) return false;
        if (source !== "all" && e.source !== source) return false;
        if (!q) return true;
        return `${e.title} ${e.meta}`.toLowerCase().includes(q);
      });

      const chips = [
        ["all", "All"],
        ["chats", "Chats"],
        ...((s.roles || []).length ? [["roles", "Roles"]] : []),
        ...machinesWithHistory.map(m => [m.device, m.device]),
      ];

      const searchEl = body.querySelector("[data-browse-search]");
      const preserveInput = !!searchEl;
      if (!preserveInput) {
        body.innerHTML = `<div class="browse-controls"><input type="search" class="modal-filter" data-browse-search placeholder="Filter closed sessions…" aria-label="Filter closed sessions" value="${esc(panel.q || "")}"></div><div data-browse-project></div><div data-browse-chips></div><div data-browse-list></div>`;
      } else if (searchEl.value !== (panel.q || "")) {
        searchEl.value = panel.q || "";
      }

      setHTML(body.querySelector("[data-browse-chips]"), `<div class="choice-chips browse-filter-chips">${chips.map(([val, label]) =>
        `<button type="button" class="choice-chip" data-browse-source="${esc(val)}" aria-pressed="${val === source}">${esc(label)}</button>`
      ).join("")}</div>`);
      const prime = projectFilter && (s.primes || []).find(p => p.project === projectFilter || p.name === projectFilter);
      setHTML(body.querySelector("[data-browse-project]"), projectFilter ? `<div class="browse-project"><strong>${esc(projectFilter)}</strong><button type="button" class="link-btn" data-act="clear-project-filter">All projects</button>${prime ? `<button type="button" class="link-btn" data-act="open-prime" data-agent="${esc(prime.agent)}">Runs and memory</button>` : ""}${targetsFor(s, projectFilter).some(t => !t.disabled) ? `<button type="button" class="btn btn-primary" data-act="project-new" data-project="${esc(projectFilter)}">New session</button>` : ""}</div>` : "");

      const rows = filtered.map(item => {
        const when = formatWhen(item.updatedAt);
        if (item.kind !== "machine") {
          const busy = this.busyId === item.id;
          return `<div class="browse-row"><div class="browse-row-main"><div class="browse-row-title">${esc(item.title)}</div><div class="browse-row-sub">${esc([item.meta, when].filter(Boolean).join(" · "))}</div></div><div class="browse-row-actions"><button type="button" class="btn btn-secondary" data-act="restore-chat" data-id="${esc(item.id)}" ${item.pid ? `data-pid="${esc(item.pid)}"` : ""} ${busy ? "disabled" : ""}>${busy ? "Opening…" : "Open"}</button></div></div>`;
        }
        const key = `${item.device}:${item.id}`;
        const busy = this.busyId === key;
        return `<div class="browse-row browse-row-clickable" role="button" tabindex="0" data-act="open-archived" data-device="${esc(item.device)}" data-session-id="${esc(item.id)}"><div class="browse-row-main"><div class="browse-row-title">${esc(item.title)}</div><div class="browse-row-sub">${esc([item.meta, when].filter(Boolean).join(" · "))}</div></div><div class="browse-row-actions"><button type="button" class="btn btn-secondary" data-act="resume-archived" data-device="${esc(item.device)}" data-session-id="${esc(item.id)}" ${busy ? "disabled" : ""}>${busy ? "Resuming…" : "Resume"}</button></div></div>`;
      });

      const status = this.error ? `<div class="panel-error" role="alert">${esc(this.error)}</div>` : "";
      const errs = this.history.errors.length ? `<div class="panel-hint">${esc(this.history.errors.join("; "))}</div>` : "";
      const empty = this.history.loading
        ? `<div class="panel-empty">Loading machine history…</div>`
        : `<div class="panel-empty">${q || projectFilter ? "No matching closed sessions." : "No closed sessions yet."}</div>`;
      setHTML(body.querySelector("[data-browse-list]"), `${status}${errs}${rows.length ? `<div class="browse-list">${rows.join("")}</div>` : empty}`);
      return;
    }

    if (tab === "projects") {
      const { projects, idleProjects } = workModel(s, { includeLegacy: false, streaming: id => store.transcript(id).streaming });
      const activeByName = new Map(projects.map(p => [p.name, p.items.length]));
      const allNames = [...new Set([...projects.map(p => p.name), ...idleProjects])].sort((a, b) => a.localeCompare(b));
      const historyProjects = new Set((s.remoteMachines || []).filter(m => m.capabilities?.history).flatMap(m => (m.projects || []).map(p => p.name)));

      const rows = allNames.map(name => {
        const count = activeByName.get(name) || 0;
        const sub = count ? `${count} open session${count === 1 ? "" : "s"}` : "No open sessions";
        const pastBtn = historyProjects.has(name)
          ? `<button type="button" class="btn btn-ghost" data-act="project-closed" data-project="${esc(name)}">Closed</button>`
          : "";
        return `<div class="browse-row"><div class="browse-row-main"><div class="browse-row-title">${esc(name)}</div><div class="browse-row-sub">${esc(sub)}</div></div><div class="browse-row-actions">${pastBtn}<button type="button" class="btn btn-secondary" data-act="project-new" data-project="${esc(name)}">New</button></div></div>`;
      });

      const legacyItems = [];
      const liveIds = new Set((s.remoteSessions || []).map(r => r.id));
      const roleWorkspaces = new Set((s.roles || []).map(r => r.workspace).filter(Boolean));
      for (const p of s.projects || []) {
        if (roleWorkspaces.has(p.workspace)) continue;
        for (const n of p.sessions || []) {
          if (liveIds.has(n.id) || n.agentKind === "run") continue;
          legacyItems.push({ id: n.id, pid: p.id, title: n.title, project: p.group || p.name, updatedAt: n.activityAt || n.updatedAt });
        }
      }
      const legacyBlock = legacyItems.length
        ? `<div class="browse-subhead">Legacy cloud sessions</div><div class="browse-list">${legacyItems.slice(0, 12).map(item =>
          `<div class="browse-row browse-row-clickable" role="button" tabindex="0" data-act="open-legacy" data-pid="${esc(item.pid)}" data-id="${esc(item.id)}"><div class="browse-row-main"><div class="browse-row-title">${esc(item.title)}</div><div class="browse-row-sub">${esc([item.project, "cloud", formatWhen(item.updatedAt)].filter(Boolean).join(" · "))}</div></div></div>`
        ).join("")}</div>`
        : "";

      setHTML(body, `<div class="browse-list">${rows.join("") || `<div class="panel-empty">No projects yet.</div>`}</div>${legacyBlock}<div class="browse-footer"><button type="button" class="btn btn-secondary" data-act="add-project">${icon("plus")}<span>Add project</span></button></div>`);
      return;
    }

    if (tab === "machines") {
      const { machines } = workModel(s, { includeLegacy: false, streaming: id => store.transcript(id).streaming });
      const rows = machines.map(m => {
        const status = m.online ? (m.items.length ? `Online · ${m.items.length} open` : "Online · idle") : "Offline";
        const newBtn = m.online && m.capabilities?.spawn
          ? `<button type="button" class="btn btn-secondary" data-act="machine-new" data-device="${esc(m.device)}">New session</button>`
          : "";
        return `<div class="browse-row"><div class="browse-row-main"><div class="browse-row-title">${machineDot(m.device)}${esc(m.device)}</div><div class="browse-row-sub">${esc(status)}</div></div><div class="browse-row-actions"><button type="button" class="btn btn-ghost" data-act="machine-panel" data-device="${esc(m.device)}">History</button>${newBtn}</div></div>`;
      });
      setHTML(body, `<div class="browse-list">${rows.join("") || `<div class="panel-empty">No machines connected.</div>`}</div><div class="browse-footer"><button type="button" class="btn btn-secondary" data-act="connect-machine">Connect machine…</button></div>`);
      return;
    }

    if (tab === "roles") {
      const rows = (s.roles || []).map(role => ({ role, runs: roleRuns(s, role) }))
        .sort((a, b) => timeValue(b.runs[0]?.updatedAt) - timeValue(a.runs[0]?.updatedAt))
        .map(({ role, runs }) => {
          const sub = [role.project, runs.length ? `${runs.length} run${runs.length === 1 ? "" : "s"}` : "No runs yet", formatWhen(runs[0]?.updatedAt) || (role.workspace ? roleStateLabel(role) : "")].filter(Boolean).join(" · ");
          return `<div class="browse-row browse-row-clickable" role="button" tabindex="0" data-act="open-role" data-id="${esc(role.id)}"><div class="browse-row-main"><div class="browse-row-title">${esc(roleName(role))}</div><div class="browse-row-sub">${esc(sub)}</div></div><div class="browse-row-actions"><button type="button" class="btn btn-ghost" data-act="open-role" data-id="${esc(role.id)}">Runs &amp; access</button></div></div>`;
        });
      setHTML(body, `<div class="browse-list">${rows.join("")}</div>`);
      return;
    }

    if (tab === "primes") {
      const rows = (s.primes || []).map(p => {
        const name = p.name || p.agent;
        const status = p.pendingApprovals > 0
          ? `${p.pendingApprovals} approval${p.pendingApprovals === 1 ? "" : "s"} waiting`
          : p.running ? "Running" : (p.description || p.schedule || "Idle");
        return `<div class="browse-row browse-row-clickable" role="button" tabindex="0" data-act="open-prime" data-agent="${esc(name)}"><div class="browse-row-main"><div class="browse-row-title">${esc(name)}</div><div class="browse-row-sub">${esc(status)}</div></div><div class="browse-row-actions"><button type="button" class="btn btn-ghost" data-act="open-prime" data-agent="${esc(name)}">Runs &amp; memory</button></div></div>`;
      });
      setHTML(body, `<div class="browse-list">${rows.join("") || `<div class="panel-empty">No primes configured.</div>`}</div>`);
    }
  }
}

customElements.define("pi-browse-panel", PiBrowsePanel);
