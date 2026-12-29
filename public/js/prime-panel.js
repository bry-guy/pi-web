import { api, refreshPrimes, refreshWorkers } from "./api.js";
import { renderMarkdown } from "./markdown.js";
import { esc, icon, openPrimeConversation, restoreConversation, runWhen, selectSession, workerStateLabel } from "./shell.js";
import { primeSessionsOf } from "./sidebar-model.js";
import { setHTML, store, toast } from "./store.js";
import { workerAction, workerCard } from "./workers.js";

const ACTIVE_RUN_STATUSES = new Set(["queued", "running", "waiting_approval"]);

function runLabel(run) {
  if (run.workflow === "__brief__") return "Standing check";
  if (run.workflow === "__follow_up__") return "Follow-up";
  return run.workflow || "Run";
}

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
    return (store.state.primes || []).find(p => (p.name || p.agent) === agent) || null;
  }

  primeProject(agent) {
    if (!agent) return null;
    return (store.state.projects || []).find(p => p.id === `pp-${agent}` || p.group === agent || p.name === agent) || null;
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
    if (e.target.closest("[data-act='open-prime-conversation']")) {
      store.set({ primePanelAgent: null });
      void openPrimeConversation(agent);
      return;
    }
    const sessBtn = e.target.closest("[data-act='open-prime-session']");
    if (sessBtn) {
      const { pid, id, closed } = sessBtn.dataset;
      if (!pid || !id) return;
      if (closed === "1") {
        await this.runAction(`session:${id}`, async () => {
          const res = await restoreConversation(id);
          if (res) {
            store.set({ primePanelAgent: null });
            selectSession(pid, id, { showOperation: true });
          }
        }, err => toast(`Could not open session: ${err.message || err}`, "error"));
      } else {
        store.set({ primePanelAgent: null });
        selectSession(pid, id, { showOperation: true });
      }
      return;
    }
    if (e.target.closest("[data-act='refresh-prime-panel']")) {
      await Promise.all([this.load(agent), refreshPrimes({ force: true })]);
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
        await Promise.all([this.load(agent), refreshPrimes({ force: true })]);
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
        await Promise.all([this.load(agent), refreshPrimes({ force: true })]);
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
        await Promise.all([this.load(agent), refreshPrimes({ force: true })]);
      }, err => toast(`Decision failed: ${err.message || err}`, "error"));
      return;
    }
    const cancelBtn = e.target.closest("[data-act='prime-cancel-run']");
    if (cancelBtn) {
      e.stopPropagation();
      const runId = cancelBtn.dataset.runId;
      await this.runAction(`cancel:${runId}`, async () => {
        await api.primeCancelRun(runId);
        toast(`Cancelled ${runId}`);
        await Promise.all([this.load(agent), refreshPrimes({ force: true })]);
      }, err => toast(`Could not cancel run: ${err.message || err}`, "error"));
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

  renderActivityTab(agent) {
    const prime = this.prime(agent);
    const meta = (this.overview?.primes || []).find(p => p.name === agent) || prime || {};
    const configured = Boolean(this.overview?.configured);
    const workflows = meta.workflows || [];
    const runs = this.overview?.runs || [];
    const runningNow = this.busyActions.has("run-now");

    let runnerSection = "";
    if (!configured && !this.loading) {
      runnerSection = `<div class="session-history-empty">Prime runner is not configured.</div>`;
    } else if (configured) {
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

      const followUps = runs.filter(r => r.workflow === "__follow_up__" && (r.status === "queued" || r.status === "running"));
      const followUpsHtml = followUps.length
        ? `<section class="session-history"><div class="session-context-heading session-history-heading"><span>Scheduled follow-ups</span><span>${followUps.length}</span></div>
          <div class="panel-rows">${followUps.map(r => {
            const cancelling = this.busyActions.has(`cancel:${r.run_id}`);
            const note = String(r.input?.note || "Scheduled follow-up");
            const due = r.input?.due || r.created_at || "";
            return `<div class="panel-row prime-follow-up" data-state="${esc(r.status)}">
              <div class="panel-row-text"><strong class="lbl">${esc(note)}</strong><small class="when" title="${esc(due)}">follow-up · ${esc(runWhen(due) || r.status)}</small></div>
              <button class="ghost-btn prime-cancel-btn" data-act="prime-cancel-run" data-run-id="${esc(r.run_id)}" title="Cancel this follow-up" aria-label="Cancel follow-up ${esc(r.run_id)}" ${cancelling ? `disabled aria-busy="true"` : ""}>${icon("close")}</button>
            </div>`;
          }).join("")}</div></section>`
        : "";

      const wfRunsHtml = `<section class="session-history"><div class="session-context-heading session-history-heading"><span>Runs</span><span>${runs.length}</span></div>${
        runs.length
          ? runs.map(r => {
              const pending = (r.approvals || []).find(a => a.status === "pending");
              const deciding = this.busyActions.has(`decide:${r.run_id}`);
              const cancelling = this.busyActions.has(`cancel:${r.run_id}`);
              const canCancel = ACTIVE_RUN_STATUSES.has(r.status);
              const note = r.workflow === "__follow_up__" && r.input?.note ? String(r.input.note).slice(0, 180) : "";
              return `<div class="prime-card" data-run-status="${esc(r.status)}">
                <div class="prime-card-head">
                  <strong>${esc(runLabel(r))}</strong>
                  <div class="prime-card-head-right">
                    <span class="prime-status">${esc(r.status)}</span>
                    ${canCancel ? `<button class="ghost-btn prime-cancel-btn" data-act="prime-cancel-run" data-run-id="${esc(r.run_id)}" title="Cancel run" aria-label="Cancel run ${esc(r.run_id)}" ${cancelling ? `disabled aria-busy="true"` : ""}>${icon("close")}</button>` : ""}
                  </div>
                </div>
                <div class="prime-card-sub mono">${esc(r.run_id)}${r.created_at ? ` · ${esc(runWhen(r.created_at))}` : ""}</div>
                ${note ? `<div class="prime-card-sub">${esc(note)}</div>` : ""}
                ${pending ? `<div class="prime-approval">
                  <div class="prime-approval-prompt">${esc(pending.prompt)}</div>
                  <div class="prime-approval-actions">
                    <button class="btn btn-primary" data-act="prime-approve" data-run-id="${esc(r.run_id)}" ${deciding ? `disabled aria-busy="true"` : ""}>${deciding ? "Sending…" : "Approve"}</button>
                    <button class="btn btn-secondary" data-act="prime-reject" data-run-id="${esc(r.run_id)}" ${deciding ? `disabled aria-busy="true"` : ""}>Reject</button>
                  </div>
                </div>` : ""}
                ${r.error ? `<div class="logs-error">${esc(r.error)}</div>` : ""}
              </div>`;
            }).join("")
          : `<div class="session-history-empty">No runs yet.</div>`
      }</section>`;

      runnerSection = `
        <div class="prime-toolbar">
          <div class="prime-schedule">${meta.schedule ? `<span class="mono">${esc(meta.schedule)}</span> <span>${esc(meta.timeZone || "UTC")}</span>` : "On-demand prime"}</div>
          <button class="btn btn-primary" data-act="prime-run-now" ${runningNow ? `disabled aria-busy="true"` : ""}>${runningNow ? "Starting…" : "Run now"}</button>
        </div>
        ${meta.description ? `<div class="prime-card-sub">${esc(meta.description)}</div>` : ""}
        ${wfHtml ? `<section class="session-history"><div class="session-context-heading"><span>Workflows</span></div>${wfHtml}</section>` : ""}
        ${followUpsHtml}
        ${wfRunsHtml}`;
    }

    const project = this.primeProject(agent);
    const workerName = project?.workspace || agent;
    const worker = workerName && (store.state.workers?.workspaces || []).find(item => item.name === workerName);
    const workerState = worker ? workerStateLabel(worker.state) : project?.workspaceState ? workerStateLabel(project.workspaceState) : null;
    const workerSection = workerName
      ? `<details class="panel-disclosure" data-prime-worker ${this.workerOpen ? "open" : ""}>
          <summary><span>Worker</span><span class="disclosure-right"><span class="disclosure-meta">${esc(workerState || "details")}</span><span class="bh-caret" aria-hidden="true">${icon("chevronRight")}</span></span></summary>
          <div class="panel-disclosure-body">${worker ? workerCard(worker, store.state.workers.usageAvailable, { canDelete: false }) : `<div class="session-history-empty">${esc(store.state.workersError || "Loading worker…")}</div>`}</div>
        </details>`
      : "";

    return `${runnerSection}${workerSection}`;
  }

  renderSessionsTab(agent) {
    const { conversation, ephemeral } = primeSessionsOf(store.state, agent);
    const activeId = store.inProject() ? store.state.sessionId : null;
    const convHtml = `<section class="session-history">
      <div class="session-context-heading"><span>Conversation</span></div>
      <div class="panel-rows">
        <button type="button" class="panel-row" data-act="open-prime-conversation" ${conversation && activeId === conversation.id ? `aria-current="true"` : ""}>
          <div class="panel-row-text"><strong class="lbl">${esc(conversation?.title || agent)}</strong><small class="when">${conversation ? (activeId === conversation.id ? "Open now" : (runWhen(conversation.updatedAt) || "Persistent conversation")) : "Start persistent conversation"}</small></div>
        </button>
      </div>
    </section>`;

    const kindLabel = k => ({ run: "run", agent: "worker call", session: "session" })[k] || k;
    const ephemHtml = `<section class="session-history">
      <div class="session-context-heading session-history-heading"><span>Runs &amp; worker calls</span><span>${ephemeral.length}</span></div>
      ${ephemeral.length
        ? `<div class="panel-rows">${ephemeral.map(item => {
            const busy = this.busyActions.has(`session:${item.id}`);
            const meta = [kindLabel(item.kind), item.closed ? "finished" : (item.streaming ? "running" : "open"), runWhen(item.updatedAt)].filter(Boolean).join(" · ");
            return `<button type="button" class="panel-row" data-act="open-prime-session" data-pid="${esc(item.pid)}" data-id="${esc(item.id)}" data-closed="${item.closed ? "1" : "0"}" ${activeId === item.id ? `aria-current="true"` : ""} ${busy ? `disabled aria-busy="true"` : ""}>
              <div class="panel-row-text"><strong class="lbl">${esc(item.title)}</strong><small class="when">${esc(busy ? "Opening…" : meta)}</small></div>
            </button>`;
          }).join("")}</div>`
        : `<div class="session-history-empty">No ephemeral runs or worker-call sessions yet.</div>`}
    </section>`;

    return `${convHtml}${ephemHtml}`;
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
    const headActions = `<div class="panel-head-actions"><button class="ghost-btn" data-act="refresh-prime-panel" title="Refresh" aria-label="Refresh" ${this.loading ? "disabled" : ""}>${icon("refresh")}</button></div>`;
    const head = `<button class="ghost-btn session-picker-back" data-act="close-prime-panel" aria-label="Close" title="Close">${icon("chevronLeft")}</button><div class="panel-head-title"><div class="modal-title">${esc(agent)}</div><div class="session-picker-subtitle">Prime</div></div>${headActions}`;
    const { ephemeral } = primeSessionsOf(store.state, agent);
    const tabs = `<div class="prime-tabs"><div class="segmented" role="tablist" aria-label="Prime views">
      <button role="tab" aria-selected="${this.tab === "workflows"}" aria-pressed="${this.tab === "workflows"}" data-act="prime-tab" data-tab="workflows">Workflows &amp; Runs</button>
      <button role="tab" aria-selected="${this.tab === "sessions"}" aria-pressed="${this.tab === "sessions"}" data-act="prime-tab" data-tab="sessions">Sessions${ephemeral.length ? ` (${ephemeral.length})` : ""}</button>
      <button role="tab" aria-selected="${this.tab === "memory"}" aria-pressed="${this.tab === "memory"}" data-act="prime-tab" data-tab="memory">Memory</button>
    </div></div>`;
    const body = this.error
      ? `<div class="logs-error">${esc(this.error)}</div>`
      : this.tab === "sessions"
        ? this.renderSessionsTab(agent)
        : this.tab === "memory"
          ? (this.loading && !this.memory ? `<div class="session-history-empty">Loading memory…</div>` : this.renderMemoryTab())
          : (this.loading && !this.overview ? `<div class="session-history-empty">Loading prime…</div>` : this.renderActivityTab(agent));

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
