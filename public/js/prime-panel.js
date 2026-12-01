// Prime Control & Read-Only Memory panel: workflows, runs, approval gates ("Approve"/"Reject"),
// "Run now" trigger, and read-only canonical memory viewer (core.md + topics/*.md).
import { api } from "./api.js";
import { renderMarkdown } from "./markdown.js";
import { esc, icon } from "./shell.js";
import { setHTML, store, toast } from "./store.js";

class PiPrimePanel extends HTMLElement {
  connectedCallback() {
    this.loadedAgent = null;
    this.tab = "workflows";
    this.loading = false;
    this.error = null;
    this.overview = null;
    this.memory = null;
    this.busyActions = new Set();
    this.openTopics = new Map(); // slug -> { loading, content, error }
    this.unsub = store.subscribe(w => { if (w === "state") this.render(); });
    this.onKeydown = e => {
      if (e.key === "Escape" && store.state.primePanelAgent) {
        e.preventDefault();
        store.set({ primePanelAgent: null });
      }
    };
    document.addEventListener("keydown", this.onKeydown);
    this.addEventListener("click", e => void this.onClick(e));
    this.render();
  }

  disconnectedCallback() {
    this.unsub?.();
    document.removeEventListener("keydown", this.onKeydown);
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
      ]);
      this.overview = overview;
      this.memory = memory;
    } catch (err) {
      this.error = err?.message || String(err);
    } finally {
      this.loading = false;
      this.render();
    }
  }

  async onClick(e) {
    const agent = store.state.primePanelAgent;
    if (!agent) return;
    if (e.target === this.querySelector(".logs-scrim") || e.target.closest("[data-act='close-prime-panel']")) {
      store.set({ primePanelAgent: null });
      return;
    }
    const tabBtn = e.target.closest("[data-act='prime-tab']");
    if (tabBtn) {
      this.tab = tabBtn.dataset.tab || "workflows";
      this.render();
      return;
    }
    if (e.target.closest("[data-act='refresh-prime-panel']")) {
      await this.load(agent);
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

  renderWorkflowsTab(agent) {
    if (!this.overview?.configured) {
      return `<div class="logs-empty">prime-runner is not configured yet (set <code>PI_WEB_PRIME_RUNNER_URL</code>). Read-only Memory is available on the Memory tab.</div>`;
    }
    const meta = (this.overview.primes || []).find(p => p.name === agent) || {};
    const workflows = meta.workflows || [];
    const runs = this.overview.runs || [];
    const wfHtml = workflows.length
      ? workflows.map(w => {
          const running = this.busyActions.has(`wf:${w.name}`);
          return `<div class="prime-card">
          <div class="prime-card-head"><strong>${esc(w.name)}</strong><button class="settings-action" data-act="prime-run-workflow" data-workflow="${esc(w.name)}" ${running ? `disabled aria-busy="true"` : ""}>${running ? "Starting…" : "Run workflow"}</button></div>
          ${w.description ? `<div class="prime-card-sub">${esc(w.description)}</div>` : ""}
          <input class="prime-wf-input" type="text" data-wf-input="${esc(w.name)}" placeholder='Optional JSON input, e.g. {"namespace":"acquisition","service":"qbittorrent","symptom":"OOMKilled"}'>
        </div>`;
        }).join("")
      : `<div class="logs-empty">No declarative workflows defined for ${esc(agent)}.</div>`;

    const runsHtml = runs.length
      ? runs.map(r => {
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
                <button class="primary-btn" data-act="prime-approve" data-run-id="${esc(r.run_id)}" ${deciding ? `disabled aria-busy="true"` : ""}>${deciding ? "Sending…" : "Approve"}</button>
                <button class="settings-action quiet" data-act="prime-reject" data-run-id="${esc(r.run_id)}" ${deciding ? "disabled aria-busy="true"` : ""}>Reject</button>
              </div>
            </div>` : ""}
            ${r.error ? `<div class="logs-error">${esc(r.error)}</div>` : ""}
          </div>`;
        }).join("")
      : `<div class="logs-empty">No workflow runs recorded yet.</div>`;

    const runningNow = this.busyActions.has("run-now");
    return `
      <div class="prime-toolbar">
        <div>${meta.schedule ? `<span class="mono">${esc(meta.schedule)} (${esc(meta.timeZone || "UTC")})</span>` : "On-demand prime"}</div>
        <button class="primary-btn" data-act="prime-run-now" ${runningNow ? `disabled aria-busy="true"` : ""}>${runningNow ? "Starting…" : "Run now"}</button>
      </div>
      <section class="logs-section"><div class="logs-section-title">Workflows</div>${wfHtml}</section>
      <section class="logs-section"><div class="logs-section-title">Recent runs</div>${runsHtml}</section>`;
  }

  renderMemoryTab() {
    if (!this.memory?.configured) {
      return `<div class="logs-empty">Canonical memory is not active on this prime yet.</div>`;
    }
    const coreHtml = this.memory.core
      ? `<div class="prime-memory-md">${renderMarkdown(this.memory.core)}</div>`
      : `<div class="logs-empty"><code>canonical/core.md</code> is empty.</div>`;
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
      : `<div class="logs-empty">No topic files yet.</div>`;
    const consolidating = this.busyActions.has("consolidate");
    const consolidateBtn = this.overview?.configured
      ? `<button class="settings-action" data-act="prime-consolidate" ${consolidating ? `disabled aria-busy="true"` : ""}>${consolidating ? "Consolidating…" : "Consolidate now"}</button>`
      : "";
    return `
      <div class="prime-toolbar">
        <div>Pending inbox notes: <strong>${Number(this.memory.inboxCount || 0)}</strong> (read-only view)</div>
        ${consolidateBtn}
      </div>
      <section class="logs-section"><div class="logs-section-title">canonical/core.md</div>${coreHtml}</section>
      <section class="logs-section"><div class="logs-section-title">canonical/topics/</div>${topicsHtml}</section>`;
  }

  render() {
    const agent = store.state.primePanelAgent;
    if (!agent) {
      this.loadedAgent = null;
      if (this.__html) setHTML(this, "");
      return;
    }
    if (this.loadedAgent !== agent) {
      this.loadedAgent = agent;
      queueMicrotask(() => void this.load(agent));
    }
    const body = this.loading
      ? `<div class="logs-empty">Loading ${esc(agent)}…</div>`
      : this.error
        ? `<div class="logs-error">${esc(this.error)}</div>`
        : this.tab === "memory" ? this.renderMemoryTab() : this.renderWorkflowsTab(agent);

    setHTML(this, `<div class="logs-scrim"><section class="logs-modal" role="dialog" aria-modal="true" aria-label="Prime ${esc(agent)}">
      <div class="logs-head">
        <button class="ghost-btn session-picker-back" data-act="close-prime-panel" aria-label="Close" title="Close">${icon("chevronLeft")}</button>
        <div><div class="logs-title">${esc(agent)}</div><div class="logs-subtitle">Workflows, approvals, and read-only canonical memory</div></div>
      </div>
      <div class="prime-tabs">
        <button class="settings-action ${this.tab === "workflows" ? "" : "quiet"}" data-act="prime-tab" data-tab="workflows">Workflows &amp; Runs</button>
        <button class="settings-action ${this.tab === "memory" ? "" : "quiet"}" data-act="prime-tab" data-tab="memory">Memory</button>
      </div>
      <div class="logs-body">${body}</div>
      <div class="logs-actions"><button class="settings-action quiet" data-act="refresh-prime-panel" ${this.loading ? "disabled" : ""}>Refresh</button></div>
    </section></div>`);
  }
}

customElements.define("pi-prime-panel", PiPrimePanel);
