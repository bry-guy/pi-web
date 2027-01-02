import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  AP_VERSION,
  FrameRing,
  Mirror,
  formatSseFrame,
  parseSince,
  toWireEvent,
} from "./attach-core.js";

const execFileAsync = promisify(execFile);
const MAX_REMOTE_FILES = 2000;

function normalizeModel(model) {
  if (!model) return null;
  if (typeof model === "string") {
    const slash = model.indexOf("/");
    return slash > 0
      ? { provider: model.slice(0, slash), id: model.slice(slash + 1) }
      : { provider: null, id: model };
  }
  return {
    provider: model.provider || null,
    id: model.id || model.modelId || null,
    name: model.name || null,
    contextWindow: Number(model.contextWindow) || null,
    reasoning: Boolean(model.reasoning),
  };
}

function modelRefFromCmd(cmd) {
  if (typeof cmd?.model === "string" && cmd.model.trim()) return cmd.model.trim();
  if (cmd?.provider && cmd?.modelId) return `${cmd.provider}/${cmd.modelId}`;
  if (cmd?.model && typeof cmd.model === "object" && cmd.model.provider && cmd.model.id) {
    return `${cmd.model.provider}/${cmd.model.id}`;
  }
  return "";
}

async function listRemoteFiles(cwd) {
  if (!cwd) return [];
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard"],
      { cwd, timeout: 4000, maxBuffer: 2 * 1024 * 1024 },
    );
    return stdout
      .split("\n")
      .map(line => line.trim())
      .filter(Boolean)
      .slice(0, MAX_REMOTE_FILES);
  } catch {
    return [];
  }
}

/**
 * Worker-side APv1 adapter bridging RealSupervisor SDK sessions and ExtensionUiHost
 * onto per-session SSE streams with ring-buffered resume and RPC dispatch.
 */
export class AttachHub {
  constructor({ sup, hub, extensionUi = null, maxEvents, maxBytes } = {}) {
    this.sup = sup;
    this.hub = hub;
    this.extensionUi = extensionUi;
    this.maxEvents = maxEvents;
    this.maxBytes = maxBytes;
    this.channels = new Map();
    this._unsubs = [];

    if (typeof sup?.onRawSessionEvent === "function") {
      this._unsubs.push(sup.onRawSessionEvent((id, evt, st) => this._onRawEvent(id, evt, st)));
    }
    if (typeof sup?.onSessionLifecycle === "function") {
      this._unsubs.push(sup.onSessionLifecycle((kind, id, info) => {
        void this._onLifecycle(kind, id, info);
      }));
    }
    if (typeof hub?.listen === "function") {
      this._unsubs.push(hub.listen(evt => this._onHubEvent(evt)));
    }
  }

  _ensureChannel(sessionId) {
    let ch = this.channels.get(sessionId);
    if (!ch) {
      ch = {
        mirror: new Mirror(),
        ring: new FrameRing({
          ...(this.maxEvents ? { maxEvents: this.maxEvents } : {}),
          ...(this.maxBytes ? { maxBytes: this.maxBytes } : {}),
        }),
        clients: new Set(),
      };
      this.channels.set(sessionId, ch);
    }
    return ch;
  }

  _writeToClients(ch, chunk) {
    for (const client of [...ch.clients]) {
      try {
        client.write(chunk);
      } catch {
        ch.clients.delete(client);
      }
    }
  }

  _broadcast(ch, frameWithoutSeq) {
    const frame = ch.ring.push(frameWithoutSeq);
    this._writeToClients(ch, formatSseFrame(ch.ring.epoch, frame));
    return frame;
  }

  _broadcastGone(sessionId, reason) {
    const ch = this.channels.get(sessionId);
    if (!ch) return;
    const chunk = formatSseFrame(ch.ring.epoch, { t: "gone", reason });
    for (const client of [...ch.clients]) {
      try {
        client.write(chunk);
      } catch {
        // Ignore broken pipes during teardown.
      }
      try {
        client.end?.();
      } catch {
        // Ignore close errors.
      }
    }
    ch.clients.clear();
    this.channels.delete(sessionId);
  }

  _authoritativeUi(sessionId, mirrorUi) {
    const pending = [];
    if (this.extensionUi?.pending) {
      for (const item of this.extensionUi.pending.values()) {
        if (item.sessionId !== sessionId) continue;
        pending.push({
          ...item.event,
          id: item.requestId,
        });
      }
    } else if (Array.isArray(mirrorUi?.pending)) {
      pending.push(...mirrorUi.pending);
    }
    const statuses = this.extensionUi?.statuses
      ? { ...(this.extensionUi.statuses.get(sessionId) || {}) }
      : { ...(mirrorUi?.statuses || {}) };
    return {
      pending,
      statuses,
      widgets: mirrorUi?.widgets || {},
      title: mirrorUi?.title ?? null,
      workingMessage: mirrorUi?.workingMessage ?? null,
      editorText: mirrorUi?.editorText ?? null,
    };
  }

  async _buildSnapshot(sessionId, st) {
    const ch = this._ensureChannel(sessionId);
    const session = st?.session || null;
    const entries = session?.sessionManager?.getBranch?.() || [];
    const leafId = session?.sessionManager?.getLeafId?.()
      ?? (entries.length ? entries[entries.length - 1]?.id ?? null : null);
    const meta = await this.sup?.meta?.(sessionId).catch(() => null);
    const context = await this.sup?.context?.(sessionId).catch(() => null);
    const commands = await this.sup?.commands?.(sessionId).catch(() => []);
    const models = await this.sup?.listModels?.().catch(() => []);
    const rawStats = session?.getSessionStats?.() || null;

    const model = normalizeModel(session?.model || meta?.model || null);
    const state = {
      sessionId,
      sessionName: session?.sessionName || meta?.name || null,
      cwd: st?.cwd || meta?.cwd || process.cwd(),
      model,
      thinkingLevel: session?.thinkingLevel || meta?.thinkingLevel || "off",
      isStreaming: Boolean(session?.isStreaming ?? this.sup?.isStreaming?.(sessionId)),
      isCompacting: Boolean(session?.isCompacting ?? this.sup?.isCompacting?.(sessionId)),
      steeringMode: session?.steeringMode || "one-at-a-time",
      followUpMode: session?.followUpMode || "one-at-a-time",
    };

    const stats = rawStats
      ? { ...rawStats, context }
      : context
        ? { context }
        : null;

    const currentMirror = ch.mirror.snapshot();
    const snapshot = {
      state,
      stats,
      entries,
      leafId,
      commands: Array.isArray(commands) ? commands : [],
      models: Array.isArray(models) ? models : [],
      inflight: {
        ...currentMirror.inflight,
        streaming: state.isStreaming || currentMirror.inflight.streaming,
        compacting: state.isCompacting || currentMirror.inflight.compacting,
      },
      ui: this._authoritativeUi(sessionId, currentMirror.ui),
    };
    ch.mirror.loadSnapshot(snapshot);
    return ch.mirror.snapshot();
  }

  _syncMissingEntries(ch, st) {
    const branch = st?.session?.sessionManager?.getBranch?.();
    if (!Array.isArray(branch)) return;
    for (const entry of branch) {
      if (!entry?.id || ch.mirror.entryIds.has(entry.id)) continue;
      const synthetic = { type: "entry_appended", entry };
      ch.mirror.applyEvent(synthetic);
      this._broadcast(ch, { t: "ev", ev: synthetic });
    }
  }

  _onRawEvent(sessionId, evt, st) {
    if (!sessionId || !evt) return;
    const ch = this._ensureChannel(sessionId);
    const wire = toWireEvent(evt);
    ch.mirror.applyEvent(wire);
    this._broadcast(ch, { t: "ev", ev: wire });
    // Guarantee durable entry visibility even if an SDK build omits entry_appended on turn completion.
    if (wire.type === "turn_end" || wire.type === "agent_end") {
      this._syncMissingEntries(ch, st);
    }
  }

  async _onLifecycle(kind, sessionId, info) {
    if (!sessionId) return;
    if (kind === "disposed") {
      const reason = info?.reason === "quit" ? "sleeping" : (info?.reason || "closed");
      this._broadcastGone(sessionId, reason);
      return;
    }
    if (kind === "reloaded") {
      const ch = this.channels.get(sessionId);
      if (!ch || ch.clients.size === 0) return;
      const st = this.sup?.live?.get?.(sessionId) || null;
      ch.ring.resetEpoch();
      const snapshot = await this._buildSnapshot(sessionId, st);
      const hello = {
        t: "hello",
        v: AP_VERSION,
        server: "pi-web",
        epoch: ch.ring.epoch,
        seq: ch.ring.seq,
        snapshot,
      };
      this._writeToClients(ch, formatSseFrame(ch.ring.epoch, hello));
    }
  }

  _onHubEvent(evt) {
    const sessionId = evt?.sessionId;
    if (!sessionId) return;
    const ch = this.channels.get(sessionId);
    if (!ch && !evt.type?.startsWith("extension_ui_")) return;
    const target = ch || this._ensureChannel(sessionId);

    switch (evt.type) {
      case "extension_ui_request": {
        const req = {
          id: evt.requestId,
          requestId: evt.requestId,
          method: evt.method,
          title: evt.title,
          message: evt.message,
          options: evt.options,
          placeholder: evt.placeholder,
          prefill: evt.prefill,
          timeout: evt.timeout,
        };
        target.mirror.applyUiRequest(req);
        this._broadcast(target, { t: "ui", req });
        break;
      }
      case "extension_ui_resolved": {
        target.mirror.applyUiDone(evt.requestId, evt.by || null);
        this._broadcast(target, { t: "ui_done", id: evt.requestId, by: evt.by || null });
        break;
      }
      case "extension_ui_notify": {
        const req = { method: "notify", message: evt.message, level: evt.level || "info" };
        target.mirror.applyUiRequest(req);
        this._broadcast(target, { t: "ui", req });
        break;
      }
      case "extension_ui_status": {
        const req = { method: "setStatus", key: evt.key, text: evt.text ?? null };
        target.mirror.applyUiRequest(req);
        this._broadcast(target, { t: "ui", req });
        break;
      }
      case "extension_ui_working": {
        const req = { method: "setWorkingMessage", message: evt.message ?? null };
        target.mirror.applyUiRequest(req);
        this._broadcast(target, { t: "ui", req });
        break;
      }
      case "extension_ui_widget": {
        const req = {
          method: "setWidget",
          key: evt.key,
          content: evt.content ?? null,
          placement: evt.placement || "aboveEditor",
        };
        target.mirror.applyUiRequest(req);
        this._broadcast(target, { t: "ui", req });
        break;
      }
      case "extension_ui_title": {
        const req = { method: "setTitle", title: evt.title || "" };
        target.mirror.applyUiRequest(req);
        this._broadcast(target, { t: "ui", req });
        break;
      }
      case "extension_ui_editor": {
        const req = { method: "set_editor_text", action: evt.action || "set", text: evt.text || "" };
        target.mirror.applyUiRequest(req);
        this._broadcast(target, { t: "ui", req });
        break;
      }
      case "session_meta": {
        if (evt.name !== undefined) {
          const synthetic = { type: "session_info_changed", name: evt.name };
          target.mirror.applyEvent(synthetic);
          this._broadcast(target, { t: "ev", ev: synthetic });
        }
        if (evt.thinkingLevel !== undefined) {
          const synthetic = { type: "thinking_level_changed", level: evt.thinkingLevel };
          target.mirror.applyEvent(synthetic);
          this._broadcast(target, { t: "ev", ev: synthetic });
        }
        if (evt.model !== undefined) {
          target.mirror.state.model = normalizeModel(evt.model);
          this._broadcast(target, { t: "ev", ev: { type: "model_changed", model: target.mirror.state.model } });
        }
        break;
      }
      default:
        break;
    }
  }

  async _ensureLoaded(sessionId) {
    if (typeof this.sup?.attachSession === "function") {
      return await this.sup.attachSession(sessionId);
    }
    if (this.sup?.live?.has?.(sessionId)) {
      return this.sup.live.get(sessionId);
    }
    const meta = await this.sup?.meta?.(sessionId);
    if (!meta) throw new Error(`unknown session ${sessionId}`);
    return { session: null, cwd: meta.cwd || process.cwd() };
  }

  /**
   * Open an APv1 SSE subscription for one session.
   * Replays from the ring when `since` matches the current epoch and retained range; otherwise sends a fresh `hello`.
   */
  async openStream(sessionId, { since = "", write, end = null } = {}) {
    const st = await this._ensureLoaded(sessionId);
    const ch = this._ensureChannel(sessionId);
    const cursor = parseSince(since);
    const replay = cursor ? ch.ring.replaySince(cursor.epoch, cursor.seq) : null;

    if (replay?.ok) {
      if (replay.frames.length === 0) {
        write(": resumed\n\n");
      } else {
        for (const frame of replay.frames) {
          write(formatSseFrame(ch.ring.epoch, frame));
        }
      }
    } else {
      const snapshot = await this._buildSnapshot(sessionId, st);
      write(formatSseFrame(ch.ring.epoch, {
        t: "hello",
        v: AP_VERSION,
        server: "pi-web",
        epoch: ch.ring.epoch,
        seq: ch.ring.seq,
        snapshot,
      }));
    }

    const client = { write, end };
    ch.clients.add(client);
    return {
      epoch: ch.ring.epoch,
      close: () => {
        ch.clients.delete(client);
      },
    };
  }

  async handleRpc(sessionId, cmd) {
    const id = cmd?.id ?? null;
    const command = typeof cmd?.type === "string" ? cmd.type : "";
    const ok = (data) => ({ t: "res", id, command, success: true, ...(data !== undefined ? { data } : {}) });
    const fail = (error, code) => ({
      t: "res",
      id,
      command,
      success: false,
      error: String(error || "command_failed"),
      ...(code ? { code } : {}),
    });

    if (!command) return fail("missing command type", "invalid_command");

    try {
      switch (command) {
        case "prompt": {
          const message = typeof cmd.message === "string" ? cmd.message : "";
          const images = Array.isArray(cmd.images) ? cmd.images : [];
          if (!message.trim() && images.length === 0) return fail("empty_message", "empty_message");
          await this.sup.message(sessionId, message, "prompt", images, cmd.clientMessageId || null);
          return ok();
        }
        case "steer": {
          const message = typeof cmd.message === "string" ? cmd.message : "";
          const images = Array.isArray(cmd.images) ? cmd.images : [];
          if (!message.trim() && images.length === 0) return fail("empty_message", "empty_message");
          await this.sup.message(sessionId, message, "steer", images, cmd.clientMessageId || null);
          return ok();
        }
        case "follow_up": {
          const message = typeof cmd.message === "string" ? cmd.message : "";
          const images = Array.isArray(cmd.images) ? cmd.images : [];
          if (!message.trim() && images.length === 0) return fail("empty_message", "empty_message");
          await this.sup.message(sessionId, message, "followUp", images, cmd.clientMessageId || null);
          return ok();
        }
        case "abort": {
          await this.sup.stop(sessionId);
          return ok();
        }
        case "set_model": {
          const ref = modelRefFromCmd(cmd);
          if (!ref) return fail("model is required", "invalid_model");
          await this.sup.setModel(sessionId, ref);
          return ok({ model: ref });
        }
        case "set_thinking_level": {
          const result = await this.sup.setThinking(sessionId, cmd.level);
          return ok(result);
        }
        case "set_session_name": {
          const name = await this.sup.setName(sessionId, cmd.name || "");
          return ok({ name });
        }
        case "compact": {
          const extra = typeof cmd.customInstructions === "string" && cmd.customInstructions.trim()
            ? ` ${cmd.customInstructions.trim()}`
            : "";
          const res = await this.sup.command(sessionId, `/compact${extra}`);
          return ok(res);
        }
        case "command": {
          const text = typeof cmd.text === "string" ? cmd.text.trim() : "";
          if (!text.startsWith("/")) return fail("command text must start with /", "invalid_slash_command");
          const res = await this.sup.command(sessionId, text, cmd.mode || "prompt");
          return ok(res);
        }
        case "fork": {
          const st = await this._ensureLoaded(sessionId);
          const forked = await this.sup.fork(sessionId, cmd.entryId || null, {
            cwd: st?.cwd || process.cwd(),
            name: cmd.name || undefined,
          });
          return ok(forked);
        }
        case "bash": {
          const bashCmd = typeof cmd.command === "string" ? cmd.command.trim() : "";
          if (!bashCmd) return fail("empty_command", "empty_command");
          const st = await this._ensureLoaded(sessionId);
          const ch = this._ensureChannel(sessionId);
          const startEvt = { type: "bash_execution_start", command: bashCmd, excludeFromContext: Boolean(cmd.excludeFromContext) };
          ch.mirror.applyEvent(startEvt);
          this._broadcast(ch, { t: "ev", ev: startEvt });
          if (typeof st?.session?.executeBash === "function") {
            const result = await st.session.executeBash(bashCmd, (chunk) => {
              const upd = { type: "bash_execution_update", command: bashCmd, chunk };
              ch.mirror.applyEvent(upd);
              this._broadcast(ch, { t: "ev", ev: upd });
            });
            const endEvt = { type: "bash_execution_end", exitCode: result?.exitCode ?? 0, cancelled: Boolean(result?.cancelled) };
            ch.mirror.applyEvent(endEvt);
            this._broadcast(ch, { t: "ev", ev: endEvt });
            return ok(result);
          }
          const { exitCode, output } = await new Promise((resolve) => {
            execFile("/bin/sh", ["-c", bashCmd], { cwd: st?.cwd || process.cwd(), timeout: 60_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
              resolve({ exitCode: err ? (err.code ?? 1) : 0, output: [stdout, stderr].filter(Boolean).join("") });
            });
          });
          if (output) {
            const upd = { type: "bash_execution_update", command: bashCmd, chunk: output };
            ch.mirror.applyEvent(upd);
            this._broadcast(ch, { t: "ev", ev: upd });
          }
          const endEvt = { type: "bash_execution_end", exitCode, cancelled: false };
          ch.mirror.applyEvent(endEvt);
          this._broadcast(ch, { t: "ev", ev: endEvt });
          return ok({ exitCode, output });
        }
        case "get_state": {
          const st = await this._ensureLoaded(sessionId);
          const snap = await this._buildSnapshot(sessionId, st);
          return ok(snap.state);
        }
        case "get_session_stats": {
          const st = await this._ensureLoaded(sessionId);
          const snap = await this._buildSnapshot(sessionId, st);
          return ok(snap.stats);
        }
        case "get_available_models": {
          const models = await this.sup.listModels();
          return ok({ models });
        }
        case "get_commands": {
          const commands = await this.sup.commands(sessionId);
          return ok({ commands });
        }
        case "get_entries": {
          const st = await this._ensureLoaded(sessionId);
          const branch = st?.session?.sessionManager?.getBranch?.() || [];
          let entries = branch;
          if (cmd.since) {
            const idx = branch.findIndex(e => e?.id === cmd.since);
            entries = idx >= 0 ? branch.slice(idx + 1) : branch;
          }
          const leafId = st?.session?.sessionManager?.getLeafId?.()
            ?? (branch.length ? branch[branch.length - 1]?.id ?? null : null);
          return ok({ entries, leafId });
        }
        case "list_files": {
          const st = await this._ensureLoaded(sessionId);
          const files = await listRemoteFiles(st?.cwd);
          return ok({ files });
        }
        case "extension_ui_response": {
          const requestId = cmd.requestId || cmd.uiId || cmd.targetId;
          if (!requestId) return fail("requestId is required", "invalid_extension_ui_response");
          if (!this.extensionUi) return fail("extension_ui_unavailable", "extension_ui_unavailable");
          try {
            const res = this.extensionUi.respond(sessionId, requestId, {
              ...(cmd.value !== undefined ? { value: cmd.value } : {}),
              ...(cmd.confirmed !== undefined ? { confirmed: cmd.confirmed } : {}),
              ...(cmd.cancelled !== undefined ? { cancelled: cmd.cancelled } : {}),
            });
            return ok(res);
          } catch (err) {
            // First-answer-wins: another client or timeout already resolved this dialog.
            if (err?.code === "stale_extension_ui_request") {
              return ok({ alreadyResolved: true });
            }
            throw err;
          }
        }
        default:
          return fail(`unsupported command: ${command}`, "unsupported_command");
      }
    } catch (error) {
      if (String(error?.message || "").startsWith("unknown session")) {
        throw Object.assign(new Error(error.message), { code: "no_such_session", status: 404 });
      }
      return fail(error instanceof Error ? error.message : String(error), error?.code);
    }
  }

  closeAll(reason = "sleeping") {
    for (const sessionId of [...this.channels.keys()]) {
      this._broadcastGone(sessionId, reason);
    }
    for (const unsub of this._unsubs) {
      try { unsub?.(); } catch {}
    }
    this._unsubs = [];
  }
}

export function createAttachHub(options) {
  return new AttachHub(options);
}
