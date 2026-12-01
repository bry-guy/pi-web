import { api, refreshWorkers } from "./api.js";
import { renderMarkdown } from "./markdown.js";
import { cancelFollowUp, esc, icon, openPrime, openRun, openingRuns, runWhen, selectSession, unlisted, workerStateLabel } from "./shell.js";
import { setHTML, store, toast } from "./store.js";
import { workerAction, workerCard } from "./workers.js";

class PiPrimePanel extends HTMLElement {
  connectedCallback() {
    this.loadedAgent = null;
    this.tab = "workflows";
    this.loading = false;
    this.error = null;
    this.overview = null;
    this.memory = null;
    this.busyActions = new Set();
    this.openTopics = new Map();
    this.workerOpen = false;
    this.unsub = store.subscribe(w => { if (w === "state") this.render(); });
    this.onKeydown = e => {
      if (e.key === "Escape" && store.state.primePanelAgent) {
        e.preventDefault();
        store.set({ primePanelAgent: null });
      }
    };
    document.addEventListener("keydown", this.onKeydown);
    this.addEventListener("click", e => void this.onClick(e));
    this.addEventListener("toggle", e => {
      if (e.target.matches?.("[data-prime-worker]")) this.workerOpen = e.target.open;
    }, true);
    this.render();
  }

  disconnectedCallback() {
    this.unsub?.();
    document.removeEventListener("keydown", this.onKeydown);
  }

  prime(agent = store.state.primePanelAgent) {
    return (store.state.primes || []).find(p => p.agent === agent) || null;
  }

  primeProject(prime) {
    if (!prime?.project) return null;
    return (store.state.projects || []).find(p => p.id === `pp-${prime.project}` || p.group === prime.project || p.name === prime.project) || null;
  }

  async load(agent) {
    this.loading = true;
    this.error = null;
    this.openTopics.clear();
    this.render();
    try {
      const [overview, memory] = await Promise.all([
        api.primeRunnerOverview(agent).catch(e => ({ configured: false, primes: [], runs: [], error: e.message })),
        api.primeMemory(agent).catch(e => ({ configured: false, core: null, topics: [], inboxCount: 0, error: e.message })),
        refreshWorkers().catch(() => {}),
      ]);
      if (store.state.primePanelAgent !== agent) return;
      this.overview = overview;
      this.memory = memory;
    } catch (err) {
      if (store.state.primePanelAgent !== agent) return;
      this.error = err?.message || String(err);
    } finally {
      if (store.state.primePanelAgent === agent) {
        this.loading = false;
        this.render();
      }
    }
  }

  async onClick(e) {
    const agent = store.state.primePanelAgent;
    if (!agent) return;
    if (e.target === this.querySelector(".session-picker-scrim") || e.target.closest("[data-act='close-prime-panel']")) {
      store.set({ primePanelAgent: null });
      return;
    }
    const tabBtn = e.target.closest("[data-act='prime-tab']");
    if (tabBtn) {
      this.tab = tabBtn.dataset.tab || "workflows";
      this.render();
      return;
    }
    if (e.target.closest("[data-act='prime-open-chat']")) {
      const opened = await openPrime(agent);
      if (opened) store.set({ primePanelAgent: null });
      return;
    }
    if (e.target.closest("[data-act='refresh-prime-panel']")) {
      await this.load(agent);
      return;
    }
    const runRow = e.target.closest("[data-act='prime-run']");
    if (runRow) {
      const opened = await openRun(runRow.dataset.id);
      if (opened) store.set({ primePanelAgent: null });
      return;
    }
    const sessionRow = e.target.closest("[data-act='prime-session']");
    if (sessionRow) {
      selectSession(sessionRow.dataset.pid, sessionRow.dataset.id, { showOperation: true });
      store.set({ primePanelAgent: null });
      return;
    }
    const cancelBtn = e.target.closest("[data-act='cancel-follow-up']");
    if (cancelBtn) {
      e.stopPropagation();
      await this.runAction(`followup:${cancelBtn.dataset.id}`, async () => {
        await cancelFollowUp(cancelBtn.dataset.agent, cancelBtn.dataset.id);
      }, err => toast(`Could not cancel follow-up: ${err.message || err}`, "error"));
      return;
    }
    const workerBtn = e.target.closest("[data-act$='-worker']");
    if (workerBtn) {
      if (["restart-worker", "reset-worker"].includes(workerBtn.dataset.act)) store.set({ primePanelAgent: null });
      await workerAction(workerBtn.dataset.act, workerBtn.dataset.name, workerBtn.dataset.pinned === "1", (message, kind) => toast(message, kind === "error" ? "error" : "info"));
      return;
    }
    if (e.target.closest("[data-act='prime-run-now']")) {
      await this.runAction("run-now", async () => {
        await api.primeRunNow(agent);
        toast(`Started ${agent} check`);
        await this.load(agent);
      }, err => toast(`Could not start ${agent}: ${err.message || err}`, "error"));
      return;
    }
    if (e.target.closest("[data-act='prime-consolidate']")) {
      await this.runAction("consolidate", async () => {
        await api.primeConsolidate(agent);
        toast(`Consolidated ${agent} memory`);
        await this.load(agent);
      }, err => toast(`Consolidation failed: ${err.message || err}`, "error"));
      return;
    }
    const wfBtn = e.target.closest("[data-act='prime-run-workflow']");
    if (wfBtn) {
      const workflow = wfBtn.dataset.workflow;
      const inputEl = this.querySelector(`[data-wf-input="${workflow}"]`);
      let input = {};
      if (inputEl && inputEl.value.trim()) {
        try { input = JSON.parse(inputEl.value.trim()); }
        catch { toast("Workflow input must be valid JSON", "error"); return; }
      }
      await this.runAction(`wf:${workflow}`, async () => {
        await api.primeRunWorkflow(agent, workflow, input);
        toast(`Started ${workflow}`);
        await this.load(agent);
      }, err => toast(`Could not start ${workflow}: ${err.message || err}`, "error"));
      return;
    }
    const decideBtn = e.target.closest("[data-act='prime-approve'], [data-act='prime-reject']");
    if (decideBtn) {
      const runId = decideBtn.dataset.runId;
      const approve = decideBtn.dataset.act === "prime-approve";
      await this.runAction(`decide:${runId}`, async () => {
        if (approve) await api.primeApproveRun(runId);
        else await api.primeRejectRun(runId);
        toast(`${approve ? "Approved" : "Rejected"} ${runId}`);
        await this.load(agent);
      }, err => toast(`Decision failed: ${err.message || err}`, "error"));
      return;
    }
    const topicBtn = e.target.closest("[data-act='prime-topic']");
    if (topicBtn) {
      const slug = topicBtn.dataset.slug;
      if (this.openTopics.has(slug)) {
        this.openTopics.delete(slug);
        this.render();
        return;
      }
      this.openTopics.set(slug, { loading: true, content: null, error: null });
      this.render();
      try {
        const res = await api.primeMemoryTopic(agent, slug);
        this.openTopics.set(slug, { loading: false, content: res.content || "", error: null });
      } catch (err) {
        this.openTopics.set(slug, { loading: false, content: null, error: err.message || String(err) });
      }
      this.render();
    }
  }

  async runAction(key, work, onError) {
    if (this.busyActions.has(key)) return;
    this.busyActions.add(key);
    this.render();
    try { await work(); } catch (err) { onError(err); } finally {
      this.busyActions.delete(key);
      this.render();
    }
  }

  renderWorkflowsSection(agent) {
    if (!this.overview?.configured) return "";
    const meta = (this.overview.primes || []).find(p => p.name === agent) || {};
    const workflows = meta.workflows || [];
    const runs = this.overview.runs || [];
    const runningNow = this.busyActions.has("run-now");
    const wfHtml = workflows.length
      ? workflows.map(w => {
          const running = this.busyActions.has(`wf:${w.name}`);
          return `<div class="prime-card">
          <div class="prime-card-head"><strong>${esc(w.name)}</strong><button class="btn btn-secondary" data-act="prime-run-workflow" data-workflow="${esc(w.name)}" ${running ? `disabled aria-busy="true"` : ""}>${running ? "Starting…" : "Run"}</button></div>
          ${w.description ? `<div class="prime-card-sub">${esc(w.description)}</div>` : ""}
          <input class="prime-wf-input" type="text" data-wf-input="${esc(w.name)}" placeholder='Optional JSON input'>
        </div>`;
        }).join("")
      : "";

    const wfRunsHtml = runs.length
      ? `<section class="session-history"><div class="session-context-heading session-history-heading"><span>Workflow runs</span><span>${runs.length}</span></div>${runs.map(r => {
          const pending = (r.approvals || []).find(a => a.status === "pending");
          const deciding = this.busyActions.has(`decide:${r.run_id}`);
          return `<div class="prime-card" data-run-status="${esc(r.status)}">
            <div class="prime-card-head">
              <strong>${esc(r.workflow === "__brief__" ? "Standing check" : r.workflow)}</strong>
              <span class="prime-status">${esc(r.status)}</span>
            </div>
            <div class="prime-card-sub mono">${esc(r.run_id)}</div>
            ${pending ? `<div class="prime-approval">
              <div class="prime-approval-prompt">${esc(pending.prompt)}</div>
              <div class="prime-approval-actions">
                <button class="btn btn-primary" data-act="prime-approve" data-run-id="${esc(r.run_id)}" ${deciding ? `disabled aria-busy="true"` : ""}>${deciding ? "Sending…" : "Approve"}</button>
                <button class="btn btn-secondary" data-act="prime-reject" data-run-id="${esc(r.run_id)}" ${deciding ? `disabled aria-busy="true"` : ""}>Reject</button>
              </div>
            </div>` : ""}
            ${r.error ? `<div class="logs-error">${esc(r.error)}</div>` : ""}
          </div>`;
        }).join("")}</section>`
      : "";

    return `
      <div class="prime-toolbar">
        <div class="prime-schedule">${meta.schedule ? `<span class="mono">${esc(meta.schedule)}</span> <span>${esc(meta.timeZone || "UTC")}</span>` : "On-demand prime"}</div>
        <button class="btn btn-primary" data-act="prime-run-now" ${runningNow ? `disabled aria-busy="true"` : ""}>${runningNow ? "Starting…" : "Run now"}</button>
      </div>
      ${wfHtml ? `<section class="session-history"><div class="session-context-heading"><span>Workflows</span></div>${wfHtml}</section>` : ""}
      ${wfRunsHtml}`;
  }

  renderActivityTab(agent) {
    const prime = this.prime(agent);
    const runnerSection = this.renderWorkflowsSection(agent);

    const followUps = prime?.followUps || [];
    const followUpsSection = followUps.length
      ? `<section class="session-history"><div class="session-context-heading session-history-heading"><span>Follow-ups</span><span>${followUps.length}</span></div>
        <div class="panel-rows">${followUps.map(f => {
          const cancelling = this.busyActions.has(`followup:${f.id}`);
          return `<div class="panel-row prime-follow-up" data-state="pending">
            <div class="panel-row-text"><strong class="lbl">${esc(f.note)}</strong><small class="when" title="${esc(f.due)}">follow-up · ${esc(runWhen(f.due))}</small></div>
            <button class="ghost-btn prime-cancel-btn" data-act="cancel-follow-up" data-agent="${esc(agent)}" data-id="${esc(f.id)}" title="Cancel this follow-up" aria-label="Cancel the follow-up due ${esc(runWhen(f.due))}" ${cancelling ? `disabled aria-busy="true"` : ""}>${icon("close")}</button>
          </div>`;
        }).join("")}</div></section>`
      : "";

    const runs = prime?.runs || [];
    const runsSection = `<section class="session-history"><div class="session-context-heading session-history-heading"><span>Runs</span><span>${runs.length}</span></div>
      ${runs.length
        ? `<div class="history-list">${runs.map(r => {
            const state = r.running ? "running" : r.failed ? "failed" : "done";
            const active = store.state.view === "chat" && store.state.sessionId === r.id && !store.state.chatId;
            const opening = openingRuns.has(r.id);
            const label = r.name || `Run ${runWhen(r.started)}`;
            return `<div class="history-entry"><button type="button" class="history-entry-head${active ? " active" : ""}${opening ? " busy" : ""}" data-act="prime-run" data-id="${esc(r.id)}" data-state="${state}" ${opening ? `disabled aria-busy="true"` : ""}>
              <span class="history-main"><strong class="lbl">${esc(label)}</strong><small title="${esc(r.started || "")}">${esc(state)} · ${esc(runWhen(r.started))}</small></span>
              <span class="history-status">${opening ? "Opening…" : `<span class="row-chev" aria-hidden="true">${icon("chevronRight")}</span>`}</span>
            </button></div>`;
          }).join("")}</div>`
        : `<div class="session-history-empty">No runs yet.</div>`}
    </section>`;

    const project = this.primeProject(prime);
    const otherSessions = (project?.sessions || []).filter(n => !unlisted(n) && n.id !== prime?.conversation);
    const otherSection = otherSessions.length
      ? `<section class="session-history"><div class="session-context-heading session-history-heading"><span>Other sessions</span><span>${otherSessions.length}</span></div>
        <div class="history-list">${otherSessions.map(n => `<div class="history-entry"><button type="button" class="history-entry-head" data-act="prime-session" data-id="${esc(n.id)}" data-pid="${esc(project.id)}">
          <span class="history-main"><strong>${esc(n.title)}</strong><small>${esc(n.when || "")}</small></span>
          <span class="history-status"><span class="row-chev" aria-hidden="true">${icon("chevronRight")}</span></span>
        </button></div>`).join("")}</div></section>`
      : "";

    const workerName = project?.workspace || prime?.project || null;
    const worker = workerName && (store.state.workers?.workspaces || []).find(item => item.name === workerName);
    const workerState = worker ? workerStateLabel(worker.state) : project?.workspaceState ? workerStateLabel(project.workspaceState) : null;
    const workerSection = workerName
      ? `<details class="panel-disclosure" data-prime-worker ${this.workerOpen ? "open" : ""}>
          <summary><span>Worker</span><span class="disclosure-right"><span class="disclosure-meta">${esc(workerState || "details")}</span><span class="bh-caret" aria-hidden="true">${icon("chevronRight")}</span></span></summary>
          <div class="panel-disclosure-body">${worker ? workerCard(worker, store.state.workers.usageAvailable, { canDelete: false }) : `<div class="session-history-empty">${esc(store.state.workersError || "Loading worker…")}</div>`}</div>
        </details>`
      : "";

    return `${runnerSection}${followUpsSection}${runsSection}${otherSection}${workerSection}`;
  }

  renderMemoryTab() {
    if (!this.memory?.configured) {
      return `<div class="session-history-empty">Canonical memory is not active on this prime yet.</div>`;
    }
    const coreHtml = this.memory.core
      ? `<div class="prime-memory-md">${renderMarkdown(this.memory.core)}</div>`
      : `<div class="session-history-empty"><code>canonical/core.md</code> is empty.</div>`;
    const topics = this.memory.topics || [];
    const topicsHtml = topics.length
      ? topics.map(t => {
          const opened = this.openTopics.get(t.slug);
          return `<div class="prime-topic">
            <button class="prime-topic-btn" data-act="prime-topic" data-slug="${esc(t.slug)}" aria-expanded="${Boolean(opened)}">
              <strong class="mono">${esc(t.slug)}</strong>
              <span>${esc(t.summary || "")}</span>
            </button>
            ${opened ? `<div class="prime-topic-body">${
              opened.loading ? "Loading…" : opened.error ? `<div class="logs-error">${esc(opened.error)}</div>` : `<div class="prime-memory-md">${renderMarkdown(opened.content || "")}</div>`
            }</div>` : ""}
          </div>`;
        }).join("")
      : `<div class="session-history-empty">No topic files yet.</div>`;
    const consolidating = this.busyActions.has("consolidate");
    const consolidateBtn = this.overview?.configured
      ? `<button class="btn btn-secondary" data-act="prime-consolidate" ${consolidating ? `disabled aria-busy="true"` : ""}>${consolidating ? "Consolidating…" : "Consolidate"}</button>`
      : "";
    return `
      <div class="prime-toolbar">
        <div>Pending inbox notes: <strong>${Number(this.memory.inboxCount || 0)}</strong></div>
        ${consolidateBtn}
      </div>
      <section class="session-history"><div class="session-context-heading"><span>Core</span></div>${coreHtml}</section>
      <section class="session-history"><div class="session-context-heading session-history-heading"><span>Topics</span><span>${topics.length}</span></div>${topicsHtml}</section>`;
  }

  render() {
    const agent = store.state.primePanelAgent;
    if (!agent) {
      this.loadedAgent = null;
      this.workerOpen = false;
      if (this.firstElementChild) {
        this.innerHTML = "";
        this.__html = null;
      }
      return;
    }
    if (this.loadedAgent !== agent) {
      this.loadedAgent = agent;
      this.tab = "workflows";
      queueMicrotask(() => void this.load(agent));
    }
    const prime = this.prime(agent);
    const inConversation = store.state.view === "chat" && !!prime?.conversation && store.state.sessionId === prime.conversation && !store.state.chatId;
    const headActions = `<div class="panel-head-actions">${inConversation ? "" : `<button class="btn btn-secondary" data-act="prime-open-chat">Open chat</button>`}<button class="ghost-btn" data-act="refresh-prime-panel" title="Refresh" aria-label="Refresh" ${this.loading ? "disabled" : ""}>${icon("refresh")}</button></div>`;
    const head = `<button class="ghost-btn session-picker-back" data-act="close-prime-panel" aria-label="Close" title="Close">${icon("chevronLeft")}</button><div class="panel-head-title"><div class="modal-title">${esc(agent)}</div><div class="session-picker-subtitle">Prime</div></div>${headActions}`;
    const tabs = `<div class="prime-tabs"><div class="segmented" role="tablist" aria-label="Prime views">
      <button role="tab" aria-selected="${this.tab === "workflows"}" aria-pressed="${this.tab === "workflows"}" data-act="prime-tab" data-tab="workflows">${this.overview?.configured ? "Workflows &amp; Runs" : "Activity"}</button>
      <button role="tab" aria-selected="${this.tab === "memory"}" aria-pressed="${this.tab === "memory"}" data-act="prime-tab" data-tab="memory">Memory</button>
    </div></div>`;
    const body = this.loading && !this.overview && !this.memory
      ? `<div class="session-history-empty">Loading ${esc(agent)}…</div>`
      : this.error
        ? `<div class="logs-error">${esc(this.error)}</div>`
        : this.tab === "memory" ? this.renderMemoryTab() : this.renderActivityTab(agent);

    if (!this.querySelector(".session-picker")) {
      this.innerHTML = `<div class="session-picker-scrim"><section class="session-picker prime-panel-modal" role="dialog" aria-modal="true"><div class="session-picker-head"></div><div class="prime-tabs-host"></div><div class="session-picker-body"></div></section></div>`;
      this.__html = null;
    }
    const dialog = this.querySelector(".session-picker");
    dialog.setAttribute("aria-label", `Prime ${agent}`);
    const scroller = this.querySelector(".session-picker-body");
    const scrollTop = scroller.scrollTop;
    setHTML(this.querySelector(".session-picker-head"), head);
    setHTML(this.querySelector(".prime-tabs-host"), tabs);
    setHTML(scroller, body);
    scroller.scrollTop = scrollTop;
  }
}

customElements.define("pi-prime-panel", PiPrimePanel);
