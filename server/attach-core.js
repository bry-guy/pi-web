/**
 * Shared APv1 (Attach Protocol v1) core for pi-attach client, pi-serve, and pi-web worker adapter.
 * Zero external dependencies; plain ESM compatible with Node >= 22 and pi-coding-agent 1.11+/1.12+.
 */

export const AP_VERSION = 1;
export const DEFAULT_RING_MAX_EVENTS = 4096;
export const DEFAULT_RING_MAX_BYTES = 8 * 1024 * 1024;

const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);

function deepClone(value) {
  if (value === null || value === undefined || typeof value !== "object") return value;
  return structuredClone(value);
}

function byteLengthOf(value) {
  const str = typeof value === "string" ? value : JSON.stringify(value);
  return Buffer.byteLength(str, "utf8");
}

function stripAssistantMessageEvent(ame) {
  if (!ame || typeof ame !== "object") return ame;
  if (ame.type === "toolcall_start" && ame.partial && Array.isArray(ame.partial.content)) {
    const toolCall = ame.partial.content[ame.contentIndex];
    const { partial: _partial, ...rest } = ame;
    return {
      ...rest,
      id: rest.id ?? toolCall?.id,
      toolName: rest.toolName ?? toolCall?.name,
    };
  }
  if ("partial" in ame) {
    const { partial: _partial, ...rest } = ame;
    return rest;
  }
  return ame;
}

/**
 * Strip heavy partial snapshots from AgentSessionEvent to produce a compact APv1 wire event.
 * Idempotent on events already transformed by pi's toJsonEvent().
 */
export function toWireEvent(event) {
  if (!event || typeof event !== "object") return event;
  if (event.type !== "message_update") return event;
  const out = {
    type: "message_update",
    usage: event.usage ?? event.message?.usage,
    assistantMessageEvent: stripAssistantMessageEvent(event.assistantMessageEvent),
  };
  if (event.parentToolCallId !== undefined) {
    out.parentToolCallId = event.parentToolCallId;
  }
  return out;
}

/** Format an APv1 frame for Server-Sent Events. Includes SSE id when frame carries a seq. */
export function formatSseFrame(epoch, frame) {
  const lines = [];
  if (Number.isInteger(frame?.seq) && epoch) {
    lines.push(`id: ${epoch}-${frame.seq}`);
  }
  lines.push(`data: ${JSON.stringify(frame)}`);
  return `${lines.join("\n")}\n\n`;
}

/** Parse a `since` cursor (`<epoch>-<seq>`) from query string or Last-Event-ID header. */
export function parseSince(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const dash = trimmed.lastIndexOf("-");
  if (dash <= 0) return null;
  const epoch = trimmed.slice(0, dash);
  const seqStr = trimmed.slice(dash + 1);
  if (!/^\d+$/.test(seqStr)) return null;
  const seq = Number(seqStr);
  if (!Number.isSafeInteger(seq) || seq < 0) return null;
  return { epoch, seq };
}

/**
 * Bounded per-session frame ring buffer (default 4096 events / 8 MiB).
 * Assigns monotonic integer `seq` within an `epoch` and replays missed frames on reconnect.
 */
export class FrameRing {
  constructor({
    epoch,
    maxEvents = DEFAULT_RING_MAX_EVENTS,
    maxBytes = DEFAULT_RING_MAX_BYTES,
  } = {}) {
    this.epoch = epoch || `e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.maxEvents = maxEvents;
    this.maxBytes = maxBytes;
    this.seq = 0;
    this._items = [];
    this._bytes = 0;
  }

  get size() {
    return this._items.length;
  }

  get bytes() {
    return this._bytes;
  }

  get oldestSeq() {
    return this._items.length ? this._items[0].seq : this.seq + 1;
  }

  resetEpoch(newEpoch) {
    this.epoch = newEpoch || `e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.seq = 0;
    this._items = [];
    this._bytes = 0;
  }

  push(frameWithoutSeq) {
    const seq = ++this.seq;
    const frame = { ...frameWithoutSeq, seq };
    const size = byteLengthOf(frame);
    this._items.push({ seq, frame, size });
    this._bytes += size;
    while (
      this._items.length > 0 &&
      (this._items.length > this.maxEvents || this._bytes > this.maxBytes)
    ) {
      const dropped = this._items.shift();
      this._bytes -= dropped.size;
    }
    return frame;
  }

  replaySince(epoch, sinceSeq) {
    if (!epoch || epoch !== this.epoch) {
      return { ok: false, reason: "epoch_mismatch", frames: [] };
    }
    if (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0) {
      return { ok: false, reason: "invalid_seq", frames: [] };
    }
    if (sinceSeq === this.seq) {
      return { ok: true, frames: [] };
    }
    if (sinceSeq > this.seq) {
      return { ok: false, reason: "future_seq", frames: [] };
    }
    if (this._items.length === 0) {
      return { ok: false, reason: "evicted", frames: [] };
    }
    const oldest = this._items[0].seq;
    if (sinceSeq < oldest - 1) {
      return { ok: false, reason: "evicted", frames: [] };
    }
    const frames = [];
    for (const item of this._items) {
      if (item.seq > sinceSeq) frames.push(item.frame);
    }
    return { ok: true, frames };
  }
}

/** Tracks pending interactive extension UI requests with first-answer-wins resolution. */
export class UiRequestTable {
  constructor() {
    this._pending = new Map();
  }

  get size() {
    return this._pending.size;
  }

  has(id) {
    return this._pending.has(id);
  }

  get(id) {
    return this._pending.get(id) || null;
  }

  add(req) {
    const id = req?.id || req?.requestId;
    if (!id) return null;
    const normalized = { ...req, id };
    this._pending.set(id, normalized);
    return normalized;
  }

  /** Returns the resolved request on first resolution, or null if already resolved/unknown. */
  resolve(id, by = null) {
    const existing = this._pending.get(id);
    if (!existing) return null;
    this._pending.delete(id);
    return { req: existing, id, by };
  }

  list() {
    return Array.from(this._pending.values()).map(deepClone);
  }

  clear() {
    this._pending.clear();
  }
}

function emptyInflight() {
  return {
    streaming: false,
    assistantMessage: null,
    tools: [],
    bash: null,
    compacting: false,
    retrying: null,
    steering: [],
    followUp: [],
  };
}

function emptyUi() {
  return {
    pending: [],
    statuses: {},
    widgets: {},
    title: null,
    workingMessage: null,
    editorText: null,
  };
}

function ensureContentSlot(msg, index, factory) {
  if (!Array.isArray(msg.content)) msg.content = [];
  while (msg.content.length <= index) msg.content.push(null);
  if (!msg.content[index]) msg.content[index] = factory();
  return msg.content[index];
}

function sanitizeAssistantMessage(msg) {
  if (!msg) return null;
  const cloned = deepClone(msg);
  if (Array.isArray(cloned.content)) {
    cloned.content = cloned.content
      .filter((part) => part !== null && part !== undefined)
      .map((part) => {
        if (part && typeof part === "object" && "_rawArgs" in part) {
          const { _rawArgs: _drop, ...clean } = part;
          return clean;
        }
        return part;
      });
  }
  return cloned;
}

/**
 * Stateful session mirror used both server-side (to materialize late-joiner snapshots)
 * and client-side (to fold hello + live APv1 frames into renderable state).
 */
export class Mirror {
  constructor(initialSnapshot = null) {
    this.state = {};
    this.stats = null;
    this.entries = [];
    this.entryIds = new Set();
    this.leafId = null;
    this.commands = [];
    this.models = [];
    this.files = null;
    this.filesRev = 0;
    this.gone = null;
    this.inflight = emptyInflight();
    this._toolsById = new Map();
    this.uiTable = new UiRequestTable();
    this.statuses = {};
    this.widgets = {};
    this.title = null;
    this.workingMessage = null;
    this.editorText = null;
    this.lastNotification = null;
    if (initialSnapshot) this.loadSnapshot(initialSnapshot);
  }

  loadSnapshot(snap = {}) {
    this.state = deepClone(snap.state || {});
    this.stats = snap.stats ? deepClone(snap.stats) : null;
    this.entries = Array.isArray(snap.entries) ? deepClone(snap.entries) : [];
    this.entryIds = new Set(this.entries.map((e) => e?.id).filter(Boolean));
    this.leafId = snap.leafId ?? (this.entries.length ? this.entries[this.entries.length - 1]?.id ?? null : null);
    this.commands = Array.isArray(snap.commands) ? deepClone(snap.commands) : [];
    this.models = Array.isArray(snap.models) ? deepClone(snap.models) : [];
    this.gone = null;

    const inf = snap.inflight || {};
    this.inflight = {
      streaming: Boolean(inf.streaming ?? this.state.isStreaming),
      assistantMessage: inf.assistantMessage ? deepClone(inf.assistantMessage) : null,
      tools: Array.isArray(inf.tools) ? deepClone(inf.tools) : [],
      bash: inf.bash ? deepClone(inf.bash) : null,
      compacting: Boolean(inf.compacting ?? this.state.isCompacting),
      retrying: inf.retrying ? deepClone(inf.retrying) : null,
      steering: Array.isArray(inf.steering) ? [...inf.steering] : [],
      followUp: Array.isArray(inf.followUp) ? [...inf.followUp] : [],
    };
    this._toolsById = new Map();
    for (const tool of this.inflight.tools) {
      if (tool?.toolCallId) this._toolsById.set(tool.toolCallId, tool);
    }

    const ui = snap.ui || emptyUi();
    this.uiTable.clear();
    for (const req of ui.pending || []) this.uiTable.add(req);
    this.statuses = deepClone(ui.statuses || {});
    this.widgets = deepClone(ui.widgets || {});
    this.title = ui.title ?? null;
    this.workingMessage = ui.workingMessage ?? null;
    this.editorText = ui.editorText ? deepClone(ui.editorText) : null;
  }

  _syncToolsArray() {
    this.inflight.tools = Array.from(this._toolsById.values());
  }

  _appendEntry(entry) {
    if (!entry || typeof entry !== "object") return;
    if (entry.id && this.entryIds.has(entry.id)) {
      const idx = this.entries.findIndex((e) => e?.id === entry.id);
      if (idx >= 0) this.entries[idx] = deepClone(entry);
    } else {
      if (entry.id) this.entryIds.add(entry.id);
      this.entries.push(deepClone(entry));
    }
    if (entry.id) this.leafId = entry.id;

    // Reconcile durable entry against in-flight state.
    if (entry.type === "message") {
      const role = entry.message?.role;
      if (role === "assistant") {
        this.inflight.assistantMessage = null;
      } else if (role === "toolResult" && entry.message?.toolCallId) {
        this._toolsById.delete(entry.message.toolCallId);
        this._syncToolsArray();
      } else if (role === "bashExecution") {
        this.inflight.bash = null;
      }
    }
  }

  /** Fold one wire JsonAgentSessionEvent into durable + in-flight state. */
  applyEvent(rawEvent) {
    const ev = toWireEvent(rawEvent);
    if (!ev || typeof ev !== "object") return;

    // Ignore nested subagent events for top-level assistant/tool folding.
    const isTopLevel = !ev.parentToolCallId;

    switch (ev.type) {
      case "agent_start":
      case "turn_start":
        if (isTopLevel) {
          this.inflight.streaming = true;
          this.state.isStreaming = true;
        }
        break;

      case "agent_end":
      case "agent_settled":
        if (isTopLevel) {
          this.inflight.streaming = false;
          this.state.isStreaming = false;
          this.inflight.assistantMessage = null;
          this.inflight.retrying = null;
          this._toolsById.clear();
          this._syncToolsArray();
        }
        break;

      case "message_start":
        if (isTopLevel && ev.message?.role === "assistant") {
          this.inflight.assistantMessage = deepClone(ev.message);
          if (!Array.isArray(this.inflight.assistantMessage.content)) {
            this.inflight.assistantMessage.content = [];
          }
        }
        break;

      case "message_update": {
        if (!isTopLevel) break;
        if (!this.inflight.assistantMessage) {
          this.inflight.assistantMessage = {
            role: "assistant",
            content: [],
            timestamp: Date.now(),
          };
        }
        const msg = this.inflight.assistantMessage;
        if (ev.usage) msg.usage = deepClone(ev.usage);
        const ame = ev.assistantMessageEvent;
        if (!ame || typeof ame !== "object") break;

        switch (ame.type) {
          case "text_start":
            ensureContentSlot(msg, ame.contentIndex ?? 0, () => ({ type: "text", text: "" }));
            break;
          case "text_delta": {
            const slot = ensureContentSlot(msg, ame.contentIndex ?? 0, () => ({ type: "text", text: "" }));
            slot.text = (slot.text || "") + (ame.delta || "");
            break;
          }
          case "text_end": {
            const slot = ensureContentSlot(msg, ame.contentIndex ?? 0, () => ({ type: "text", text: "" }));
            if (typeof ame.content === "string") slot.text = ame.content;
            break;
          }
          case "thinking_start":
            ensureContentSlot(msg, ame.contentIndex ?? 0, () => ({ type: "thinking", thinking: "" }));
            break;
          case "thinking_delta": {
            const slot = ensureContentSlot(msg, ame.contentIndex ?? 0, () => ({ type: "thinking", thinking: "" }));
            slot.thinking = (slot.thinking || "") + (ame.delta || "");
            break;
          }
          case "thinking_end": {
            const slot = ensureContentSlot(msg, ame.contentIndex ?? 0, () => ({ type: "thinking", thinking: "" }));
            if (typeof ame.content === "string") slot.thinking = ame.content;
            break;
          }
          case "toolcall_start": {
            const idx = ame.contentIndex ?? 0;
            ensureContentSlot(msg, idx, () => ({
              type: "toolCall",
              id: ame.id || "",
              name: ame.toolName || "",
              arguments: {},
              _rawArgs: "",
            }));
            msg.content[idx] = {
              type: "toolCall",
              id: ame.id || msg.content[idx].id || "",
              name: ame.toolName || msg.content[idx].name || "",
              arguments: {},
              _rawArgs: "",
            };
            break;
          }
          case "toolcall_delta": {
            const slot = ensureContentSlot(msg, ame.contentIndex ?? 0, () => ({
              type: "toolCall",
              id: "",
              name: "",
              arguments: {},
              _rawArgs: "",
            }));
            slot._rawArgs = (slot._rawArgs || "") + (ame.delta || "");
            try {
              const parsed = JSON.parse(slot._rawArgs);
              if (parsed && typeof parsed === "object") slot.arguments = parsed;
            } catch {
              // Partial JSON during streaming; keep previous parsed arguments.
            }
            break;
          }
          case "toolcall_end": {
            if (ame.toolCall) {
              ensureContentSlot(msg, ame.contentIndex ?? 0, () => deepClone(ame.toolCall));
              msg.content[ame.contentIndex ?? 0] = deepClone(ame.toolCall);
            }
            break;
          }
          case "done":
            if (ame.message) this.inflight.assistantMessage = deepClone(ame.message);
            break;
          case "error":
            if (ame.error) this.inflight.assistantMessage = deepClone(ame.error);
            break;
          default:
            break;
        }
        break;
      }

      case "message_end":
        if (isTopLevel && ev.message?.role === "assistant") {
          this.inflight.assistantMessage = deepClone(ev.message);
        }
        break;

      case "tool_execution_start":
        if (isTopLevel && ev.toolCallId) {
          this._toolsById.set(ev.toolCallId, {
            toolCallId: ev.toolCallId,
            toolName: ev.toolName || "tool",
            args: deepClone(ev.args ?? {}),
            partialResult: null,
            result: null,
            isError: false,
            done: false,
          });
          this._syncToolsArray();
        }
        break;

      case "tool_execution_update":
        if (isTopLevel && ev.toolCallId) {
          const existing = this._toolsById.get(ev.toolCallId) || {
            toolCallId: ev.toolCallId,
            toolName: ev.toolName || "tool",
            args: deepClone(ev.args ?? {}),
            partialResult: null,
            result: null,
            isError: false,
            done: false,
          };
          if (ev.args !== undefined) existing.args = deepClone(ev.args);
          if (ev.partialResult !== undefined) existing.partialResult = deepClone(ev.partialResult);
          this._toolsById.set(ev.toolCallId, existing);
          this._syncToolsArray();
        }
        break;

      case "tool_execution_end":
        if (isTopLevel && ev.toolCallId) {
          const existing = this._toolsById.get(ev.toolCallId) || {
            toolCallId: ev.toolCallId,
            toolName: ev.toolName || "tool",
            args: {},
            partialResult: null,
            result: null,
            isError: false,
            done: false,
          };
          existing.result = deepClone(ev.result ?? null);
          existing.isError = Boolean(ev.isError);
          existing.done = true;
          this._toolsById.set(ev.toolCallId, existing);
          this._syncToolsArray();
        }
        break;

      case "entry_appended":
        if (ev.entry) this._appendEntry(ev.entry);
        break;

      case "queue_update":
        this.inflight.steering = Array.isArray(ev.steering) ? [...ev.steering] : [];
        this.inflight.followUp = Array.isArray(ev.followUp) ? [...ev.followUp] : [];
        break;

      case "compaction_start":
      case "auto_compaction_start":
        this.inflight.compacting = true;
        this.state.isCompacting = true;
        break;

      case "compaction_end":
      case "auto_compaction_end":
        this.inflight.compacting = false;
        this.state.isCompacting = false;
        break;

      case "auto_retry_start":
        this.inflight.retrying = {
          attempt: ev.attempt,
          maxAttempts: ev.maxAttempts,
          delayMs: ev.delayMs,
          errorMessage: ev.errorMessage || "",
        };
        break;

      case "auto_retry_end":
        this.inflight.retrying = null;
        break;

      case "session_info_changed":
        if (ev.name !== undefined) this.state.sessionName = ev.name;
        break;

      case "thinking_level_changed":
        if (ev.level !== undefined) this.state.thinkingLevel = ev.level;
        break;

      case "bash_execution_start":
        this.inflight.bash = {
          command: ev.command || "",
          output: "",
          excludeFromContext: Boolean(ev.excludeFromContext),
          done: false,
          exitCode: undefined,
          cancelled: false,
        };
        break;

      case "bash_execution_update":
        if (!this.inflight.bash) {
          this.inflight.bash = {
            command: ev.command || "",
            output: "",
            excludeFromContext: Boolean(ev.excludeFromContext),
            done: false,
            exitCode: undefined,
            cancelled: false,
          };
        }
        if (typeof ev.chunk === "string") {
          this.inflight.bash.output += ev.chunk;
        } else if (typeof ev.output === "string") {
          this.inflight.bash.output = ev.output;
        }
        break;

      case "bash_execution_end":
        if (this.inflight.bash) {
          this.inflight.bash.done = true;
          this.inflight.bash.exitCode = ev.exitCode;
          this.inflight.bash.cancelled = Boolean(ev.cancelled);
        }
        break;

      default:
        break;
    }
  }

  /** Fold an APv1 UI request (`ui`) or resolution (`ui_done`). */
  applyUiRequest(req) {
    if (!req || typeof req !== "object") return;
    const method = req.method;
    if (DIALOG_METHODS.has(method)) {
      this.uiTable.add(req);
      return;
    }
    switch (method) {
      case "notify":
        this.lastNotification = { message: String(req.message || ""), level: req.level || req.notifyType || "info" };
        break;
      case "setStatus": {
        const key = req.statusKey ?? req.key;
        const text = req.statusText ?? req.text;
        if (!key) break;
        if (text === undefined || text === null || text === "") delete this.statuses[key];
        else this.statuses[key] = String(text);
        break;
      }
      case "setWidget": {
        const key = req.widgetKey ?? req.key;
        const lines = req.widgetLines ?? req.content;
        const placement = req.widgetPlacement ?? req.placement ?? "aboveEditor";
        if (!key) break;
        if (!lines) delete this.widgets[key];
        else this.widgets[key] = { content: deepClone(lines), placement };
        break;
      }
      case "setTitle":
        this.title = req.title ? String(req.title) : null;
        break;
      case "setWorkingMessage":
        this.workingMessage = req.message ? String(req.message) : null;
        break;
      case "set_editor_text":
      case "setEditorText":
        this.editorText = { action: req.action || "set", text: String(req.text || "") };
        break;
      default:
        break;
    }
  }

  applyUiDone(id, by = null) {
    return this.uiTable.resolve(id, by);
  }

  /** Unified frame handler for clients receiving APv1 frames over SSE or stdio. */
  applyFrame(frame) {
    if (!frame || typeof frame !== "object") return;
    switch (frame.t) {
      case "hello":
        this.loadSnapshot(frame.snapshot || {});
        break;
      case "ev":
        this.applyEvent(frame.ev);
        break;
      case "ui":
        this.applyUiRequest(frame.req);
        break;
      case "ui_done":
        this.applyUiDone(frame.id, frame.by);
        break;
      case "files":
        this.filesRev = frame.rev ?? this.filesRev + 1;
        if (Array.isArray(frame.list)) this.files = [...frame.list];
        break;
      case "gone":
        this.gone = { reason: frame.reason || "closed" };
        this.inflight.streaming = false;
        this.state.isStreaming = false;
        break;
      default:
        break;
    }
  }

  snapshot() {
    return {
      state: deepClone(this.state),
      stats: this.stats ? deepClone(this.stats) : null,
      entries: deepClone(this.entries),
      leafId: this.leafId,
      commands: deepClone(this.commands),
      models: deepClone(this.models),
      inflight: {
        streaming: this.inflight.streaming,
        assistantMessage: sanitizeAssistantMessage(this.inflight.assistantMessage),
        tools: deepClone(this.inflight.tools),
        bash: this.inflight.bash ? deepClone(this.inflight.bash) : null,
        compacting: this.inflight.compacting,
        retrying: this.inflight.retrying ? deepClone(this.inflight.retrying) : null,
        steering: [...this.inflight.steering],
        followUp: [...this.inflight.followUp],
      },
      ui: {
        pending: this.uiTable.list(),
        statuses: deepClone(this.statuses),
        widgets: deepClone(this.widgets),
        title: this.title,
        workingMessage: this.workingMessage,
        editorText: this.editorText ? deepClone(this.editorText) : null,
      },
    };
  }
}
