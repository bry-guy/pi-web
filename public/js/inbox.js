import { api, BASE, refreshPrimes } from "./api.js";
import { renderMarkdown } from "./markdown.js";
import { esc, mobile, restoreConversation, selectArchivedSession, selectChat, selectRemoteSession, selectSession, selectSessionById } from "./shell.js";
import { inboxSignature } from "./sidebar-model.js";
import { setHTML, store, toast } from "./store.js";

/* ---------------- inbox ---------------- */
export const inboxPreview = item => item.waitingDialog
  || item.ask?.prompt
  || (item.waiting ? "Waiting for your answer" : item.unread ? "Unread reply" : "To do");

export const isTodo = id => (store.state.todos || []).some(todo => todo.id === id);

export async function setTodo(todo, on) {
  const before = store.state.todos || [];
  const without = before.filter(item => item.id !== todo.id);
  store.set({ todos: on ? [...without, { ...todo, at: new Date().toISOString() }] : without });
  try {
    const { todos } = on ? await api.setTodo(todo) : await api.clearTodo(todo.id);
    store.set({ todos });
    return true;
  } catch (err) {
    store.set({ todos: before });
    store.setError(`Could not update to do: ${err.message || err}`);
    return false;
  }
}

/** Takes an item out of the Inbox. It answers and decides nothing: an ask stays open in its prime. */
export function markInboxRead(item) {
  const { id } = item;
  const signature = inboxSignature(item);
  const todo = (store.state.todos || []).find(entry => entry.id === id);
  const wasUnread = !!store.state.unread[id];
  store.markRead(id);
  if (signature) store.setDismissed(id, signature);
  if (todo) void setTodo(todo, false);
  if (store.state.inboxItem === id) store.set({ inboxItem: null });
  toast(`Marked “${item.title}” read.`, "info", { label: "Undo", run: () => {
    if (wasUnread) store.markUnread(id, { missed: true });
    if (signature) store.setDismissed(id, null);
    if (todo) void setTodo(todo, true);
  } });
}

export async function openInboxItem(item) {
  if (item.closed) {
    if (item.device) { void selectArchivedSession(item.device, { sessionId: item.id, title: item.title, project: item.project }); return; }
    if (await restoreConversation(item.id)) selectSessionById(item.id);
  } else if (item.kind === "remote") selectRemoteSession(item.id);
  else if (item.kind === "session") selectSession(item.pid, item.id, { showOperation: true });
  else if (item.kind === "chat") selectChat(item.id);
  else store.set({ primePanelAgent: item.prime, drawerOpen: false });
}

const hasTranscript = item => !item.closed && ["remote", "session", "chat"].includes(item.kind);
/** A dialog needs its own answer card, and a workflow gate only takes approve or reject. */
const takesReply = item => (hasTranscript(item) && !item.waiting) || (item.kind === "ask" && item.ask.kind !== "workflow_gate");

class PiInbox extends HTMLElement {
  connectedCallback() {
    this.drafts = new Map();
    this.reply = null; // { key, text, error } the last reply of the item shown
    this.innerHTML = `<div class="scrollable"><div class="reading inbox-detail"></div></div>
      <form class="inbox-reply" hidden><textarea rows="1" placeholder="Reply…" aria-label="Reply"></textarea><button class="btn btn-primary btn-sm">Send</button></form>`;
    this.form = this.querySelector("form");
    this.field = this.querySelector("textarea");
    this.unsub = store.subscribe(what => { if (what === "state") this.render(); });
    this.form.addEventListener("submit", e => { e.preventDefault(); void this.send(); });
    this.field.addEventListener("input", () => this.drafts.set(this.shown, this.field.value));
    this.field.addEventListener("keydown", e => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !mobile()) { e.preventDefault(); void this.send(); }
    });
    this.addEventListener("click", e => {
      const choice = e.target.closest("[data-choice]")?.dataset.choice;
      if (choice) void this.decide(choice);
    });
    this.render();
  }
  disconnectedCallback() { this.unsub?.(); }

  item() { return store.inboxItems.find(item => item.id === store.state.inboxItem) || null; }

  async load(item) {
    const key = `${item.id}:${item.updatedAt}`;
    if (this.reply?.key === key) return;
    const keep = this.reply?.id === item.id ? this.reply.text : null;
    this.reply = { key, id: item.id, text: keep };
    let text = "", error = "";
    try {
      const { records = [] } = await api.transcript(item.id);
      text = records.filter(record => record.role === "assistant" && record.text).at(-1)?.text || "";
    } catch (err) {
      error = `Could not load the last reply: ${err.message || err}`;
    }
    if (this.reply.key !== key) return;
    this.reply = { key, id: item.id, text, error };
    this.render();
  }

  render() {
    if (store.state.view !== "inbox") return;
    const item = this.item();
    const body = this.querySelector(".inbox-detail");
    this.form.hidden = !item || !takesReply(item);
    if (this.shown !== item?.id) {
      this.shown = item?.id;
      this.field.value = this.drafts.get(this.shown) || "";
    }
    if (!item) { setHTML(body, `<p class="reading-empty">${store.inboxItems.length ? "Choose something from the Inbox." : "All caught up."}</p>`); return; }
    if (hasTranscript(item)) void this.load(item);
    const reply = hasTranscript(item) && this.reply?.id === item.id ? this.reply : null;
    const asking = item.waitingDialog || item.ask?.prompt || "";
    const parts = [];
    if (asking) parts.push(`<p class="inbox-question">${esc(asking)}</p>`);
    if (item.ask?.recommendation) parts.push(`<p class="reading-muted">Suggested: ${esc(item.ask.recommendation)}</p>`);
    if (item.kind === "ask") parts.push(`<div class="inbox-choices">${(item.ask.options || []).map(option => `<button type="button" class="btn btn-secondary" data-choice="${esc(option.id)}" ${this.busy ? "disabled" : ""}>${esc(option.label || option.id)}</button>`).join("")}</div>`);
    if (item.closed) parts.push(`<p class="reading-muted">${item.device ? `Not open on ${esc(item.device)} right now. Open shows its history.` : "This conversation is closed. Open brings it back."}</p>`);
    if (hasTranscript(item)) {
      if (reply?.error) parts.push(`<p class="reading-muted">${esc(reply.error)}</p>`);
      else if (reply?.text == null) parts.push(`<p class="reading-muted">Loading…</p>`);
      else if (reply.text) parts.push(`<div class="inbox-last markdown-content">${renderMarkdown(reply.text, { sessionId: item.id, base: BASE })}</div>`);
    }
    setHTML(body, parts.join(""));
  }

  async run(work) {
    if (this.busy) return false;
    this.busy = true;
    this.form.querySelector("button").disabled = true;
    this.render();
    try { await work(); return true; }
    catch (err) { store.setError(err.message || String(err)); toast(`Not sent: ${err.message || err}`, "error"); return false; }
    finally { this.busy = false; this.form.querySelector("button").disabled = false; this.render(); }
  }

  async decide(choice) {
    const item = this.item();
    if (!item?.ask || item.kind !== "ask") return;
    if (await this.run(() => api.decideAsk(item.ask.ask_id, choice))) this.settled(item, "Answered");
  }

  async send() {
    const item = this.item();
    const text = this.field.value.trim();
    if (!item || !text || !takesReply(item)) return;
    const sent = await this.run(async () => {
      if (item.kind === "ask") { await api.decideAsk(item.ask.ask_id, "replied", text); return; }
      await api.message(item.id, text, item.streaming ? "steer" : "prompt");
      // The session has the answer now. If recording that fails, the ask only stays listed.
      if (item.ask && item.ask.kind !== "workflow_gate") await api.decideAsk(item.ask.ask_id, "replied", text).catch(() => {});
    });
    if (!sent) return;
    this.drafts.delete(item.id);
    if (this.shown === item.id) this.field.value = "";
    this.settled(item, "Sent to");
  }

  settled(item, verb) {
    if (item.ask) store.set({ primeAsks: store.state.primeAsks.filter(ask => ask.ask_id !== item.ask.ask_id) });
    store.markRead(item.id);
    if (store.state.inboxItem === item.id) store.set({ inboxItem: null });
    toast(`${verb} “${item.title}”.`, "info", hasTranscript(item) ? { label: "Open", run: () => openInboxItem(item) } : undefined);
    if (item.ask) void refreshPrimes({ force: true });
  }
}

customElements.define("pi-inbox", PiInbox);
