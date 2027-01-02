import { api, BASE, openTranscript, refreshState, transcriptLoading } from "./api.js";
import { extractFileAttachments, renderMarkdown } from "./markdown.js";
import { cutText, fadeNewText, patchBlocks, Reveal, tidyMarkdown } from "./reveal.js";
import { Dictation, insertSpoken, speechRecognizer } from "./dictation.js";
import { setHTML, store, toast } from "./store.js";
import { closeConversation, esc, isDraft, icon, mobile, newChat, newProjectSession, selectChat, selectSession } from "./shell.js";

// A role's worker is named after its role too; people know the project.
const projectLabel = p => (store.state.roles || []).find(r => r.workspace && r.workspace === p.workspace)?.project || p.name;

function renderFileAttachments(text, sessionId) {
  const files = extractFileAttachments(text, { sessionId, base: BASE });
  if (!files.length) return "";
  return `<div class="file-attachments" role="list" aria-label="File attachments">${files.map(file => {
    const extBadge = file.ext ? `<span class="file-attachment-ext">${esc(file.ext.toUpperCase())}</span>` : "";
    const openBtn = file.previewable
      ? `<a class="file-attachment-btn primary" href="${esc(file.openUrl)}" target="_blank" rel="noopener noreferrer">${icon("externalLink")}<span>Open</span></a>`
      : "";
    const dlBtn = `<a class="file-attachment-btn" href="${esc(file.downloadUrl)}" download="${esc(file.name)}">${icon("download")}<span>Download</span></a>`;
    return `<div class="file-attachment" role="listitem">
      <span class="file-attachment-icon" aria-hidden="true">${icon("file")}</span>
      <div class="file-attachment-meta">
        <div class="file-attachment-title"><span class="file-attachment-name" title="${esc(file.path)}">${esc(file.name)}</span>${extBadge}</div>
        ${file.dir ? `<div class="file-attachment-dir" title="${esc(file.path)}">${esc(file.dir)}</div>` : ""}
      </div>
      <div class="file-attachment-actions">${openBtn}${dlBtn}</div>
    </div>`;
  }).join("")}</div>`;
}

let pendingMessageSequence = 0;
/** A turn this session runs itself; one watched from another device (`watch`) takes no steering and has no Stop. */
const runningHere = t => !!t?.streaming && !t.watch;
const copyButton = (side, replies = 1) => {
  const tip = side === "user" ? "Copy Message" : "Copy Response";
  const one = `<button class="msg-action" type="button" data-copy data-tip="${tip}" aria-label="${tip}">${icon("copy")}</button>`;
  const turn = replies > 1 ? `<button class="msg-action" type="button" data-copy data-copy-turn data-tip="Copy Turn" aria-label="Copy Turn (${replies} replies)">${icon("copyTurn")}</button>` : "";
  return `<div class="msg-actions ${side}">${one}${turn}</div>`;
};
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const LIVE_AGENT_STATUSES = new Set(["running", "queued"]);
const HISTORY_PAGE_SIZE = 500;
// Per-tab reading position: the first visible record and its offset, or "at bottom".
const scrollKey = id => `pi-web:scroll:${id}`;
function savedScroll(id) {
  try { return JSON.parse(globalThis.sessionStorage?.getItem(scrollKey(id)) || "null"); } catch { return null; }
}
const agentRecord = record => record?.role === "activity" && record.kind === "agent";
const liveAgent = record => agentRecord(record) && LIVE_AGENT_STATUSES.has(record.status);
const finishedAgent = record => agentRecord(record) && !liveAgent(record);
const dmToggleKey = m => `dm:${m.id || `${m.direction || "in"}:${m.peer || "peer"}:${m.at || 0}`}`;
function dmPreview(text) {
  const cleaned = String(text || "")
    .replace(/```[\s\S]*?```/g, match => match.replace(/```[^\n]*\n?|```/g, " "))
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*>[ \t]?/gm, "")
    .replace(/[`*_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return clip(cleaned, 140);
}
const agentRunId = record => record?.runId || String(record?.id || record?.key || "agent").replace(/^activity:agent:/, "");
const agentProgress = agent => agent.activity && !["working", "resuming", "waiting for a worker"].includes(agent.activity)
  ? agent.activity : "";
const agentLabel = agent => ({ running: "Running", queued: "Queued", completed: "Completed", failed: "Failed", cancelled: "Cancelled" })[agent.status] || "Background work";
const agentProgressLine = agent => agentProgress(agent) || (agent.status === "queued" ? "Waiting to start" : agent.activity === "resuming" ? "Resuming…" : "No progress update yet");
function elapsedAgent(record) {
  const start = Date.parse(String(record?.startedAt || record?.createdAt || ""));
  if (!Number.isFinite(start)) return "";
  const end = Date.parse(String(record?.endedAt || ""));
  const duration = Math.max(0, (Number.isFinite(end) ? end : Date.now()) - start);
  if (duration >= 3_600_000) return `${Math.floor(duration / 3_600_000)}h ${Math.floor(duration / 60_000) % 60}m`;
  return workedFor(duration);
}
function agentStatusGlyph(status) {
  return status === "completed" ? icon("check") : status === "failed" ? "!" : icon("close");
}

/* ---------------- chat activity ---------------- */
// Pi's braille spinner frames, drawn as a 2×3 dot grid. The frames use only
// braille dots 1–6, so the cell's fourth row (dots 7 and 8) is not drawn.
const BRAILLE_FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const BRAILLE_CELLS = [0x01, 0x08, 0x02, 0x10, 0x04, 0x20]; // row-major, two columns
const SPINNER_MS = 80;
let spinnerFrame = 0;
let spinnerTimer = null;
const reducedMotion = () => !!globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
function dotGrid(frame) {
  const bits = BRAILLE_FRAMES.charCodeAt(frame) - 0x2800;
  return BRAILLE_CELLS.map(bit => `<i${bits & bit ? ' class="on"' : ""}></i>`).join("");
}
function startSpinners() {
  if (spinnerTimer || reducedMotion()) return;
  spinnerTimer = setInterval(() => {
    const grids = globalThis.document?.querySelectorAll("[data-busy-dots]") || [];
    if (!grids.length) { clearInterval(spinnerTimer); spinnerTimer = null; return; }
    spinnerFrame = (spinnerFrame + 1) % BRAILLE_FRAMES.length;
    for (const grid of grids) grid.innerHTML = dotGrid(spinnerFrame);
  }, SPINNER_MS);
  spinnerTimer.unref?.();
}
const clip = (text, max = 60) => {
  const value = String(text || "").replace(/\s+/g, " ").trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};
const workedFor = ms => {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
};
const stepsHash = turnId => `#steps=${encodeURIComponent(turnId)}`;

/* ---------------- turns ---------------- */
// A turn is a user record and everything recorded until the next user record.
function turnsOf(records) {
  const turns = [];
  for (const record of records) {
    if (record.role === "user") turns.push({ user: record, records: [] });
    else turns.at(-1)?.records.push(record);
  }
  return turns;
}
// Per turn, only its last reply text gets the copy row; earlier replies sit closer together.
// Map: reply id -> { final, replies }. The running turn has no final reply yet.
function replyLayout(turns, streaming) {
  const layout = new Map();
  turns.forEach((turn, index) => {
    const replies = turn.records.filter(record => record.role === "assistant" && record.text);
    const running = streaming && index === turns.length - 1;
    replies.forEach((record, i) => layout.set(record.id, { final: !running && i === replies.length - 1, replies: replies.length }));
  });
  return layout;
}
const turnKey = turn => turn.user.id ?? turn.user.pendingId ?? "";
function turnStats(turn) {
  const start = Number(turn.user.at) || 0;
  const end = Math.max(start, ...turn.records.map(record => Number(record.at) || 0));
  const duration = start && end > start ? end - start : 0;
  return {
    steps: turn.records.filter(record => record.role === "tool").length,
    agents: turn.records.filter(finishedAgent).length,
    duration: duration >= 1000 ? duration : 0,
  };
}


/* ---------------- thread ---------------- */
const EMPTY_STATE = `<div class="empty-pi"><div class="tile">π</div><h1 class="empty-greeting">What shall we <em>build</em>?</h1></div>`;

class PiThread extends HTMLElement {
  connectedCallback() {
    this.renderCache = new WeakMap();
    // Follow streaming output only while the reader stays at the bottom; any upward scroll stops it.
    this.follow = true;
    this.reveal = new Reveal();
    this.fresh = [];
    this.queuedTexts = new Set();
    this.onVisibility = () => { if (document.visibilityState === "hidden") this.leave(); };
    document.addEventListener("visibilitychange", this.onVisibility);
    this.onTouch = e => { this.touching = e.type === "touchstart"; if (!this.touching) this.animate(); };
    this.onScroll = () => {
      const scroller = this.scroller;
      if (!scroller || this.keepPlace()) return;
      const top = scroller.scrollTop;
      const below = scroller.scrollHeight - top - scroller.clientHeight;
      // Up but still at the very bottom: the content got shorter, the reader did not scroll.
      if (top < (this.lastTop ?? top) - 1 && below >= 1) this.follow = false;
      else if (below < 24) { if (!this.follow) this.leftAt = null; this.follow = true; }
      this.lastTop = top;
      this.syncScrollButton();
      if (this.inSteps) return;
      if (!this.scrollSaveFrame) this.scrollSaveFrame = requestAnimationFrame(() => {
        this.scrollSaveFrame = 0;
        if (this.keepPlace() || !this.renderedKey) return;
        this.place = { key: this.renderedKey, ...this.scrollAnchor() };
        this.saveScroll();
      });
      if (scroller.scrollTop > 360) return;
      this.loadEarlier();
    };
    this.resizeObserver = globalThis.ResizeObserver ? new ResizeObserver(() => { this.keepPlace(); this.syncScrollButton(); }) : null;
    this.bindScroller();
    this.onPopState = () => this.syncSteps();
    window.addEventListener("popstate", this.onPopState);
    this.unsub = store.subscribe(w => {
      // Tool and turn events can arrive many per frame; render once per frame instead of once per event.
      if (w === "state") this.render();
      else if (w === "transcript") this.scheduleRender();
      else if (w === "delta:" + store.activeKey()) this.applyDelta();
      else if (w === "thinking:" + store.activeKey() && this.inSteps) this.render();
    });
    this.addEventListener("click", e => this.onClick(e));
    this.addEventListener("keydown", e => {
      if ((e.key === "Enter" || e.key === " ") && e.target.closest("[data-toggle], [data-activity-toggle]")) {
        e.preventDefault(); e.target.closest("[data-toggle], [data-activity-toggle]").click();
      }
    });
    this.render();
  }
  disconnectedCallback() {
    this.agentDetails?.dialog.close();
    this.unsub?.();
    window.removeEventListener("popstate", this.onPopState);
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.resizeObserver?.disconnect();
    for (const type of ["scroll", "touchstart", "touchend", "touchcancel"]) this.scroller?.removeEventListener(type, type === "scroll" ? this.onScroll : this.onTouch);
  }

  bindScroller() {
    const scroller = this.closest(".scrollable");
    if (scroller === this.scroller) return;
    for (const [type, fn] of [["scroll", this.onScroll], ["touchstart", this.onTouch], ["touchend", this.onTouch], ["touchcancel", this.onTouch]]) {
      this.scroller?.removeEventListener(type, fn);
      scroller?.addEventListener(type, fn, { passive: true });
    }
    this.resizeObserver?.disconnect();
    if (scroller) this.resizeObserver?.observe(scroller);
    this.scroller = scroller;
  }

  /** Rotating the phone or collapsing the sidebar reflows the transcript; keep the reader where they were. True when it moved them. */
  keepPlace() {
    const scroller = this.scroller;
    const width = scroller?.clientWidth;
    if (!scroller || width === this.placeWidth) return false;
    const measured = this.placeWidth !== undefined;
    this.placeWidth = width;
    if (measured) this.leftAt = null;
    const place = this.place;
    if (!measured || !width || this.inSteps || place?.key !== this.renderedKey) return false;
    if (!place.bottom) return this.restoreScroll(place);
    scroller.scrollTop = scroller.scrollHeight;
    this.lastTop = scroller.scrollTop;
    this.follow = true;
    return true;
  }

  async onClick(e) {
    const copy = e.target.closest("[data-copy]");
    if (copy) { void this.copyMessage(copy); return; }
    // Touch has no hover: tapping your own message reveals its copy button.
    const reveal = e.target.closest("[data-copy-reveal]");
    if (reveal && !e.target.closest("a, button")) {
      const row = reveal.closest(".msg");
      this.querySelectorAll(".msg.show-actions").forEach(el => { if (el !== row) el.classList.remove("show-actions"); });
      row?.classList.toggle("show-actions");
    }
    if (e.target.closest("[data-act='clear-queue']")) {
      api.clearQueue(store.activeKey()).catch(err => store.setError(`Cancel failed: ${err.message || err}`));
      return;
    }
    const stepsOpen = e.target.closest("[data-steps-open]");
    if (stepsOpen) { this.openSteps(stepsOpen.dataset.stepsOpen); return; }
    if (e.target.closest("[data-steps-back]")) { this.closeSteps(); return; }
    const agent = e.target.closest("[data-subagent-id]");
    if (agent) { this.openAgentDetails(agent.dataset.subagentId); return; }
    const activityToggle = e.target.closest("[data-activity-toggle]");
    if (activityToggle) {
      const key = activityToggle.dataset.activityToggle;
      const open = store.state.openActivity[key] ?? (activityToggle.getAttribute("aria-expanded") === "true");
      store.state.openActivity[key] = !open;
      this.render();
      return;
    }
    const tog = e.target.closest("[data-toggle]");
    if (tog) {
      const id = tog.dataset.toggle;
      store.state.openTools[id] = !this.isOpen(id);
      if (this.scroller && !this.inSteps) this.pendingScroll = this.scroller.scrollTop;
      this.render();
    }
  }

  openAgentDetails(runId) {
    if (this.agentDetails?.dialog.open) return;
    const dialog = document.createElement("dialog");
    dialog.className = "agent-detail";
    dialog.setAttribute("aria-labelledby", "agent-detail-title");
    setHTML(dialog, `<header class="agent-detail-head"><h2 id="agent-detail-title"></h2><form method="dialog"><button type="submit" autofocus>Close</button></form></header><div class="agent-detail-body"></div>`);
    const sessionId = store.activeKey();
    const details = { dialog, runId, sessionId };
    this.agentDetails = details;
    dialog.addEventListener("close", () => {
      dialog.remove();
      if (this.agentDetails === details) this.agentDetails = null;
      if (store.activeKey() !== sessionId || store.state.view !== "chat") return;
      const row = [...this.querySelectorAll("[data-subagent-id]")].find(el => el.dataset.subagentId === runId);
      if (row) { row.focus(); return; }
      const turn = turnsOf(store.transcript(sessionId).records).find(item => item.records.some(r => agentRecord(r) && agentRunId(r) === runId));
      if (turn) [...this.querySelectorAll("[data-steps-open]")].find(el => el.dataset.stepsOpen === turnKey(turn))?.focus();
    }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
    this.syncAgentDetails(sessionId, store.transcript(sessionId).records);
  }

  syncAgentDetails(sessionId, records) {
    const details = this.agentDetails;
    if (!details?.dialog.open) return;
    const { dialog, runId } = details;
    const agent = records?.findLast(record => agentRecord(record) && agentRunId(record) === runId);
    if (sessionId !== details.sessionId || store.state.view !== "chat" || !agent) { dialog.close(); return; }
    const title = dialog.querySelector("h2");
    if (title.textContent !== agent.title) title.textContent = agent.title || "Background agent";
    const calls = agent.toolCount ? `${agent.toolCount} tool ${agent.toolCount === 1 ? "call" : "calls"}` : "";
    const meta = [agentLabel(agent), elapsedAgent(agent), calls].filter(Boolean).join(" · ");
    const outcome = agent.summary || agent.error;
    const body = liveAgent(agent)
      ? `<p>${esc(agentProgressLine(agent))}</p>`
      : outcome ? renderMarkdown(outcome) : "<p>No result was reported.</p>";
    setHTML(dialog.querySelector(".agent-detail-body"), `<div class="agent-detail-meta">${esc(meta)}</div><div class="markdown-content">${body}</div>`);
  }

  isOpen(id) { return store.state.openTools[id] ?? false; }

  /** Text came for the running reply; the animation loop puts it on screen. */
  applyDelta() {
    if (!this.reveal.wake()) { this.scheduleRender(); return; }
    this.animate();
  }

  /** One loop types new text and eases the chat down to it; it stops when both are done. */
  animate() {
    if (this.animation || !globalThis.requestAnimationFrame) return;
    let last = performance.now();
    const frame = () => {
      this.animation = 0;
      if (!this.isConnected) return;
      const now = performance.now();
      const seconds = Math.min(0.05, (now - last) / 1000); // the page may have been asleep
      last = now;
      const typing = this.type(seconds, now);
      const moving = this.glide(seconds);
      if (typing || moving) this.animation = requestAnimationFrame(frame);
      else if (this.caughtUp) { this.caughtUp = false; this.leftAt = null; }
    };
    this.animation = requestAnimationFrame(frame);
  }

  type(seconds, now) {
    const reveal = this.reveal;
    if (!reveal.tip || this.inSteps) return false;
    const live = () => [...this.querySelectorAll("[data-live-text]")].find(el => el.dataset.liveText === reveal.tip.record.id);
    const holder = live();
    // Nobody watches text land below the screen.
    const unseen = holder && !this.follow && holder.getBoundingClientRect().bottom > this.scroller.getBoundingClientRect().bottom + 40;
    if (unseen) reveal.finish();
    else reveal.step(seconds, now, this.leftAt != null);
    // A slow phone paints a long reply less often rather than falling behind.
    if (!reveal.done && now - (this.paintedAt || 0) < Math.max(32, 3 * (this.paintCost || 0))) return true;
    this.paintedAt = now;
    if (reveal.done && (this.holding || !reveal.tip.record.streaming)) {
      this.render(); // the finished reply, and whatever waited behind it
      return !!reveal.tip;
    }
    const { record, n } = reveal.tip;
    const text = reveal.done ? record.text : tidyMarkdown(cutText(record.text, n));
    const body = holder?.querySelector(".markdown-content");
    if (this.freshIn !== record.id) { this.freshIn = record.id; this.fresh = body ? [] : [{ from: 0, at: now }]; }
    if (body) this.paintText(body, text, now);
    else if (text) this.render();
    this.paintCost = performance.now() - now;
    if (!reveal.done) return true;
    reveal.tip = null; // caught up with a reply still being written
    return false;
  }

  paintText(body, text, now) {
    const before = body.textContent.length;
    patchBlocks(body, renderMarkdown(text, { sessionId: store.activeKey(), base: BASE }));
    const after = body.textContent.length;
    if (after > before) this.fresh.push({ from: before, at: now });
    fadeNewText(body, this.fresh, now);
    this.__html = null; // streamed text changed the DOM outside render()
  }

  /** Eases down while the reader follows. After time away it stops where they left off, so they read on from there. */
  glide(seconds) {
    const scroller = this.scroller;
    if (!scroller || !this.follow || this.touching || this.inSteps) return false;
    const end = scroller.scrollHeight - scroller.clientHeight;
    const target = Math.min(end, this.leftAt ?? end);
    const gap = target - scroller.scrollTop;
    if (gap >= 1) {
      const from = scroller.scrollTop;
      const jump = this.leftAt == null && gap > 2 * scroller.clientHeight;
      scroller.scrollTop = jump || this.reveal.instant ? target : from + Math.max(1, gap * (1 - Math.exp(-seconds / 0.09)));
      this.lastTop = scroller.scrollTop;
      this.syncScrollButton();
      if (scroller.scrollTop > from) return true;
    }
    if (end - target > 24) { this.follow = false; this.leftAt = null; }
    this.syncScrollButton();
    return false;
  }

  /** Remembers what was last on screen when the app goes away. */
  leave() {
    this.leftAt = null;
    const last = [...this.querySelectorAll("[data-rec]")].at(-1);
    if (!last || !this.follow || !this.scroller || this.inSteps) return;
    const bottom = last.getBoundingClientRect().bottom - this.scroller.getBoundingClientRect().top + this.scroller.scrollTop;
    this.leftAt = Math.max(0, bottom - 72); // its last lines stay in view
  }

  syncScrollButton() {
    const btn = this.closest("[data-screen='chat']")?.querySelector("[data-act='scroll-bottom']");
    if (!btn) return;
    const scroller = this.scroller;
    const show = !!scroller && !this.inSteps && !!store.activeKey()
      && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 240;
    btn.classList.toggle("hidden", !show);
  }

  scrollToBottom({ smooth = true } = {}) {
    const sc = this.scroller || this.closest(".scrollable") || this;
    this.follow = true;
    this.leftAt = null;
    if (smooth && typeof sc.scrollTo === "function") {
      try { sc.scrollTo({ top: sc.scrollHeight, behavior: "smooth" }); }
      catch { sc.scrollTop = sc.scrollHeight; }
    } else {
      sc.scrollTop = sc.scrollHeight;
    }
    this.lastTop = sc.scrollHeight;
    this.closest("[data-screen='chat']")?.querySelector("[data-act='scroll-bottom']")?.classList.add("hidden");
  }

  autoscroll(force = false) {
    const sc = this.closest(".scrollable") || this;
    if (!force && (!this.follow || this.touching)) { this.syncScrollButton(); return; }
    if (!force) { this.animate(); return; }
    this.follow = true;
    this.leftAt = null;
    sc.scrollTop = sc.scrollHeight;
    this.lastTop = sc.scrollTop;
    this.syncScrollButton();
    const raf = globalThis.requestAnimationFrame || this.ownerDocument?.defaultView?.requestAnimationFrame?.bind(this.ownerDocument.defaultView);
    raf?.(() => { if (this.isConnected) { sc.scrollTop = sc.scrollHeight; this.syncScrollButton(); } });
  }

  saveScroll() {
    const id = this.renderedKey;
    const scroller = this.scroller;
    if (!id || !scroller || this.restoring) return;
    const recs = this.querySelectorAll("[data-rec]");
    if (!recs.length) return;
    const value = this.scrollAnchor();
    try { globalThis.sessionStorage?.setItem(scrollKey(id), JSON.stringify(value)); } catch { /* storage is optional */ }
  }

  /** Where the reader is: at the bottom, or which record sits at the top of the view. */
  scrollAnchor() {
    const scroller = this.scroller;
    const recs = this.querySelectorAll("[data-rec]");
    if (!scroller || !recs.length || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 160) return { bottom: true };
    const top = scroller.getBoundingClientRect().top;
    const el = [...recs].find(node => node.getBoundingClientRect().bottom > top) || recs[recs.length - 1];
    return { rec: el.dataset.rec, offset: Math.round(el.getBoundingClientRect().top - top) };
  }

  restoreScroll(saved) {
    const scroller = this.scroller || this.closest(".scrollable");
    const el = [...this.querySelectorAll("[data-rec]")].find(node => node.dataset.rec === saved.rec);
    if (!scroller || !el) return false;
    const apply = () => {
      if (!el.isConnected) return;
      scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - (saved.offset || 0);
    };
    this.restoring = true;
    apply();
    // Late layout (fonts, code blocks) can shift the anchor; settle it next frame.
    requestAnimationFrame(() => { apply(); this.restoring = false; });
    return true;
  }

  loadEarlier() {
    if (this.historyLoading || !this.hasEarlier()) return;
    const scroller = this.scroller || this.closest(".scrollable") || this;
    const beforeHeight = scroller.scrollHeight;
    const beforeTop = scroller.scrollTop;
    this.historyLoading = true;
    this.historyLimit += HISTORY_PAGE_SIZE;
    this.render();
    scroller.scrollTop = beforeTop + scroller.scrollHeight - beforeHeight;
    this.historyLoading = false;
  }

  visibleRecords(records) {
    // Running agents stay in the live activity surface. Once a run reaches a
    // terminal state, its compact record returns to the transcript at the
    // point where the work was recorded, so the live surface does not grow
    // forever.
    return records.filter(record => record.role !== "activity"
      || record.key === "compaction"
      || record.kind !== "agent"
      || !liveAgent(record));
  }

  hasEarlier() {
    const id = store.activeKey();
    const transcript = id && (store.state.transcripts[id] || store.transcript(id));
    return !!transcript && this.historyRecords(this.visibleRecords(transcript.records)).hasEarlier;
  }

  historyRecords(records) {
    const limit = this.historyLimit || HISTORY_PAGE_SIZE;
    if (records.length <= limit) return { records, hasEarlier: false };
    const keep = new Set(records.slice(-limit));
    for (const record of records) {
      if ((record.role === "activity" && record.kind !== "agent") || record.pending || record.deliveryError || record.streaming) keep.add(record);
    }
    const selected = records.filter(record => keep.has(record));
    return { records: selected, hasEarlier: selected.length < records.length };
  }

  scheduleRender() {
    if (this.renderQueued) return;
    this.renderQueued = true;
    const frame = typeof requestAnimationFrame === "function" ? requestAnimationFrame : callback => setTimeout(callback, 16);
    frame(() => { if (this.renderQueued) { this.renderQueued = false; this.render(); } });
  }

  render() {
    this.renderQueued = false; // a synchronous render covers any queued one
    const activeKey = store.activeKey();
    const t = activeKey ? (store.state.transcripts[activeKey] || store.transcript(activeKey)) : null;
    this.syncAgentDetails(activeKey, t?.records);
    let anchor = null;
    let whole = false;
    if (activeKey !== this.renderedKey || t !== this.renderedTranscript) {
      // A background reload of the open transcript keeps the reader where they are.
      const background = activeKey === this.renderedKey && t?.scrollToLatest === false;
      if (background) anchor = this.follow ? { bottom: true } : this.scrollAnchor();
      else this.historyLimit = HISTORY_PAGE_SIZE;
      whole = !background || !this.reveal.known.size;
      if (whole) this.fresh = [];
      else if (document.visibilityState !== "hidden") this.caughtUp = true;
      this.renderedKey = activeKey;
      this.renderedTranscript = t;
      this.scrollOnNextRender = !background;
    }
    if (!activeKey) { setHTML(this, EMPTY_STATE); this.syncScrollButton(); return; }
    const stepsId = store.state.stepsTurn?.sessionId === activeKey ? store.state.stepsTurn.turnId : null;
    const openTurn = stepsId ? turnsOf(t.records).find(turn => turnKey(turn) === stepsId) : null;
    if (openTurn) {
      this.reveal.sync(this.visibleRecords(t.records), true);
      const entering = !this.inSteps;
      if (entering) { this.chatScrollTop = this.scroller?.scrollTop ?? 0; this.chatKey = activeKey; this.inSteps = true; }
      setHTML(this, this.renderSteps(openTurn));
      if (entering && this.scroller) this.scroller.scrollTop = 0;
      this.syncScrollButton();
      return;
    }
    if (this.inSteps) {
      // Return to the chat's old position only when it is the same conversation.
      this.inSteps = false;
      this.pendingScroll = this.chatKey === activeKey ? this.chatScrollTop : undefined;
    }
    const visibleRecords = this.visibleRecords(t.records);
    this.reveal.instant = reducedMotion();
    this.reveal.sync(visibleRecords, whole);
    const queue = store.state.queued[activeKey];
    if (queue) this.queuedTexts = new Set([...queue.steering, ...queue.followUp]);
    const { shown, held } = this.reveal.view(visibleRecords, performance.now());
    const running = t.streaming || !!this.reveal.tip; // a reply still being typed has not finished for the reader
    const busy = running ? this.renderBusy(activeKey) : "";
    const activity = this.renderActivity(t.records);
    const notice = this.renderCommandNotice();
    const restore = this.scrollOnNextRender && visibleRecords.length ? savedScroll(activeKey) : anchor;
    if (restore?.rec) {
      const index = visibleRecords.findIndex(record => record.id === restore.rec);
      if (index >= 0) this.historyLimit = Math.max(this.historyLimit || HISTORY_PAGE_SIZE, visibleRecords.length - index + 1);
    }
    const history = this.historyRecords(shown);
    // Before the first prompt, extension activity (observational memory, advisor, …) and notices
    // sit under the greeting instead of replacing it.
    if (!busy && visibleRecords.every(record => record.role === "activity")) {
      const hadEmpty = !!this.querySelector(".empty-pi");
      const loading = !visibleRecords.length && transcriptLoading(activeKey)
        ? (startSpinners(), `<div class="thread-loading" role="status" aria-live="polite" aria-busy="true"><span class="busy-dots" data-busy-dots aria-hidden="true">${dotGrid(spinnerFrame)}</span><span>Loading conversation…</span></div>`)
        : "";
      setHTML(this, `<div class="empty-pi${hadEmpty ? " settled" : ""}"><div class="tile">π</div><h1 class="empty-greeting">What shall we <em>build</em>?</h1>${loading}</div>` + visibleRecords.map(m => this.renderRecordCached(m)).join("") + activity + notice);
      return;
    }
    const turns = turnsOf(shown);
    const doneRows = this.doneRows(turns, running);
    const replies = replyLayout(turns, running);
    const inTurnAgents = new Set(turns.flatMap(turn => turn.records.filter(finishedAgent)));
    const records = history.records.map(m => {
      const html = inTurnAgents.has(m) ? "" : this.renderRecordCached(m, replies.get(m.id));
      const row = m.id ? doneRows.get(m.id) || "" : "";
      return (m.id && html.startsWith("<div ") ? `<div data-rec="${esc(m.id)}" ${html.slice(5)}` : html) + row;
    }).join("");
    setHTML(this, records + busy + this.renderQueue(activeKey, held) + activity + notice);
    this.holding = held.length > 0;
    if (this.reveal.tip) this.animate();
    if (this.fresh.length) {
      const body = [...this.querySelectorAll("[data-rec]")].find(el => el.dataset.rec === this.freshIn)?.querySelector(".markdown-content");
      if (body) fadeNewText(body, this.fresh, performance.now());
    }
    if (this.pendingScroll != null) {
      // Keep the reader's place when returning from steps or expanding a DM card.
      const top = this.pendingScroll;
      this.pendingScroll = null;
      if (this.scroller) this.scroller.scrollTop = top;
      this.syncScrollButton();
      return;
    }
    if (anchor) {
      if (!(anchor.rec && this.restoreScroll(anchor))) this.autoscroll();
      delete t.scrollToLatest;
      return;
    }
    if (restore?.rec && this.restoreScroll(restore)) {
      delete t.scrollToLatest;
      this.scrollOnNextRender = false;
      return;
    }
    const forceScroll = this.scrollOnNextRender || !!t.scrollToLatest;
    this.autoscroll(forceScroll);
    delete t.scrollToLatest;
    this.scrollOnNextRender = false;
  }

  /** Messages waiting for the running turn, dimmed, with one control that drops them all. */
  renderQueue(sessionId, held = []) {
    const queue = store.state.queued[sessionId];
    const bubble = text => `<div class="msg queued-msg"><div class="msg-user-row"><div class="user-message-content"><div class="bubble"><div>${esc(text)}</div></div></div></div></div>`;
    // Delivered while the reply before it is still being typed: it stays queued for the reader.
    const waiting = held.filter(record => record.role === "user" && this.queuedTexts.has(record.text)).map(record => bubble(record.text)).join("");
    if (!queue) return waiting;
    const count = queue.steering.length + queue.followUp.length;
    return waiting + [...queue.steering, ...queue.followUp].map(bubble).join("")
      + `<div class="msg queued-actions"><button type="button" class="turn-done-row" data-act="clear-queue">${count} queued · Clear queue<span aria-hidden="true">›</span></button></div>`;
  }

  /** The live line while a turn runs: pi-summarize's working message, else pi's default "Working…". */
  renderBusy(sessionId) {
    const watch = store.state.transcripts[sessionId]?.watch;
    const text = watch ? `Running on ${watch}…` : store.state.workingMessages?.[sessionId] || "Working…";
    startSpinners();
    return `<div class="msg busy-row" role="status" aria-live="polite"><span class="busy-dots" data-busy-dots aria-hidden="true">${dotGrid(spinnerFrame)}</span><span class="busy-text">${esc(text)}</span></div>`;
  }

  /** One quiet row per finished turn that did work; it opens that turn's steps. */
  doneRows(turns, streaming) {
    const rows = new Map();
    turns.forEach((turn, index) => {
      const last = turn.records.at(-1);
      if (!last || (streaming && index === turns.length - 1)) return;
      const { steps, agents, duration } = turnStats(turn);
      if (!steps && !agents && !turn.records.some(record => record.thinking || record.role === "summary")) return;
      const label = [
        duration ? `Worked ${workedFor(duration)}` : "Worked",
        steps ? `${steps} step${steps === 1 ? "" : "s"}` : "",
        agents ? `${agents} agent${agents === 1 ? "" : "s"}` : "",
      ].filter(Boolean).join(" · ");
      rows.set(last.id, `<div class="msg turn-done"><button class="turn-done-row" type="button" data-steps-open="${esc(turnKey(turn))}" aria-label="${esc(`${label}. Show steps`)}">${esc(label)}<span aria-hidden="true">›</span></button></div>`);
    });
    return rows;
  }

  openSteps(turnId) {
    history.pushState({ piSteps: true }, "", stepsHash(turnId));
    store.set({ stepsTurn: { sessionId: store.activeKey(), turnId } });
  }

  closeSteps() {
    if (history.state?.piSteps) history.back();
    else {
      history.replaceState(null, "", `${location.pathname}${location.search}`);
      store.set({ stepsTurn: null });
    }
  }

  /** Browser back and forward move between the chat and the steps view. */
  syncSteps() {
    const match = /^#steps=(.+)$/.exec(location.hash);
    const current = store.state.stepsTurn;
    if (!match) { if (current) store.set({ stepsTurn: null }); return; }
    const turnId = decodeURIComponent(match[1]);
    if (current?.turnId !== turnId) store.set({ stepsTurn: { sessionId: store.activeKey(), turnId } });
  }

  renderSteps(turn) {
    const { steps, agents, duration } = turnStats(turn);
    // A pi-summarize "continues" entry is a step merged into the breadcrumb before it: its tools join that group.
    const summaries = [];
    for (const record of turn.records) {
      if (record.role !== "summary") continue;
      const previous = summaries.at(-1);
      if (record.continues && previous) previous.toolCallIds = [...previous.toolCallIds, ...(record.toolCallIds || [])];
      else summaries.push({ ...record, toolCallIds: [...(record.toolCallIds || [])] });
    }
    const claimed = new Set();
    const groupsByAnchor = new Map();
    for (const summary of summaries) {
      const ids = new Set(summary.toolCallIds);
      const members = turn.records.filter(record => (record.role === "tool" && ids.has(record.id))
        || (record.role === "assistant" && record.thinking && (record.toolIds || []).some(id => ids.has(id))));
      members.forEach(record => claimed.add(record));
      const anchor = members[0] || turn.records.find(record => record.id === summary.id);
      if (!anchor) continue;
      if (!groupsByAnchor.has(anchor)) groupsByAnchor.set(anchor, []);
      groupsByAnchor.get(anchor).push({ summary, members });
    }
    const sections = [];
    let looseRun = [];
    const flushLoose = () => {
      if (!looseRun.length) return;
      sections.push(`<div class="step-list">${this.stepRows(looseRun, turn.records)}</div>`);
      looseRun = [];
    };
    const renderGroup = ({ summary, members }) => {
      const key = `summary:${summary.id}`;
      const open = this.isOpen(key);
      const count = members.filter(record => record.role === "tool").length;
      return `<section class="step-group">
        <button class="step-summary" type="button" aria-expanded="${open}" data-toggle="${esc(key)}">
          <span class="bh-caret" aria-hidden="true">${icon("chevronRight")}</span><span class="step-summary-text">${esc(summary.text)}</span><span class="bh-meta">${count} step${count === 1 ? "" : "s"}</span>
        </button>${open ? `<div class="step-group-body">${this.stepRows(members, turn.records)}</div>` : ""}
      </section>`;
    };
    for (const record of turn.records) {
      const anchored = groupsByAnchor.get(record);
      if (anchored) {
        flushLoose();
        for (const group of anchored) sections.push(renderGroup(group));
      }
      if (!claimed.has(record) && (record.role === "tool" || (record.role === "assistant" && record.thinking) || finishedAgent(record))) {
        looseRun.push(record);
      }
    }
    flushLoose();
    const body = sections.join("") || `<p class="steps-empty">No steps were recorded for this turn.</p>`;
    const meta = [
      duration ? `Worked ${workedFor(duration)}` : "",
      steps ? `${steps} step${steps === 1 ? "" : "s"}` : "",
      agents ? `${agents} agent${agents === 1 ? "" : "s"}` : "",
    ].filter(Boolean).join(" · ");
    return `<div class="steps-view">
      <header class="steps-head">
        <button class="steps-back" type="button" data-steps-back aria-label="Back to chat">${icon("chevronLeft")}</button>
        <div class="steps-title"><strong>Steps</strong><span>${esc(clip(turn.user.text, 70))}${meta ? ` · ${esc(meta)}` : ""}</span></div>
      </header>
      <div class="steps-body">${body}</div>
    </div>`;
  }

  stepRows(records, lookup) {
    return records.map(record => {
      if (record.role === "assistant") return this.thinkingBlock(record);
      if (finishedAgent(record)) return this.agentStepBlock(record);
      const diff = lookup.find(item => item.role === "diff" && item.id === `${record.id}:d`);
      return this.toolBlock(record) + (diff ? this.diffBlock(diff) : "");
    }).join("");
  }

  agentStepBlock(m) {
    const status = m.status || "completed";
    const duration = elapsedAgent(m);
    const meta = [agentLabel(m), duration].filter(Boolean).join(" · ");
    return `<div class="block step-block activity-card">
        <button class="block-head" type="button" data-subagent-id="${esc(agentRunId(m))}" aria-haspopup="dialog">
          <span class="activity-inline-glyph ${esc(status)}" aria-hidden="true">${agentStatusGlyph(status)}</span>
          <span class="bh-name">${esc(m.title || "Background agent")}</span>
          <span class="bh-meta">${esc(meta)}</span>
          <span class="bh-caret" aria-hidden="true">${icon("chevronRight")}</span>
        </button>
      </div>`;
  }

  thinkingBlock(m) {
    const key = `think:${m.id}`;
    const open = this.isOpen(key);
    return `<div class="block step-block">
        <div class="block-head" role="button" tabindex="0" aria-expanded="${open}" data-toggle="${esc(key)}">
          <span class="bh-caret" aria-hidden="true">${icon("chevronRight")}</span><span class="bh-name">Thinking</span><span class="bh-arg">${esc(clip(m.thinking, 90))}</span>
        </div>
        ${open ? `<div class="step-thinking">${esc(m.thinking)}</div>` : ""}
      </div>`;
  }

  toolBlock(m) {
    const open = this.isOpen(m.id);
    const arg = String(m.arg || "");
    const pathArg = /^(?:\/|~\/)/.test(arg) || (!!arg && !/\s/.test(arg) && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(arg) && arg.includes("/"));
    return `<div class="block step-block">
        <div class="block-head" role="button" tabindex="0" aria-expanded="${open}" data-toggle="${esc(m.id)}">
          <span class="bh-caret" aria-hidden="true">${icon("chevronRight")}</span>
          <span class="bh-name">${esc(m.tool)}</span>
          <span class="bh-arg${pathArg ? " rtl" : ""}"${arg ? ` title="${esc(arg)}"` : ""}>${pathArg ? `<bdi>${esc(arg)}</bdi>` : esc(arg)}</span>
          <span class="bh-meta">${esc(m.meta)}</span>
        </div>
        ${open ? `<pre>${esc(m.out)}</pre>` : ""}
      </div>`;
  }

  diffBlock(m) {
    const open = this.isOpen(m.id);
    const lines = open ? (m.lines || []).map(l => {
      const cls = l.sign === "+" ? "add" : l.sign === "-" ? "del" : l.sign === "" ? "hunk" : "";
      return `<div class="diff-line ${cls}"><span class="sign">${esc(l.sign)}</span>${esc(l.text)}</div>`;
    }).join("") : "";
    return `<div class="block step-block">
        <div class="block-head" role="button" tabindex="0" aria-expanded="${open}" data-toggle="${esc(m.id)}">
          <span class="bh-caret" aria-hidden="true">${icon("chevronRight")}</span>
          <span class="bh-name">edit</span>
          <span class="bh-arg rtl">${esc(m.file)}</span>
          <span class="bh-add">${esc(m.add)}</span>
          <span class="bh-del">${esc(m.del)}</span>
        </div>
        ${open ? `<div class="diff-body">${lines}</div>` : ""}
      </div>`;
  }

  renderActivity(records) {
    const latest = new Map();
    for (const record of records) {
      if (record.role === "activity" && record.key) {
        const identity = record.kind === "agent" ? agentRunId(record) : record.key;
        const existing = latest.get(identity);
        if (!existing || (Number(record.revision) || 0) >= (Number(existing.revision) || 0)) latest.set(identity, record);
      }
    }
    const todo = latest.get("todo");
    const agents = [...latest.values()].filter(record => agentRecord(record) && liveAgent(record));
    const todoItems = (todo?.items || []).filter(item => item.status !== "deleted");
    const todoDone = todoItems.filter(item => item.status === "completed").length;
    const todoRows = todoItems.map(item => {
      const status = item.status === "completed" ? "done" : item.status === "in_progress" ? "active" : "pending";
      const label = item.status === "in_progress" ? item.activeForm || item.subject : item.subject;
      return `<div class="activity-task ${status}"><span class="activity-glyph">${status === "done" ? "✓" : status === "active" ? "◐" : "○"}</span><span>${esc(label)}</span></div>`;
    }).join("");
    const panel = (key, title, meta, body, defaultOpen, extraClass = "") => {
      const open = store.state.openActivity[key] ?? defaultOpen;
      return `<section class="activity-panel ${extraClass || (key === "todo" ? "todo-panel" : "agent-panel")}" aria-label="${esc(title)}">
        <button class="activity-head" type="button" data-activity-toggle="${esc(key)}" aria-expanded="${open}">
          <strong>${esc(title)}</strong><span class="activity-head-right"><span>${esc(meta)}</span><span class="bh-caret" aria-hidden="true">${icon("chevronRight")}</span></span>
        </button>${open ? `<div class="activity-body">${body}</div>` : ""}
      </section>`;
    };
    const todoPanel = todoItems.length
      ? panel("todo", "Todos", `${todoDone}/${todoItems.length}`, todoRows, false)
      : "";

    const running = agents.filter(agent => agent.status === "running").length;
    const queued = agents.length - running;
    const meta = [running && `${running} running`, queued && `${queued} queued`].filter(Boolean).join(" · ");
    const rows = agents.sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || ""))).map(agent => `
      <button class="subagent-row ${esc(agent.status)}" type="button" data-subagent-id="${esc(agentRunId(agent))}" aria-haspopup="dialog">
        <span class="subagent-glyph" aria-hidden="true"></span>
        <span class="subagent-main"><strong>${esc(agent.title || "Background agent")}</strong><span>${esc(agentProgressLine(agent))}</span></span>
        <span class="bh-caret" aria-hidden="true">${icon("chevronRight")}</span>
      </button>`).join("");
    const agentPanel = rows && panel(`subagents:${store.activeKey()}`, "Parallel work", meta, `<div class="subagent-list">${rows}</div>`, true, "subagent-panel agent-panel");
    if (!todoPanel && !agentPanel) return "";
    return `<div class="activity-stack">${todoPanel}${agentPanel}</div>`;
  }

  renderCommandNotice() {
    const notice = store.state.commandNotice;
    if (!notice || notice.sessionId !== store.activeKey()) return "";
    const stats = notice.stats;
    const message = stats
      ? `Messages ${stats.messages} · user ${stats.user} · assistant ${stats.assistant} · tools ${stats.tools} · tokens ${stats.tokens?.total || 0} · cost ${Number(stats.cost || 0).toFixed(4)}`
      : notice.message || "";
    if (notice.extension) {
      const level = notice.level === "error" || notice.level === "warning" ? notice.level : "";
      const glyph = level === "error" ? "!" : level === "warning" ? "!" : "·";
      return `<div class="extension-notice thread-status ${esc(level)}" role="status"><span class="thread-status-glyph" aria-hidden="true">${glyph}</span><span>${esc(message)}</span></div>`;
    }
    return `<section class="command-notice thread-status" role="status"><strong>${esc(notice.title || "Pi")}</strong><span>${esc(message)}</span></section>`;
  }

  /** Copies the message's source text (markdown for replies), then shows a check for a moment. */
  async copyMessage(button) {
    const id = button.closest("[data-rec]")?.dataset.rec;
    const records = store.transcript().records;
    const record = records.find(r => r.id === id);
    const turn = button.hasAttribute("data-copy-turn") && turnsOf(records).find(item => item.records.includes(record));
    const text = turn
      ? turn.records.filter(r => r.role === "assistant" && r.text).map(r => r.text).join("\n\n")
      : record?.text ?? "";
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      store.setError("Clipboard access is unavailable in this browser.");
      return;
    }
    const glyph = button.hasAttribute("data-copy-turn") ? "copyTurn" : "copy";
    const aria = button.getAttribute("aria-label");
    button.classList.add("copied");
    setHTML(button, icon("check"));
    button.setAttribute("aria-label", "Copied");
    setTimeout(() => {
      button.classList.remove("copied");
      setHTML(button, icon(glyph));
      button.setAttribute("aria-label", aria);
    }, 1500);
  }

  renderRecordCached(m, reply = null) {
    const open = m.role === "tool" || m.role === "diff"
      ? this.isOpen(m.id)
      : m.role === "dm" ? this.isOpen(dmToggleKey(m))
      : m.role === "activity" ? (store.state.openActivity[m.key] ?? false) : false;
    const sessionId = store.activeKey();
    const cached = this.renderCache.get(m);
    const signature = [sessionId, m.role, m.id, m.key, m.status, m.title, m.summary, m.text, m.direction, m.peer, m.streaming, m.pending, m.deliveryError, m.meta, m.file, m.add, m.del, m.cmd, open, open ? m.out : null, reply?.final, reply?.replies];
    if (cached?.signature.length === signature.length
      && cached.signature.every((value, index) => value === signature[index])) return cached.html;
    const html = this.renderRecord(m, reply);
    this.renderCache.set(m, { signature, html });
    return html;
  }

  renderRecord(m, reply = null) {
    if (m.role === "activity" && m.key === "compaction") {
      const status = m.status || "completed";
      const title = m.title || "Context compaction";
      const rawSummary = String(m.summary || "").trim();
      const summary = rawSummary && !/^(session )?context compact/i.test(rawSummary) ? rawSummary : "";
      return `<div class="msg activity-inline"><div class="activity-status thread-status ${esc(status)}" role="status" aria-live="polite">
        <span class="activity-status-glyph" aria-hidden="true">${status === "running" ? "◐" : status === "completed" ? "✓" : "!"}</span>
        <strong>${esc(title)}</strong>${summary ? `<span>${esc(summary)}</span>` : ""}
      </div></div>`;
    }
    if (m.role === "activity" && m.kind === "agent") {
      const status = m.status || "completed";
      return `<div class="msg activity-inline"><div class="block activity-card">
        <button class="block-head" type="button" data-subagent-id="${esc(agentRunId(m))}" aria-haspopup="dialog">
          <span class="activity-inline-glyph ${esc(status)}" aria-hidden="true">${agentStatusGlyph(status)}</span>
          <span class="bh-name">${esc(m.title || "Activity")}</span>
          <span class="bh-meta">${esc(agentLabel(m))}</span>
          <span class="bh-caret" aria-hidden="true">${icon("chevronRight")}</span>
        </button>
      </div></div>`;
    }
    if (m.role === "user") {
      const delivery = m.deliveryError ? "ERROR: Unable to send." : "";
      return `<div class="msg ${m.deliveryError ? "delivery-failed" : ""}${m.arrived && this.queuedTexts.has(m.text) ? "arrived" : ""}">
        <div class="msg-user-row">
          <div class="user-message-content"><div class="bubble" data-copy-reveal>${(m.images || []).map(image => `<img class="message-image" src="data:${esc(image.mimeType)};base64,${esc(image.data)}" alt="Attached image">`).join("")}${m.text ? `<div>${esc(m.text)}</div>` : ""}</div>${delivery ? `<div class="delivery-status">${esc(delivery)}</div>` : ""}${m.text ? copyButton("user") : ""}</div>
        </div></div>`;
    }
    if (m.role === "error") {
      return `<div class="msg"><div class="turn-error" role="alert">ERROR: ${esc(m.text || "Service unavailable.")}</div></div>`;
    }
    if (m.role === "assistant") {
      // Thinking-only and tool-only messages have no chat text; the busy line and steps cover them.
      if (!m.text) return "";
      const sessionId = store.activeKey();
      const final = !m.streaming && (reply?.final ?? true);
      const attachments = !m.streaming ? renderFileAttachments(m.text, sessionId) : "";
      return `<div class="msg${final ? "" : " reply-mid"}"><div class="assist" ${m.streaming ? `data-live-text="${esc(m.id || "")}"` : ""}><div class="markdown-content">${renderMarkdown(m.text, { sessionId, base: BASE })}</div>${attachments}</div>${final ? copyButton("assistant", reply?.replies) : ""}</div>`;
    }
    // Tool calls, diffs, and summaries belong to the turn's steps view, not the chat.
    if (m.role === "tool" || m.role === "diff" || m.role === "summary") return "";
    // A prime's run report (web posts it; read-only): header line with the run's link, then the run's reply.
    if (m.role === "report") {
      const sessionId = store.activeKey();
      const attachments = renderFileAttachments(m.text, sessionId);
      return `<div class="msg"><div class="block report"><div class="markdown-content">${renderMarkdown(m.text, { sessionId, base: BASE })}</div>${attachments}</div></div>`;
    }
    if (m.role === "dm") {
      const sessionId = store.activeKey();
      const outgoing = m.direction === "out";
      const label = outgoing ? `DM to ${m.peer || "peer"}` : `DM from ${m.peer || "peer"}`;
      const key = dmToggleKey(m);
      const open = this.isOpen(key);
      const preview = open ? "" : dmPreview(m.text);
      const attachments = open ? renderFileAttachments(m.text, sessionId) : "";
      return `<div class="msg"><div class="block dm ${outgoing ? "dm-out" : "dm-in"}${open ? " open" : ""}">
        <button class="block-head dm-head" type="button" aria-expanded="${open}" data-toggle="${esc(key)}">
          <span class="dm-head-row">
            <span class="bh-caret" aria-hidden="true">${icon("chevronRight")}</span>
            <span class="dm-dir" aria-hidden="true">${outgoing ? "→" : "←"}</span>
            <span class="bh-name">${esc(label)}</span>
          </span>
          ${preview ? `<span class="dm-preview">${esc(preview)}</span>` : ""}
        </button>
        ${open ? `<div class="dm-body"><div class="markdown-content">${renderMarkdown(m.text, { sessionId, base: BASE })}</div>${attachments}</div>` : ""}
      </div></div>`;
    }
    if (m.role === "bang") {
      return `<div class="msg"><div class="block bang">
        <div class="block-head">
          <span class="sigil">!</span>
          <span class="bh-cmd">${esc(m.cmd)}</span>
          <span class="bh-meta">${esc(m.meta)}</span>
        </div>
        ${m.out ? `<pre>${esc(m.out)}</pre>` : ""}
      </div></div>`;
    }
    return "";
  }
}

/* ---------------- model picker ---------------- */
class PiModelPicker extends HTMLElement {
  connectedCallback() {
    this.open = false;
    this.focusedIndex = 0;
    this.mode = this.dataset.mode === "default" ? "default" : "session";
    this.onDocumentPointer = e => {
      if (this.open && !this.contains(e.target)) this.close();
    };
    this.onViewport = () => { if (this.open) this.positionPopover(); };
    document.addEventListener("pointerdown", this.onDocumentPointer);
    window.addEventListener("resize", this.onViewport);
    window.addEventListener("scroll", this.onViewport, true);
    this.addEventListener("click", e => this.onClick(e));
    this.addEventListener("keydown", e => this.onKeyDown(e));
    this.unsub = store.subscribe(w => { if (w === "state") this.render(); });
    this.render();
  }
  disconnectedCallback() {
    this.unsub?.();
    document.removeEventListener("pointerdown", this.onDocumentPointer);
    window.removeEventListener("resize", this.onViewport);
    window.removeEventListener("scroll", this.onViewport, true);
  }
  /** The remote session this picker chooses for; its machine, not pi-web, decides which models exist. */
  remoteId() {
    return this.mode === "session" && !store.state.archivedSession ? store.state.remoteSessionId : null;
  }
  /** Fetched once per opening. On failure the picker falls back to pi-web's own list and says so. */
  async loadRemoteModels(id) {
    const previous = this.remote?.id === id ? this.remote.models : null;
    const request = this.remote = { id, models: previous, error: null, loading: true };
    try {
      request.models = (await api.sessionModels(id)).models || [];
    } catch (err) {
      request.error = err.message || "Could not load models from this device.";
    }
    request.loading = false;
    if (this.remote !== request || this.remoteId() !== id) return;
    const hadFocus = this.contains(document.activeElement);
    this.render();
    if (this.open && hadFocus) this.focusOption();
  }
  current() {
    return this.mode === "default"
      ? store.state.defaultModel
      : store.state.model || store.state.effectiveDefaultModel || null;
  }
  close(returnFocus = false) {
    if (!this.open) return;
    this.open = false;
    this.render();
    if (returnFocus) this.querySelector("[data-model-toggle]")?.focus();
  }
  options() { return [...this.querySelectorAll("[data-model]:not([disabled]), [data-model-automatic]:not([disabled])")]; }
  optionValue(option) { return option?.hasAttribute("data-model-automatic") ? null : option?.dataset.model; }
  onKeyDown(e) {
    if (e.key === "Escape") {
      e.preventDefault();
      this.close(true);
      return;
    }
    const toggle = e.target.closest("[data-model-toggle]");
    if (!this.open) {
      if (toggle && ["ArrowDown", "Enter", " "].includes(e.key)) {
        e.preventDefault();
        this.open = true;
        this.focusedIndex = 0;
        this.render();
        this.focusOption();
      }
      return;
    }
    const options = this.options();
    if (!options.length) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      this.focusedIndex = (this.focusedIndex + (e.key === "ArrowDown" ? 1 : -1) + options.length) % options.length;
      this.focusOption();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      this.focusedIndex = e.key === "Home" ? 0 : options.length - 1;
      this.focusOption();
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      void this.choose(this.optionValue(options[this.focusedIndex]));
    }
  }
  focusOption() {
    const options = this.options();
    const option = options[this.focusedIndex];
    option?.focus();
    option?.scrollIntoView?.({ block: "nearest" });
  }
  onClick(e) {
    const toggle = e.target.closest("[data-model-toggle]");
    if (toggle) {
      this.open = !this.open;
      this.focusedIndex = 0;
      this.render();
      if (this.open) this.focusOption();
      return;
    }
    const automatic = e.target.closest("[data-model-automatic]");
    if (automatic) {
      void this.choose(null);
      return;
    }
    const option = e.target.closest("[data-model]");
    if (option && !option.disabled) void this.choose(option.dataset.model);
  }
  async choose(id) {
    const seq = (this.chooseSeq = (this.chooseSeq || 0) + 1);
    const activeId = store.activeKey();
    const previous = this.current();
    const previousModelState = {
      model: previous,
      requestedModel: store.state.requestedModel,
      modelFallback: store.state.modelFallback,
      modelUnavailable: store.state.modelUnavailable,
    };
    this.open = false;
    if (this.mode === "default") store.set({ defaultModel: id });
    else store.set({ model: id, requestedModel: null, modelFallback: false, modelUnavailable: false });
    try {
      if (this.mode === "default") {
        const result = await api.settings(id);
        if (seq !== this.chooseSeq) return;
        store.set({
          defaultModel: result.defaultModel ?? null,
          effectiveDefaultModel: result.effectiveDefaultModel ?? null,
          defaultModelStatus: result.defaultModelStatus || "automatic",
          modelError: result.modelError || null,
        });
      } else if (activeId) {
        await api.setModel(activeId, id);
      }
    } catch (err) {
      if (seq !== this.chooseSeq) return;
      if (this.mode === "default") store.set({ defaultModel: previous });
      else if (store.activeKey() === activeId) store.set(previousModelState);
      store.setError(err.error === "model_unavailable"
        ? "That model is unavailable."
        : `Model change failed: ${err.message || err}`);
    }
  }
  positionPopover() {
    const popover = this.querySelector(".model-popover");
    const anchor = this.querySelector("[data-model-toggle]");
    if (!popover || !anchor) return;
    const a = anchor.getBoundingClientRect();
    const margin = 12;
    const gap = 8;
    const headerAllowance = 42;
    const compactListCap = 220;
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 1024;
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 768;
    const width = Math.min(276, Math.max(0, viewportWidth - margin * 2));
    const aboveRoom = Math.max(0, a.top - margin);
    const belowRoom = Math.max(0, viewportHeight - a.bottom - margin);
    const above = aboveRoom >= belowRoom;
    const sideRoom = above ? aboveRoom : belowRoom;
    const listHeight = Math.min(compactListCap, Math.max(96, sideRoom - gap - headerAllowance));
    const maxPopoverHeight = Math.max(140, Math.min(viewportHeight - margin * 2, listHeight + headerAllowance));
    const height = Math.min(popover.getBoundingClientRect().height || maxPopoverHeight, maxPopoverHeight);
    const left = Math.max(margin, Math.min(a.right - width, viewportWidth - width - margin));
    const top = above
      ? Math.max(margin, a.top - height - gap)
      : Math.min(viewportHeight - margin - height, a.bottom + gap);
    popover.style.left = `${left}px`;
    popover.style.top = `${top}px`;
    popover.style.width = `${width}px`;
    popover.style.maxHeight = `${maxPopoverHeight}px`;
    popover.querySelector(".model-list")?.style.setProperty("max-height", `${listHeight}px`);
  }
  render() {
    const current = this.current();
    const remoteId = this.remoteId();
    if (!this.open) this.remoteRequested = null;
    else if (remoteId && this.remoteRequested !== remoteId) {
      this.remoteRequested = remoteId;
      void this.loadRemoteModels(remoteId);
    }
    const remote = remoteId && this.remote?.id === remoteId ? this.remote : null;
    const loading = !!remote?.loading && !remote.models;
    const available = loading ? [] : remote?.models || store.state.models;
    const model = available.find(m => m.id === current) || store.state.models.find(m => m.id === current);
    const configuredUnavailable = this.mode === "default" && current && !model && store.state.defaultModelStatus === "unavailable";
    const chipLabel = this.mode === "default"
      ? (model?.label || (configuredUnavailable ? `${current} (unavailable)` : "Automatic"))
      : (model?.label || current || "Automatic");
    const variant = this.dataset.variant === "settings" ? "settings-chip" : "model-chip";
    const groups = new Map();
    for (const m of available) {
      const key = m.provider || m.id.split("/")[0] || "Other";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(m);
    }
    const options = [...groups.entries()].map(([provider, models]) => `
      <div class="model-group" role="group" aria-label="${esc(provider)}">
        <div class="model-group-label">${esc(provider)}</div>
        ${models.map(m => `
          <button class="model-option ${m.id === current ? "current" : ""}" role="option"
            aria-selected="${m.id === current}" data-model="${esc(m.id)}">
            <span class="model-option-main">${esc(m.label || m.id)}</span>
            <span class="model-option-meta">${esc(m.provider || "")}</span>
            ${m.id === current ? `<span class="model-option-check">✓</span>` : ""}
          </button>`).join("")}
      </div>`).join("");
    const automatic = this.mode === "default" ? `
      <button class="model-option ${current === null ? "current" : ""}" role="option"
        aria-selected="${current === null}" data-model-automatic>
        <span class="model-option-main">Automatic</span>
        <span class="model-option-meta">first available model</span>
        ${current === null ? `<span class="model-option-check">✓</span>` : ""}
      </button>` : "";
    const sessionFallback = this.mode === "session" && store.state.modelFallback && store.state.requestedModel
      ? `<div class="model-unavailable">${esc(store.state.requestedModel)} is unavailable.<br><span>Using ${esc(model?.label || current || "no model")}</span></div>`
      : this.mode === "session" && store.state.modelUnavailable && store.state.requestedModel
        ? `<div class="model-unavailable">Model unavailable:<br><span>${esc(store.state.requestedModel)}</span></div>`
        : "";
    const unavailable = configuredUnavailable ? `
      <div class="model-unavailable">Configured model unavailable:<br><span>${esc(current)}</span></div>` : sessionFallback;
    const remoteNote = remote?.error && !remote.models
      ? `<div class="model-unavailable">${esc(remote.error)}<br>Showing pi-web's own models.</div>` : "";
    const empty = loading ? `<div class="model-empty">Loading models…</div>` : !options && !unavailable
      ? `<div class="model-empty">No models available.<br><span>Connect a provider in Settings.</span></div>` : "";
    const popoverId = this._popoverId ||= `model-popover-${Math.random().toString(36).slice(2, 9)}`;
    setHTML(this, `<div class="model-picker">
      <button class="${variant}" data-model-toggle aria-haspopup="listbox" aria-controls="${popoverId}" aria-expanded="${this.open}"
        title="Choose model">${esc(chipLabel)}</button>
      ${this.open ? `<div id="${popoverId}" class="model-popover" role="dialog" aria-label="Choose model">
        <div class="model-popover-head">Choose model</div>
        <div class="model-list" role="listbox">${automatic}${remoteNote}${unavailable}${options || empty}</div>
      </div>` : ""}
    </div>`);
    if (this.open) this.positionPopover();
  }
}

/* ---------------- context window ---------------- */
const tokenLabel = value => {
  const tokens = Number(value);
  if (!Number.isFinite(tokens)) return "—";
  return tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(Math.round(tokens));
};
class PiContextMeter extends HTMLElement {
  connectedCallback() {
    this.open = false;
    this.info = null;
    this.loading = false;
    this.sessionId = null;
    this.wasStreaming = false;
    this.seenAssistantId = null;
    this.turnEpoch = 0;
    this.cache = new Map();
    this.unsub = store.subscribe(w => {
      if (w === "state" || w === "transcript") this.sync();
    });
    this.addEventListener("click", e => {
      if (e.target.closest("[data-context-toggle]")) {
        this.open = !this.open;
        this.render();
      }
    });
    this.sync();
  }
  disconnectedCallback() { this.unsub?.(); }
  async sync() {
    const id = store.activeKey();
    if (!id) {
      this.sessionId = null;
      this.contextKey = null;
      this.wasStreaming = false;
      this.seenAssistantId = null;
      this.turnEpoch = 0;
      this.info = null;
      this.loading = false;
      this.render();
      return;
    }
    if (id !== this.sessionId) {
      this.sessionId = id;
      this.contextKey = null;
      this.wasStreaming = false;
      this.seenAssistantId = null;
      this.turnEpoch = 0;
      this.open = false;
      this.info = this.cache.get(id) || null;
      this.loading = !this.info;
      this.render();
    }
    const transcript = store.transcript(id);
    const lastAssistant = [...transcript.records].reverse().find(record => record.role === "assistant");
    const remoteUsed = store.remoteSession()?.context?.used ?? "";
    if (this.wasStreaming && !transcript.streaming) this.turnEpoch++;
    this.wasStreaming = !!transcript.streaming;
    if (!transcript.streaming && lastAssistant?.id) {
      if (this.seenAssistantId && lastAssistant.id !== this.seenAssistantId) this.turnEpoch++;
      this.seenAssistantId = lastAssistant.id;
    }
    // Avoid fetching on every streaming text delta; fetch immediately on switch (in parallel with transcript),
    // on model change, when a turn completes, or when remote usage changes.
    if (transcript.streaming && this.contextKey?.startsWith(`${id}:`) && !remoteUsed) return;
    const key = `${id}:${store.state.model || ""}:${remoteUsed}:${this.turnEpoch}`;
    if (key === this.contextKey) return;
    this.contextKey = key;
    if (!this.info) { this.loading = true; this.render(); }
    try {
      const info = await api.context(id);
      this.cache.set(id, info);
      if (id !== store.activeKey()) return;
      this.info = info;
      this.loading = false;
      this.render();
    } catch (err) {
      // A detached copy the server could not attach as it loaded: say so now, not only when a message fails.
      if (err?.error === "sync_detached" && id === store.activeKey()) store.setError(err.message);
      if (id === store.activeKey()) { this.info = null; this.loading = false; this.render(); }
    }
  }
  render() {
    const info = this.info;
    if (!store.activeKey()) { this.innerHTML = ""; return; }
    const percent = Number.isFinite(info?.percent) ? info.percent : null;
    const tone = percent == null ? "unknown" : percent >= 85 ? "danger" : percent >= 70 ? "warn" : "ok";
    const label = percent == null ? (this.loading ? "Context…" : "Context unavailable") : `${tokenLabel(info.used)} / ${tokenLabel(info.window)} · ${percent}%`;
    const shortLabel = percent == null ? (this.loading ? "…" : "—") : `${percent}%`;
    const details = info && percent != null ? `<div class="context-popover" role="status">
      <strong>Context window</strong>
      <span>${tokenLabel(info.used)} used · ${tokenLabel(info.remaining)} remaining</span>
      <span>Input ${tokenLabel(info.input)} · cache ${tokenLabel((info.cacheRead || 0) + (info.cacheWrite || 0))}</span>
      ${info.model ? `<span>${esc(info.model)}</span>` : ""}
    </div>` : "";
    this.innerHTML = `<div class="context-meter ${tone}">
      <button data-context-toggle aria-expanded="${this.open}" ${this.loading && percent == null ? `aria-busy="true"` : ""} title="Context window usage">
        <span class="ctx-full">${label}</span><span class="ctx-short">${shortLabel}</span>${percent != null ? `<i><b style="width:${percent}%"></b></i>` : ""}
      </button>
      ${this.open ? details : ""}
    </div>`;
  }
}

/* ---------------- thinking effort ---------------- */
const THINKING_HINTS = { off: "no reasoning", minimal: "fastest", low: "quick", medium: "balanced", high: "thorough", xhigh: "deeper", max: "most thorough" };
class PiThinkingPicker extends HTMLElement {
  connectedCallback() {
    this.open = false;
    this.info = null;
    this.addEventListener("click", e => {
      const toggle = e.target.closest("[data-thinking-toggle]");
      if (toggle) { this.open = !this.open; this.render(); return; }
      const option = e.target.closest("[data-thinking-level]");
      if (option) void this.choose(option.dataset.thinkingLevel);
    });
    this.addEventListener("keydown", e => {
      if (e.key === "Escape" && this.open) { e.preventDefault(); this.open = false; this.render(); this.querySelector("[data-thinking-toggle]")?.focus(); }
    });
    this.onDocumentPointer = e => { if (this.open && !this.contains(e.target)) { this.open = false; this.render(); } };
    document.addEventListener("pointerdown", this.onDocumentPointer);
    this.unsub = store.subscribe(w => { if (w === "state") this.sync(); });
    this.sync();
  }
  disconnectedCallback() {
    this.unsub?.();
    document.removeEventListener("pointerdown", this.onDocumentPointer);
  }
  async sync() {
    const id = store.activeKey();
    if (!id) return;
    const remoteLevel = store.remoteSession()?.thinkingLevel || null;
    if (id === this.sessionId) {
      if (remoteLevel && this.info && this.info.level !== remoteLevel) {
        this.info = { ...this.info, level: remoteLevel };
        this.render();
      }
      return;
    }
    this.sessionId = id;
    this.open = false;
    const seq = (this.syncSeq = (this.syncSeq || 0) + 1);
    // Keep the effort control present even when a provider does not advertise
    // reasoning metadata. Pi will clamp unsupported choices server-side.
    this.info = { level: remoteLevel || "medium", levels: THINKING_LEVELS, supported: true };
    this.render();
    try {
      const info = await api.thinking(id);
      if (seq !== this.syncSeq || id !== store.activeKey() || !Array.isArray(info.levels)) return;
      this.info = info.levels.length > 1
        ? info
        : { ...this.info, level: info.level || this.info.level };
      this.render();
    } catch { /* retain the available fallback while a server is restarting */ }
  }
  async choose(level) {
    const id = store.activeKey();
    if (!id) return;
    const seq = (this.chooseSeq = (this.chooseSeq || 0) + 1);
    const previous = this.info;
    this.info = { ...(previous || { levels: THINKING_LEVELS, supported: true }), level };
    this.open = false;
    this.render();
    try {
      const result = await api.setThinking(id, level);
      if (seq !== this.chooseSeq || id !== store.activeKey()) return;
      this.info = result;
      this.render();
    } catch (err) {
      if (seq === this.chooseSeq && id === store.activeKey()) {
        this.info = previous;
        this.render();
      }
      store.setError(`Thinking effort change failed: ${err.message || err}`);
    }
  }
  render() {
    const info = this.info;
    if (!info?.levels?.length) { this.innerHTML = ""; return; }
    const level = info.level || "off";
    this.innerHTML = `<div class="thinking-picker">
      <button class="thinking-chip" data-thinking-toggle aria-haspopup="listbox" aria-expanded="${this.open}" title="Thinking effort">${esc(level)}</button>
      ${this.open ? `<div class="model-popover thinking-popover" role="dialog" aria-label="Thinking effort">
        <div class="model-popover-head">Thinking effort</div>
        <div class="model-list" role="listbox"><div class="model-group">
        ${info.levels.map(item => `<button class="model-option ${item === level ? "current" : ""}" role="option" aria-selected="${item === level}" data-thinking-level="${esc(item)}">
          <span class="model-option-main">${esc(item)}</span>
          <span class="model-option-meta">${esc(THINKING_HINTS[item] || "")}</span>
          ${item === level ? `<span class="model-option-check">✓</span>` : ""}
        </button>`).join("")}
        </div></div>
      </div>` : ""}
    </div>`;
  }
}

/* ---------------- composer ---------------- */
class PiComposer extends HTMLElement {
  connectedCallback() {
    this.innerHTML = `<div class="composer-outer">
      <button class="scroll-bottom-btn hidden" type="button" data-act="scroll-bottom" aria-label="Scroll to bottom" title="Scroll to bottom">↓</button>
      <div class="composer-pad"><div class="composer">
      <div class="command-popover hidden" role="listbox" aria-label="Pi commands"></div>
      <div class="composer-attachments"></div>
      <textarea rows="1"></textarea>
      <div class="composer-foot">
        <div class="attachment-picker">
          <span class="attach-btn" aria-hidden="true">＋</span>
          <input class="image-input" type="file" accept="image/*" multiple title="Attach images" aria-label="Attach images">
        </div>
        <pi-context-meter></pi-context-meter>
        <pi-model-picker data-mode="session" data-variant="composer"></pi-model-picker>
        <pi-thinking-picker></pi-thinking-picker>
        <button class="mic-btn" type="button" aria-pressed="false" hidden></button>
        <button class="stop-btn hidden" type="button" aria-label="Stop" title="Stop"><span class="sq" aria-hidden="true"></span>Stop</button>
        <button class="send-btn" type="button" title="Send" aria-label="Send message">↑</button>
      </div>
    </div></div></div>`;
    this.ta = this.querySelector("textarea");
    this.attachments = [];
    this.sendingIds = new Set();
    this.stoppingIds = new Set();
    this.attachmentsEl = this.querySelector(".composer-attachments");
    this.imageInput = this.querySelector(".image-input");
    this.stopBtn = this.querySelector(".stop-btn");
    // An off-screen copy measures the draft, so the visible editor never collapses mid-typing (which flickered and lost its scroll).
    this.measure = this.ta.cloneNode();
    this.measure.className = "composer-measure";
    this.measure.setAttribute("aria-hidden", "true");
    this.measure.tabIndex = -1;
    this.ta.after(this.measure);
    this.sendBtn = this.querySelector(".send-btn");

    this.initDictation();
    this.ta.addEventListener("input", () => {
      this.dictation?.cancel(); // typing takes over; what was heard so far stays
      const id = store.activeKey();
      store.setDraft(this.ta.value, id);
      this.resizeEditor();
      void this.syncCommands();
    });
    // Coming back to a long draft shows its end, where typing continues.
    this.ta.addEventListener("focus", () => {
      if (this.ta.selectionEnd === this.ta.value.length) this.ta.scrollTop = this.ta.scrollHeight;
    });
    this.onViewportResize = () => this.resizeEditor();
    const view = this.ownerDocument?.defaultView;
    view?.addEventListener("resize", this.onViewportResize);
    view?.visualViewport?.addEventListener("resize", this.onViewportResize);
    this.imageInput.addEventListener("change", () => {
      void this.addFiles(this.imageInput.files);
      this.imageInput.value = "";
    });
    this.ta.addEventListener("paste", e => {
      // Safari and some Chromium builds expose pasted screenshots only through items.
      const files = [...(e.clipboardData?.items || [])].filter(item => item.kind === "file" && item.type.startsWith("image/")).map(item => item.getAsFile()).filter(Boolean);
      if (files.length) { e.preventDefault(); void this.addFiles(files); }
    });
    this.addEventListener("click", e => {
      if (e.target.closest("[data-act='scroll-bottom']")) {
        this.closest("[data-screen='chat']")?.querySelector("pi-thread")?.scrollToBottom?.();
        return;
      }
      const removeImage = e.target.closest("[data-remove-image]");
      if (removeImage) {
        const id = store.activeKey();
        const attachments = store.draftAttachments(id).slice();
        attachments.splice(Number(removeImage.dataset.removeImage), 1);
        store.setDraftAttachments(attachments, id);
        this.attachments = attachments;
        this.renderAttachments();
        return;
      }
      const option = e.target.closest("[data-command-index]");
      if (!option) return;
      this.commandIndex = Number(option.dataset.commandIndex);
      this.chooseCommand();
    });
    this.ta.addEventListener("keydown", e => {
      if (this.commandOpen && this.commandQuery() !== null && ["ArrowDown", "ArrowUp", "Tab", "Escape"].includes(e.key)) {
        if (e.key === "Escape") { e.preventDefault(); this.closeCommands(); return; }
        if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); this.moveCommand(e.key === "ArrowDown" ? 1 : -1); return; }
        if (e.key === "Tab") { e.preventDefault(); this.chooseCommand(); return; }
      }
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !mobile()) {
        e.preventDefault();
        void this.send(e.altKey ? "followUp" : undefined);
      }
    });
    this.sendBtn.addEventListener("pointerdown", e => {
      if (!store.transcript().streaming) return;
      this.sendHoldTimer = setTimeout(() => {
        this.sendHoldTimer = null;
        this.sendHeld = true;
        void this.send("followUp");
      }, 500);
      this.sendBtn.setPointerCapture?.(e.pointerId);
    });
    const cancelSendHold = () => {
      if (this.sendHoldTimer) clearTimeout(this.sendHoldTimer);
      this.sendHoldTimer = null;
    };
    this.sendBtn.addEventListener("pointerup", cancelSendHold);
    this.sendBtn.addEventListener("pointercancel", cancelSendHold);
    this.sendBtn.addEventListener("click", e => {
      e.preventDefault();
      if (this.sendHeld) { this.sendHeld = false; return; }
      void this.send();
    });
    this.stopBtn.addEventListener("click", () => {
      const id = store.activeKey();
      if (!id || this.stoppingIds.has(id)) return;
      this.stoppingIds.add(id);
      this.sync();
      api.stop(id)
        .catch(err => {
          this.stoppingIds.delete(id);
          store.setError(`Stop failed: ${err.message || err}`);
          this.sync();
        });
    });
    this.unsub = store.subscribe(w => { if (w === "state" || w === "transcript") this.sync(); });
    this.commands = [];
    this.allCommands = [];
    this.commandRequest = 0;
    this.commandOpen = false;
    this.commandIndex = 0;
    this.commandSessionId = null;
    this.sync();
  }
  /** The microphone, where the browser has Apple's speech recognition. Spoken words go in at the cursor. */
  initDictation() {
    const Recognizer = speechRecognizer(this.ownerDocument?.defaultView);
    if (!Recognizer) return;
    this.micBtn = this.querySelector(".mic-btn");
    this.micBtn.innerHTML = icon("mic");
    this.micBtn.hidden = false;
    let before = "", after = "", id = null;
    const show = listening => {
      this.micBtn.setAttribute("aria-pressed", String(listening));
      this.micBtn.title = listening ? "Stop dictating" : "Dictate";
      this.micBtn.setAttribute("aria-label", this.micBtn.title);
    };
    this.dictation = new Dictation(Recognizer, {
      lang: navigator.language,
      onState: show,
      onProblem: message => toast(message),
      onText: spoken => {
        if (id !== store.activeKey()) return;
        const { text, caret } = insertSpoken(before, spoken, after);
        this.ta.value = text;
        this.ta.setSelectionRange?.(caret, caret);
        store.setDraft(text, id);
        this.resizeEditor();
        this.ta.scrollTop = this.ta.scrollHeight;
      },
    });
    this.micBtn.addEventListener("click", () => {
      if (this.dictation.listening) { this.dictation.stop(); return; }
      id = store.activeKey();
      if (!id) return;
      before = this.ta.value.slice(0, this.ta.selectionStart);
      after = this.ta.value.slice(this.ta.selectionEnd);
      this.dictation.start();
    });
    show(false);
  }

  disconnectedCallback() {
    this.unsub?.();
    this.dictation?.cancel();
    const view = this.ownerDocument?.defaultView;
    view?.removeEventListener("resize", this.onViewportResize);
    view?.visualViewport?.removeEventListener("resize", this.onViewportResize);
    if (this.sendHoldTimer) clearTimeout(this.sendHoldTimer);
  }

  lineHeight() {
    const styles = this.ownerDocument?.defaultView?.getComputedStyle?.(this.ta);
    const value = Number.parseFloat(styles?.lineHeight || "");
    return Number.isFinite(value) && value > 0 ? value : 22.5;
  }

  editorPadding() {
    const styles = this.ownerDocument?.defaultView?.getComputedStyle?.(this.ta);
    const top = Number.parseFloat(styles?.paddingTop || "") || 11;
    const bottom = Number.parseFloat(styles?.paddingBottom || "") || 4;
    return top + bottom;
  }

  collapsedEditorHeight() {
    return Math.ceil(this.lineHeight() + this.editorPadding());
  }

  viewportHeight() {
    const view = this.ownerDocument?.defaultView;
    return Math.max(0, view?.visualViewport?.height || view?.innerHeight || this.ownerDocument?.documentElement?.clientHeight || 768);
  }

  maxEditorHeight(collapsed) {
    const app = this.closest("main.col") || this.closest("pi-app");
    const headerHeight = app?.querySelector("pi-header .bar")?.getBoundingClientRect?.().height || 0;
    const composer = this.querySelector(".composer");
    const composerHeight = composer?.getBoundingClientRect?.().height || 0;
    const editorHeight = this.ta.getBoundingClientRect?.().height || collapsed;
    const fixedHeight = Math.max(52, composerHeight > editorHeight ? composerHeight - editorHeight : 52);
    const minChatHeight = Math.ceil(this.lineHeight() * 2 + 24);
    const available = this.viewportHeight() - headerHeight - minChatHeight - fixedHeight;
    return Math.max(collapsed, available);
  }

  /** Typing grows the editor from 1 line up to 3 lines at most, then it scrolls. */
  autoEditorHeight(collapsed, maxHeight) {
    const threeLines = Math.ceil(this.lineHeight() * 3 + this.editorPadding());
    return Math.max(collapsed, Math.min(maxHeight, threeLines));
  }

  resizeEditor() {
    if (!this.ta) return;
    const collapsed = this.collapsedEditorHeight();
    const scroller = this.closest("pi-app")?.querySelector(".scrollable");
    const pinned = scroller && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 24;
    const before = this.ta.style.height;
    this.measure.value = this.ta.value;
    const contentHeight = Math.max(this.measure.scrollHeight || 0, collapsed);
    const maxHeight = this.autoEditorHeight(collapsed, this.maxEditorHeight(collapsed));
    const height = `${Math.ceil(Math.min(contentHeight, maxHeight))}px`;
    if (height !== before) this.ta.style.height = height;
    this.ta.style.overflowY = contentHeight > maxHeight ? "auto" : "hidden";
    // A taller editor shrinks the transcript; keep the latest reply in view if it was.
    if (pinned && height !== before) scroller.scrollTop = scroller.scrollHeight;
  }

  scrollToLatest() {
    const scroller = this.closest("pi-app")?.querySelector(".scrollable");
    if (!scroller) return;
    scroller.scrollTop = scroller.scrollHeight;
    requestAnimationFrame(() => { scroller.scrollTop = scroller.scrollHeight; });
  }

  commandQuery() {
    const match = this.ta.value.match(/^\/([^\s]*)$/);
    return match ? match[1].toLowerCase() : null;
  }
  addPendingMessage(id, text, images) {
    const pendingId = `pending:${id}:${Date.now()}:${++pendingMessageSequence}`;
    store.transcript(id).records.push({ id: pendingId, pendingId, role: "user", text, images, pending: true });
    store.notify("transcript");
    return pendingId;
  }
  markPendingMessage(id, pendingId, message) {
    if (!pendingId) return;
    const record = store.transcript(id).records.find(item => item.pendingId === pendingId);
    if (!record) return;
    record.pending = false;
    record.deliveryError = message;
    store.notify("transcript");
  }
  async syncCommands() {
    const query = this.commandQuery();
    const id = store.activeKey();
    if (query === null || !id) { this.closeCommands(); return; }
    const request = ++this.commandRequest;
    try {
      if (id !== this.commandSessionId) {
        const result = await api.commands(id);
        if (request !== this.commandRequest || id !== store.activeKey() || this.commandQuery() === null) return;
        this.allCommands = result.commands || [];
        this.commandSessionId = id;
      }
      if (request !== this.commandRequest || id !== store.activeKey() || this.commandQuery() === null) return;
      this.commands = this.allCommands.filter(command => !query || command.name.toLowerCase().includes(query));
      if (query !== this.lastCommandQuery) {
        this.commandIndex = 0;
        this.lastCommandQuery = query;
      } else if (this.commandIndex >= this.commands.length) {
        this.commandIndex = Math.max(0, this.commands.length - 1);
      }
      this.commandOpen = this.commands.length > 0;
      this.renderCommands();
    } catch {
      if (request === this.commandRequest) this.closeCommands();
    }
  }
  closeCommands() {
    this.commandOpen = false;
    this.renderCommands();
  }
  moveCommand(delta) {
    if (!this.commands.length) return;
    this.commandIndex = (this.commandIndex + delta + this.commands.length) % this.commands.length;
    this.renderCommands();
  }
  chooseCommand() {
    const command = this.commands[this.commandIndex];
    if (!command) return;
    if (!this.ta.value.startsWith("/")) return;
    this.ta.value = `/${command.name} `;
    store.setDraft(this.ta.value);
    this.closeCommands();
    if (command.name === "login" && store.state.remoteSessionId === store.activeKey()) {
      void this.send();
      return;
    }
    this.ta.focus();
  }
  renderCommands() {
    const popover = this.querySelector(".command-popover");
    if (!popover) return;
    popover.classList.toggle("hidden", !this.commandOpen);
    popover.innerHTML = this.commands.map((command, index) => `<button class="command-option ${index === this.commandIndex ? "current" : ""}" data-command-index="${index}"><span>/${esc(command.name)}</span><small>${esc([command.description || command.source || "", command.argumentHint || ""].filter(Boolean).join(" "))}</small></button>`).join("");
  }

  async handleCommandResult(id, result) {
    if (store.activeKey() !== id) return;
    const action = result?.action;
    if (action === "machine-login") {
      if (store.state.remoteSessionId === id && store.remoteSession(id)?.device === result.device) {
        store.set({
          machineProviderLogin: {
            sessionId: id,
            device: result.device,
            hostId: result.hostId,
            ...(result.providerId ? { providerId: result.providerId } : {}),
          },
        });
      }
      return;
    }
    if (action === "settings") { store.set({ view: "settings", commandNotice: null }); return; }
    if (action === "model-picker") {
      const picker = this.querySelector("pi-model-picker");
      if (picker) { picker.open = true; picker.focusedIndex = 0; picker.render(); picker.focusOption?.(); }
      return;
    }
    if (action === "download") {
      const link = document.createElement("a");
      link.href = api.exportSession(id, result.format || "html");
      link.download = "";
      document.body.appendChild(link);
      link.click();
      link.remove();
      store.set({ commandNotice: { sessionId: id, title: "Export", message: "Session download started." } });
      return;
    }
    if (action === "copy") {
      try {
        await navigator.clipboard.writeText(result.text || "");
        if (store.activeKey() === id) store.set({ commandNotice: { sessionId: id, title: "Copy", message: "Copied the last agent message." } });
      } catch {
        if (store.activeKey() === id) store.setError("Clipboard access is unavailable in this browser.");
      }
      return;
    }
    if (action === "share") {
      store.set({ commandNotice: { sessionId: id, title: "Share", message: result.url || "Private gist created." } });
      return;
    }
    if (action === "notice") {
      store.set({ commandNotice: { sessionId: id, title: result.title, message: result.message, stats: result.stats } });
      return;
    }
    if (action === "refresh") {
      await openTranscript(id);
      if (store.activeKey() === id) store.set({ commandNotice: result.notice === false ? null : { sessionId: id, title: "Pi", message: result.message || "Done." } });
      return;
    }
    if (action === "sidebar") { store.set({ railOpen: true, drawerOpen: true, commandNotice: null }); return; }
    if (action === "new") {
      if (store.state.chatId || !store.state.projectId) await newChat();
      else await newProjectSession(store.state.projectId);
      return;
    }
    if (action === "fork") {
      try {
        const result = await api.forkSession(id);
        if (store.activeKey() !== id) return;
        await refreshState();
        if (store.activeKey() !== id) return;
        if (result.projectId) selectSession(result.projectId, result.id);
        else selectChat(result.id);
      } catch (error) {
        if (store.activeKey() === id) store.setError(error.message || error.error || "Could not fork this session.");
      }
      return;
    }
    if (action === "quit") {
      if (store.state.remoteSessionId === id) {
        const meta = store.remoteSession();
        store.set({
          confirm: {
            type: "closeRemote",
            id,
            label: meta?.title || "Session",
            device: meta?.device || "device",
            error: null,
          },
        });
        return;
      }
      await closeConversation(id, store.state.chatId ? "chat" : "session");
      return;
    }
    if (action) store.set({ commandNotice: { sessionId: id, title: "Pi", message: result.message || action } });
  }

  async addFiles(files) {
    const id = store.activeKey();
    if (!id) return;
    for (const file of [...(files || [])]) {
      const draft = store.draftData(id);
      if (!file.type.startsWith("image/") || store.draftAttachments(id).length + (draft?.pendingAttachments || 0) >= 4) continue;
      if (file.size > 6_000_000) { store.setError("Images must be smaller than 6 MB."); continue; }
      store.setDraftPendingAttachments((draft?.pendingAttachments || 0) + 1, id);
      if (store.activeKey() === id) this.sync();
      try {
        const data = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
          reader.onerror = reject;
          reader.readAsDataURL(file);
        });
        store.setDraftAttachments([...store.draftAttachments(id), { type: "image", data, mimeType: file.type, name: file.name }], id);
        if (store.activeKey() === id) {
          this.attachments = store.draftAttachments(id).slice();
          this.renderAttachments();
        }
      } catch {
        store.setError("Could not read attached image.");
      } finally {
        store.setDraftPendingAttachments(Math.max(0, (store.draftData(id)?.pendingAttachments || 0) - 1), id);
        if (store.activeKey() === id) this.sync();
      }
    }
  }
  renderAttachments() {
    this.attachmentsEl.innerHTML = this.attachments.map((image, index) => `<div class="attachment-thumb"><img src="data:${esc(image.mimeType)};base64,${esc(image.data)}" alt="${esc(image.name || "Attached image")}"><button type="button" data-remove-image="${index}" aria-label="Remove image">×</button></div>`).join("");
  }
  // The question card (pi-extension-ui) when the open conversation's question takes typed text.
  asking(id = store.activeKey()) {
    const card = document.querySelector("pi-extension-ui");
    return card?.acceptsText?.(id) ? card : null;
  }

  async answer(id, card) {
    const rawText = this.ta.value;
    const sentRevision = store.draftData(id)?.revision;
    this.sendingIds.add(id);
    store.setDraftSending(true, id);
    this.sync();
    try {
      if (await card.answer(rawText) && store.draftData(id)?.revision === sentRevision) {
        store.setDraft("", id);
        if (store.activeKey() === id) this.ta.value = "";
      }
    } finally {
      this.sendingIds.delete(id);
      store.setDraftSending(false, id);
      if (store.activeKey() === id) this.sync();
    }
  }

  async send(forcedMode) {
    this.dictation?.cancel();
    const id = store.activeKey();
    const text = this.ta.value.trim();
    const rawText = this.ta.value;
    const card = !forcedMode && !text.startsWith("/") && !text.startsWith("!") ? this.asking(id) : null;
    if (card) {
      if (!this.sendingIds.has(id)) await this.answer(id, card);
      return;
    }
    const draft = store.draftData(id);
    const attachments = store.draftAttachments(id).slice();
    if (!id || (!text && !attachments.length) || store.transcript(id).compacting || store.transcript(id).watch
      || draft?.pendingAttachments || this.sendingIds.has(id)) return;
    const images = attachments.map(({ type, data, mimeType }) => ({ type, data, mimeType }));
    // While a turn runs the message is queued; the server's queue shows it until Pi delivers it.
    const queuedSend = runningHere(store.transcript(id)) && !text.startsWith("/") && !text.startsWith("!");
    const pendingId = !text.startsWith("/") && !text.startsWith("!") && !queuedSend
      ? this.addPendingMessage(id, text, images)
      : null;
    this.sendingIds.add(id);
    store.setDraftSending(true, id);
    this.scrollToLatest();
    this.ta.value = "";
    this.resizeEditor();
    this.attachments = [];
    this.renderAttachments();
    store.setDraft("", id);
    store.setDraftAttachments([], id);
    const sentRevision = store.draftData(id)?.revision;
    store.set({ commandNotice: null });
    this.sync();
    const streaming = runningHere(store.transcript(id));
    const mode = forcedMode || (streaming ? "steer" : "prompt");
    try {
      if (text.startsWith("!")) {
        await api.bang(id, text.slice(1).trim());
      } else if (text.startsWith("/")) {
        const result = await api.command(id, text, mode);
        if (store.activeKey() === id) await this.handleCommandResult(id, result);
      } else {
        await api.message(id, text, mode, images, pendingId);
        // The first prompt is what makes a new session real: show it in the sidebar now.
        const node = store.state.projects.map(p => store.findSession(id, p.sessions)).find(Boolean);
        if (node && isDraft(node)) { node.draft = false; store.notify("state"); }
      }
      if (store.draftData(id)?.revision === sentRevision) store.clearDraft(id);
    } catch (err) {
      const message = err.error === "model_required"
        ? "No model is available."
        : err.message || err.error || String(err);
      this.markPendingMessage(id, pendingId, message);
      const currentDraft = store.draftData(id);
      if (currentDraft?.revision === sentRevision) {
        store.setDraft(rawText, id);
        store.setDraftAttachments(attachments, id);
      }
      store.setError(err.error === "model_required"
        ? "No model is available. Connect a provider or choose one in Settings."
        : `Send failed: ${err.message || err.error || String(err)}`);
    } finally {
      this.sendingIds.delete(id);
      store.setDraftSending(false, id);
      if (store.activeKey() === id) {
        this.ta.value = store.draft(id);
        this.attachments = store.draftAttachments(id).slice();
        this.renderAttachments();
        this.sync();
      }
    }
  }

  sync() {
    const t = store.transcript();
    const p = store.project();
    const compacting = !!t.compacting;
    this.ta.placeholder = store.inProject() && p ? `Ask about ${projectLabel(p)}…` : "Send a message…";
    const activeId = store.activeKey();
    const draft = store.draft(activeId);
    if (activeId !== this.draftSessionId) {
      this.dictation?.cancel();
      this.attachments = store.draftAttachments(activeId).slice();
      this.renderAttachments();
    }
    if (activeId !== this.draftSessionId || (this.ta.value !== draft && document.activeElement !== this.ta)) this.ta.value = draft;
    this.draftSessionId = activeId;
    if (activeId !== this.commandSessionId) {
      this.commandSessionId = null;
      this.commands = [];
      this.allCommands = [];
      this.closeCommands();
    }
    if (this.commandQuery() !== null && activeId) void this.syncCommands();
    else this.renderCommands();
    const error = store.state.error;
    const archived = store.state.archivedSession;
    const remoteOffline = !!(store.state.remoteSessionId && !store.remoteSession());
    const offlineDevice = store.state.remoteSessionMeta?.device || "Device";
    const readOnly = !!archived || remoteOffline;
    this.ta.classList.toggle("busy", t.streaming || compacting);
    this.ta.classList.toggle("error", !!error || remoteOffline);
    this.ta.placeholder = error || (archived
      ? `Archived session on ${archived.device} (read-only) — click Resume to continue`
      : remoteOffline
      ? `${offlineDevice} is offline — waiting to reconnect…`
      : compacting
        ? "Compacting context…"
        : t.watch ? `Running on ${t.watch}…`
          : t.streaming ? "Enter a steering message, alt+enter a follow-up…"
          : store.inProject() && p ? `Ask about ${projectLabel(p)}…` : "Send a message…");
    const watching = !!t.watch;
    const activeRunning = runningHere(t);
    if (!activeRunning && activeId) this.stoppingIds.delete(activeId);
    const stopping = !!activeId && this.stoppingIds.has(activeId);
    this.stopBtn.classList.toggle("hidden", !activeRunning || readOnly);
    this.stopBtn.disabled = stopping;
    this.stopBtn.setAttribute("aria-busy", String(stopping));
    this.stopBtn.innerHTML = stopping ? '<span class="sq" aria-hidden="true"></span>Stopping…' : '<span class="sq" aria-hidden="true"></span>Stop';
    const draftState = store.draftData(activeId);
    // Keep the editor enabled while a send POST is in flight so focus is preserved and follow-up typing is never blocked;
    // sendingIds prevents duplicate submissions.
    this.ta.disabled = readOnly;
    if (this.micBtn) this.micBtn.disabled = readOnly;
    this.imageInput.disabled = !!draftState?.sending || readOnly;
    this.sendBtn.disabled = compacting || watching || !!draftState?.sending || !!draftState?.pendingAttachments || readOnly;
    this.sendBtn.setAttribute("aria-busy", String(!!draftState?.sending));
    // While Pi waits for a typed answer, the message box answers it.
    const answering = !!this.asking(activeId);
    this.sendBtn.classList.toggle("answer", answering);
    this.sendBtn.textContent = answering ? "Answer" : "↑";
    this.sendBtn.title = answering ? "Answer Pi's question" : watching ? `Running on ${t.watch}…` : "Send";
    this.sendBtn.setAttribute("aria-label", answering ? "Answer Pi's question" : "Send message");
    if (answering) this.ta.placeholder = "Type your answer…";
    this.resizeEditor();
  }
}

customElements.define("pi-thread", PiThread);
customElements.define("pi-model-picker", PiModelPicker);
customElements.define("pi-context-meter", PiContextMeter);
customElements.define("pi-thinking-picker", PiThinkingPicker);
customElements.define("pi-composer", PiComposer);
