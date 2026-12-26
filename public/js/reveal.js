// Paces replies onto the screen. Text arrives in uneven chunks, or all at once after the app was away; the chat shows
// it word by word from where the reader left off, and holds back what came after it until its turn.

const LAG_S = 0.35;      // how far the screen trails a steady stream
const MIN_SPEED = 60;    // characters per second
const MAX_SPEED = 900;
const CATCH_UP_SPEED = 420; // slow enough to follow; what falls below the screen is not typed at all
const REPLY_PAUSE_MS = 350; // between a message arriving and its reply starting
const ARRIVE_MS = 500;
const FADE_MS = 280;
const HELD_ROLES = new Set(["user", "error", "report", "bang"]);

const keyOf = (record, index) => record.id ?? record.pendingId ?? `#${index}`;
const textOf = record => record.text || "";
const lengthOf = record => record.role === "assistant" ? textOf(record).length : 0;

/** The text up to `n`, ending at a word so a half-typed word never wraps to the next line. */
export function cutText(text, n) {
  const end = Math.floor(n);
  if (end >= text.length) return text;
  const head = text.slice(0, end);
  const word = head.search(/\s\S*$/);
  if (word >= 0 && end - word <= 24) return head.slice(0, word);
  return /[\uD800-\uDBFF]$/.test(head) ? head.slice(0, -1) : head;
}

/** Hides markdown that is only half there: a bullet with no text yet, or bold and code still to be closed. */
export function tidyMarkdown(text) {
  if ((text.match(/^\s*(?:```|~~~)/gm) || []).length % 2) return text; // inside a code block
  const tidy = text.replace(/(^|\n)[ \t]*(?:[-*+]|\d+[.)]|#{1,6}|>)[ \t]*$/, "$1");
  const line = tidy.slice(tidy.lastIndexOf("\n") + 1);
  if ((line.match(/`/g) || []).length % 2) return line.endsWith("`") ? tidy.slice(0, -1) : `${tidy}\``;
  if ((line.match(/\*\*/g) || []).length % 2) return line.endsWith("**") ? tidy.slice(0, -2) : `${tidy}**`;
  return tidy;
}

export class Reveal {
  known = new Map(); // record key → { record, n: characters shown, held: waits for the text before it }
  tip = null;        // the entry being typed
  speed = 0;
  pauseUntil = 0;
  instant = false;   // reduced motion

  /** Takes the latest records. `whole`: all of them are old news, as when a conversation is opened. */
  sync(records, whole = false) {
    const before = this.known;
    const keys = new Set(records.map(keyOf));
    // A saved copy may name a streamed message differently.
    const renamed = [...before].filter(([key]) => !keys.has(key)).map(([, entry]) => entry);
    const matches = records.map((record, index) => {
      const same = before.get(keyOf(record, index));
      if (same) return same;
      const at = renamed.findIndex(({ record: old }) => old.role === record.role && textOf(old)
        && (record.role === "assistant" ? textOf(record).startsWith(textOf(old).slice(0, 40)) : textOf(record) === textOf(old)));
      return at < 0 ? null : renamed.splice(at, 1)[0];
    });
    const lastKnown = matches.findLastIndex((match, index) => match && records[index].role !== "activity");
    if (before.size && lastKnown < 0) whole = true; // nothing in common: a rewritten conversation, not new messages
    this.known = new Map(records.map((record, index) => {
      const match = matches[index];
      const seen = whole || (!match && index < lastKnown);
      return [keyOf(record, index), {
        record,
        n: seen ? lengthOf(record) : Math.min(match?.n ?? 0, lengthOf(record)),
        held: !seen && (match ? match.held : HELD_ROLES.has(record.role) && !record.pending && !record.deliveryError),
        arrivedAt: match?.arrivedAt,
      }];
    }));
  }

  /** What to draw now: finished records, the one being typed, and those still waiting behind it. */
  view(records, now) {
    const shown = [], held = [];
    this.tip = null;
    records.forEach((record, index) => {
      const entry = this.known.get(keyOf(record, index));
      if (!entry || record.role === "activity") { shown.push(record); return; }
      if (this.instant) { entry.held = false; entry.n = lengthOf(record); }
      const partial = entry.n < lengthOf(record);
      if (this.tip && (entry.held || (partial && !entry.n))) { held.push(record); return; }
      if (entry.held) {
        entry.held = false;
        entry.arrivedAt = now;
        if (record.role === "user") this.pauseUntil = now + REPLY_PAUSE_MS;
      }
      if (partial) {
        this.tip ||= entry;
        shown.push({ ...record, text: tidyMarkdown(cutText(record.text, entry.n)), streaming: true });
      } else shown.push(now - entry.arrivedAt < ARRIVE_MS ? { ...record, arrived: true } : record);
    });
    return { shown, held };
  }

  /** More text came for a reply that is on screen. False when it is not: draw the chat again. */
  wake() {
    if (this.tip) return true;
    const entry = [...this.known.values()].findLast(({ record }) => record.role === "assistant" && record.streaming);
    if (!entry || entry.held || entry.n >= lengthOf(entry.record)) return false;
    this.tip = entry;
    return true;
  }

  step(seconds, now, catchingUp = false) {
    if (!this.tip || now < this.pauseUntil) return;
    const total = lengthOf(this.tip.record);
    const left = total - this.tip.n;
    const most = catchingUp ? CATCH_UP_SPEED : Math.max(MAX_SPEED, left / 2);
    const target = Math.min(most, Math.max(MIN_SPEED, left / LAG_S));
    this.speed += (target - this.speed) * Math.min(1, seconds / 0.15);
    this.tip.n = this.instant ? total : Math.min(total, this.tip.n + this.speed * seconds);
  }

  /** Shows everything, for text that lands off screen. */
  finish() {
    for (const entry of this.known.values()) { entry.n = lengthOf(entry.record); entry.held = false; }
  }

  get done() { return !this.tip || this.tip.n >= lengthOf(this.tip.record); }
}

/** Replaces only the top-level blocks that changed, so a long reply is not laid out again for every word. */
export function patchBlocks(body, html) {
  const template = document.createElement("template");
  template.innerHTML = html;
  const next = [...template.content.childNodes];
  const current = [...body.childNodes];
  next.forEach((node, index) => {
    const old = current[index];
    if (old?.isEqualNode(node)) return;
    if (old) old.replaceWith(node);
    else body.append(node);
  });
  for (const extra of current.slice(next.length)) extra.remove();
}

/** Fades in the newest words. `fresh` lists where each recent addition starts; the caller keeps it between paints. */
export function fadeNewText(body, fresh, now) {
  while (fresh.length && now - fresh[0].at >= FADE_MS) fresh.shift();
  if (!fresh.length) return;
  const walker = document.createTreeWalker(body, 4 /* text */);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  let offset = 0;
  for (const node of nodes) {
    const text = node.data;
    const start = offset;
    offset += text.length;
    if (offset <= fresh[0].from || !text.trim()) continue;
    const parts = document.createDocumentFragment();
    let at = 0;
    fresh.forEach(({ from, at: addedAt }, index) => {
      const begin = Math.max(at, from - start);
      const end = Math.min(text.length, (fresh[index + 1]?.from ?? Infinity) - start);
      if (end <= begin) return;
      if (begin > at) parts.append(text.slice(at, begin));
      const span = document.createElement("span");
      span.className = "fresh-text";
      span.style.animationDelay = `${Math.round(addedAt - now)}ms`; // the span is rebuilt every paint; its fade goes on
      span.textContent = text.slice(begin, end);
      parts.append(span);
      at = end;
    });
    if (at < text.length) parts.append(text.slice(at));
    node.replaceWith(parts);
  }
}
