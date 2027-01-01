// Controller adapter for pi-syncd's stateless remote-control relay (/v1/remote/*).
// Active only when PI_SYNC_SERVER_URL (or config sync.serverUrl) and PI_SYNC_REMOTE_TOKEN are set.
// Never runs on workers; exposes live machine sessions and connected pi-sync-host machine daemons
// (History / Transcript / Spawn / Resume) on the same SSE hub as projects, chats, and primes.

import { randomUUID } from "node:crypto";
import { loadConfig, syncConfig } from "./config.js";
import { fileMimeType, sessionFileHeaders } from "./session-files.js";
import { SubagentActivityStore } from "./subagent-activity.js";
import { assistantRecordId, dmPeerFromResult, dmRecordFromToolCall, entriesToRecords, renderToolResult, summarizeArgs, summaryRecord } from "./supervisor/real.js";

const CUSTOM_OPTION = "Type something…";
const DEFAULT_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

function compactCwd(cwd) {
  if (!cwd) return "";
  return String(cwd).replace(/^\/(?:Users|home)\/[^/]+(?=$|\/)/, "~");
}

function sessionDisplayTitle(meta) {
  const title = typeof meta?.title === "string" ? meta.title.trim() : "";
  if (title) return title;
  return "New session";
}

export function createRemoteSessions({ baseUrl, token, hub, fetchImpl = globalThis.fetch, log = console.log } = {}) {
  const root = String(baseUrl || "").replace(/\/+$/, "");
  const live = new Map(); // sessionId -> normalized SessionMeta
  const known = new Map(); // sessionId -> last-seen SessionMeta (for offline banners)
  const machines = new Map(); // device -> normalized MachineMeta
  const runtime = new Map(); // sessionId -> { msgId, toolStarts: Map, turnId }
  const steppers = new Map(); // sessionId -> { toolCallId, questions, index, answers, awaitingCustom, requestId, currentEvent }
  const numbered = new Map(); // sessionId -> { epoch, seq, pairs: [[seq, hubSeqBefore, hubSeqAfter]] }
  let lastEventId = ""; // relay stream position to resume from
  let stopped = false;
  let sseAbort = null;
  let loopPromise = null;

  const headers = (json = false) => ({
    authorization: `Bearer ${token}`,
    ...(json ? { "content-type": "application/json" } : {}),
  });

  function normalizeMeta(raw) {
    return {
      id: raw.sessionId,
      sessionId: raw.sessionId,
      hostId: raw.hostId || "",
      device: raw.device || "device",
      cwd: raw.cwd || "",
      cwdShort: compactCwd(raw.cwd),
      project: typeof raw.project === "string" && raw.project.trim() ? raw.project.trim() : null,
      title: sessionDisplayTitle(raw),
      model: raw.model || null,
      thinkingLevel: raw.thinkingLevel || null,
      thinkingLevels: Array.isArray(raw.thinkingLevels) && raw.thinkingLevels.length ? raw.thinkingLevels : null,
      context: raw.context && typeof raw.context === "object" ? raw.context : null,
      streaming: !!raw.streaming,
      waitingDialog: raw.waitingDialog || null,
      pendingQuestion: raw.pendingQuestion || null,
      updatedAt: raw.updatedAt || new Date().toISOString(),
      online: true,
    };
  }

  function normalizeMachine(raw) {
    return {
      hostId: raw.hostId || "",
      device: raw.device || "machine",
      capabilities: {
        history: !!raw.capabilities?.history,
        spawn: !!raw.capabilities?.spawn,
        resume: !!raw.capabilities?.resume,
      },
      projects: Array.isArray(raw.projects)
        ? raw.projects
          .filter(p => typeof p?.name === "string" && p.name.trim())
          .map(p => ({ name: p.name.trim(), path: typeof p.path === "string" ? p.path : "" }))
        : [],
      updatedAt: raw.updatedAt || new Date().toISOString(),
      online: true,
    };
  }

  function list() {
    return [...live.values()].map(({ hostId, ...meta }) => ({ ...meta, waiting: !!meta.waitingDialog || steppers.has(meta.id) })).sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  }

  function listMachines() {
    return [...machines.values()].sort((a, b) => String(a.device).localeCompare(String(b.device)));
  }

  function emitSessions() {
    hub?.emit(null, "remote_sessions", { sessions: list() });
  }

  function emitMachines() {
    hub?.emit(null, "remote_machines", { machines: listMachines() });
  }

  function emitEvent(sessionId, type, data = {}) {
    return hub?.emit(sessionId, type, data);
  }

  function clearStepper(sessionId, notifyResolved = true) {
    const cur = steppers.get(sessionId);
    if (!cur) return;
    steppers.delete(sessionId);
    if (notifyResolved && cur.requestId) {
      emitEvent(sessionId, "extension_ui_resolved", { requestId: cur.requestId });
    }
    emitSessions();
  }

  function emitCurrentQuestion(sessionId, stepper) {
    const q = stepper.questions[stepper.index];
    if (!q) return;
    const requestId = `remote-q:${randomUUID().slice(0, 12)}`;
    stepper.requestId = requestId;
    const stepPrefix = stepper.questions.length > 1 ? `(${stepper.index + 1}/${stepper.questions.length}) ` : "";
    const title = `${stepPrefix}${q.question || q.header || "Question"}`;
    const options = Array.isArray(q.options) ? q.options.map(o => (typeof o === "string" ? o : o?.label)).filter(Boolean) : [];
    const useInput = stepper.awaitingCustom || options.length === 0 || !!q.multiSelect;
    const event = useInput
      ? {
          requestId,
          method: "input",
          title: q.multiSelect && options.length
            ? `${title}\nOptions: ${options.map((o, i) => `${i + 1}. ${o}`).join(" · ")}`
            : title,
          placeholder: "Type your answer…",
          timeout: 600_000,
        }
      : {
          requestId,
          method: "select",
          title,
          options: [...options, CUSTOM_OPTION],
          timeout: 600_000,
        };
    stepper.currentEvent = event;
    emitEvent(sessionId, "extension_ui_request", event);
  }

  function startQuestion(sessionId, toolCallId, questions) {
    if (!toolCallId || !Array.isArray(questions) || questions.length === 0) return;
    const existing = steppers.get(sessionId);
    if (existing && existing.toolCallId === toolCallId) return;
    clearStepper(sessionId, true);
    const stepper = { toolCallId, questions, index: 0, answers: [], awaitingCustom: false, requestId: null, currentEvent: null };
    steppers.set(sessionId, stepper);
    emitCurrentQuestion(sessionId, stepper);
    emitSessions();
  }

  function replayPendingQuestion(sessionId) {
    const stepper = steppers.get(sessionId);
    if (stepper?.currentEvent) {
      hub?.emit(sessionId, "extension_ui_request", stepper.currentEvent);
    }
  }

  async function postAnswerToHost(sessionId, toolCallId, body) {
    const res = await fetchImpl(`${root}/v1/remote/sessions/${encodeURIComponent(sessionId)}/extension-ui/${encodeURIComponent(toolCallId)}`, {
      method: "POST",
      headers: headers(true),
      body: JSON.stringify({ toolCallId, ...body }),
      signal: AbortSignal.timeout(16_000),
    });
    const out = await res.json().catch(() => ({}));
    return { status: res.status, body: out };
  }

  async function respondQuestion(sessionId, requestId, body = {}) {
    const stepper = steppers.get(sessionId);
    if (!stepper || stepper.requestId !== requestId) {
      return { status: 409, body: { error: "stale_extension_ui_request", message: "This prompt is no longer waiting for an answer." } };
    }
    if (body?.cancelled === true) {
      clearStepper(sessionId, true);
      return postAnswerToHost(sessionId, stepper.toolCallId, { cancel: true });
    }
    const q = stepper.questions[stepper.index];
    const options = Array.isArray(q?.options) ? q.options.map(o => (typeof o === "string" ? o : o?.label)).filter(Boolean) : [];
    const value = typeof body?.value === "string" ? body.value : "";

    if (stepper.currentEvent?.method === "select") {
      if (value === CUSTOM_OPTION) {
        emitEvent(sessionId, "extension_ui_resolved", { requestId });
        stepper.awaitingCustom = true;
        emitCurrentQuestion(sessionId, stepper);
        return { status: 200, body: { ok: true } };
      }
      const idx = options.indexOf(value);
      if (idx < 0) return { status: 400, body: { error: "invalid_extension_ui_response", message: "Selected option is invalid." } };
      stepper.answers.push({ questionIndex: stepper.index, optionIndexes: [idx] });
    } else {
      const trimmed = value.trim();
      if (!trimmed) return { status: 400, body: { error: "invalid_extension_ui_response", message: "A non-empty answer is required." } };
      stepper.answers.push({ questionIndex: stepper.index, text: trimmed });
    }

    emitEvent(sessionId, "extension_ui_resolved", { requestId });
    stepper.awaitingCustom = false;
    stepper.index += 1;
    if (stepper.index < stepper.questions.length) {
      emitCurrentQuestion(sessionId, stepper);
      return { status: 200, body: { ok: true } };
    }
    steppers.delete(sessionId);
    emitSessions();
    return postAnswerToHost(sessionId, stepper.toolCallId, { answers: stepper.answers });
  }

  async function cancelQuestion(sessionId, requestId) {
    return respondQuestion(sessionId, requestId, { cancelled: true });
  }

  function handleMachinesSnapshot(rawMachines) {
    const nextDevices = new Set();
    for (const raw of rawMachines || []) {
      if (!raw?.device) continue;
      const m = normalizeMachine(raw);
      nextDevices.add(m.device);
      machines.set(m.device, m);
    }
    for (const dev of [...machines.keys()]) {
      if (!nextDevices.has(dev)) machines.delete(dev);
    }
    emitMachines();
  }

  /** `ordered`: the list came on the event stream, so its event numbers line up with the events before it. */
  function handleSessionsSnapshot(rawSessions, ordered = false) {
    const nextIds = new Set();
    for (const raw of rawSessions || []) {
      if (!raw?.sessionId || raw.watchOnly) continue;
      if (ordered) noteRelayed(raw.sessionId, raw.epoch, raw.seq);
      const meta = normalizeMeta(raw);
      nextIds.add(meta.id);
      live.set(meta.id, meta);
      known.set(meta.id, meta);
      if (meta.pendingQuestion?.toolCallId && Array.isArray(meta.pendingQuestion?.questions)) {
        startQuestion(meta.id, meta.pendingQuestion.toolCallId, meta.pendingQuestion.questions);
      }
    }
    for (const id of [...live.keys()]) {
      if (!nextIds.has(id)) {
        live.delete(id);
        runtime.delete(id);
        clearStepper(id, true);
      }
    }
    emitSessions();
  }

  function noteRelayed(sessionId, epoch, seq) {
    if (typeof epoch !== "string" || !epoch || !Number.isSafeInteger(seq)) return;
    const cur = numbered.get(sessionId);
    if (cur && cur.epoch === epoch && seq <= cur.seq) return;
    if (cur) emitEvent(sessionId, "events_resync", {});
    numbered.set(sessionId, { epoch, seq, pairs: [] });
  }

  function handleNumberedEvent(sessionId, evt, epoch, seq) {
    if (typeof epoch !== "string" || !epoch || !Number.isSafeInteger(seq) || seq <= 0) return handleSessionEvent(sessionId, evt);
    let cur = numbered.get(sessionId);
    if (cur && cur.epoch === epoch && seq <= cur.seq) return;
    if (cur && (cur.epoch !== epoch || seq !== cur.seq + 1)) emitEvent(sessionId, "events_resync", {});
    if (!cur || cur.epoch !== epoch) numbered.set(sessionId, cur = { epoch, seq: 0, pairs: [] });
    const before = hub ? hub.currentSeq() : 0;
    handleSessionEvent(sessionId, evt);
    cur.seq = seq;
    cur.pairs.push([seq, before, hub ? hub.currentSeq() : 0]);
    if (cur.pairs.length > 2000) cur.pairs.splice(0, 500);
  }

  async function snapshotSeq(sessionId, epoch, seq) {
    const caughtUp = () => {
      const cur = numbered.get(sessionId);
      return !seq || !cur || (cur.epoch === epoch && cur.seq >= seq);
    };
    for (let waited = 0; !caughtUp() && waited < 2_000 && !stopped; waited += 20) await sleep(20);
    if (!hub) return 0;
    const cur = numbered.get(sessionId);
    if (cur?.epoch !== epoch) return hub.currentSeq();
    let out = hub.currentSeq();
    for (const [n, before, after] of cur.pairs) {
      if (n > seq) { out = before; break; }
      out = after;
    }
    return out;
  }

  function stateFor(sessionId) {
    let st = runtime.get(sessionId);
    if (!st) {
      st = { msgId: null, turnId: null, toolStarts: new Map(), subagents: new SubagentActivityStore() };
      runtime.set(sessionId, st);
    }
    return st;
  }

  function handleSessionEvent(sessionId, evt) {
    if (!sessionId || !evt || typeof evt !== "object") return;
    const st = stateFor(sessionId);
    const meta = live.get(sessionId);
    switch (evt.type) {
      case "user_message": {
        const record = {
          id: `u:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 6)}`,
          role: "user",
          text: typeof evt.text === "string" ? evt.text : "",
          images: Array.isArray(evt.images) ? evt.images : [],
          at: evt.at || Date.now(),
        };
        emitEvent(sessionId, "user_record", { record, ...(evt.clientMessageId ? { clientMessageId: evt.clientMessageId } : {}) });
        break;
      }
      case "queue_update": {
        // Steering and follow-up messages the host queued; they show as queued bubbles until pi delivers them.
        const list = value => Array.isArray(value) ? value.filter(item => typeof item === "string") : [];
        st.queue = { steering: list(evt.steering), followUp: list(evt.followUp) };
        emitEvent(sessionId, "queue_update", st.queue);
        break;
      }
      case "turn_start":
        st.turnId = `rt:${sessionId}:${Date.now().toString(36)}`;
        if (meta) { meta.streaming = true; meta.updatedAt = new Date().toISOString(); }
        emitEvent(sessionId, "turn_start", { turnId: st.turnId });
        emitSessions();
        break;
      case "message_start":
        if (evt.role === "assistant") {
          st.msgId = evt.parentId ? assistantRecordId(evt.parentId) : `ra:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 6)}`;
          emitEvent(sessionId, "message_start", { messageId: st.msgId, role: "assistant" });
        }
        break;
      case "text_delta":
      case "thinking_delta":
        if (evt.delta && !st.msgId) {
          st.msgId = evt.parentId ? assistantRecordId(evt.parentId) : `ra:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 6)}`;
          emitEvent(sessionId, "message_start", { messageId: st.msgId, role: "assistant" });
        }
        if (evt.delta && st.msgId) emitEvent(sessionId, evt.type, { messageId: st.msgId, delta: evt.delta });
        break;
      case "message_end":
        if (evt.role === "assistant" && st.msgId) {
          emitEvent(sessionId, "message_end", { messageId: st.msgId });
          st.msgId = null;
        }
        break;
      case "tool_start":
        if (evt.toolId) {
          st.toolStarts.set(evt.toolId, Date.now());
          emitEvent(sessionId, "tool_start", {
            toolId: evt.toolId,
            name: evt.name || "tool",
            argsSummary: summarizeArgs(evt.name || "tool", evt.args),
          });
          if (evt.name === "dm_send") {
            const dm = dmRecordFromToolCall(evt.toolId, evt.args, Date.now());
            if (dm) {
              st.dmCalls ||= new Map();
              st.dmCalls.set(evt.toolId, dm);
              emitEvent(sessionId, "dm", { record: dm });
            }
          }
        }
        break;
      case "tool_end":
        if (evt.toolId) {
          const started = st.toolStarts.get(evt.toolId);
          st.toolStarts.delete(evt.toolId);
          const durationMs = started ? Date.now() - started : 0;
          emitEvent(sessionId, "tool_end", {
            toolId: evt.toolId,
            ok: evt.ok !== false,
            output: renderToolResult(evt.result),
            meta: "",
            durationMs,
          });
          const dm = st.dmCalls?.get(evt.toolId);
          if (dm) {
            st.dmCalls.delete(evt.toolId);
            const peer = dmPeerFromResult(evt.result);
            if (peer && peer !== dm.peer) {
              dm.peer = peer;
              emitEvent(sessionId, "dm", { record: dm });
            }
          }
        }
        break;
      case "turn_end":
        if (meta) { meta.streaming = false; meta.updatedAt = new Date().toISOString(); }
        st.queue = undefined;
        emitEvent(sessionId, "turn_end", { ok: evt.ok !== false });
        emitSessions();
        break;
      case "ask_user_prompt":
        startQuestion(sessionId, evt.toolCallId, evt.questions);
        break;
      case "ask_user_cleared":
        clearStepper(sessionId, true);
        break;
      case "waiting_dialog":
        if (meta) {
          meta.waitingDialog = evt.title || null;
          emitSessions();
        }
        break;
      case "working_message":
        emitEvent(sessionId, "extension_ui_working", { message: evt.message || null });
        break;
      case "notify":
        emitEvent(sessionId, "extension_ui_notify", { message: String(evt.message || ""), level: evt.level || "info" });
        break;
      case "summary": {
        const record = evt.entry ? summaryRecord(evt.entry) : null;
        if (record) emitEvent(sessionId, "summary", { record });
        break;
      }
      case "subagent_activity": {
        const data = evt.data && typeof evt.data === "object" ? evt.data : evt;
        const record = st.subagents.applyEvent(evt.eventType || data.eventType || "", data, {
          parentMessageId: data.parentMessageId,
          source: "pi-subagents",
        });
        if (record) emitEvent(sessionId, "activity", { record });
        break;
      }
      case "session_meta":
        if (meta) {
          if (typeof evt.title === "string" && evt.title.trim()) meta.title = evt.title.trim();
          if (typeof evt.project === "string") meta.project = evt.project.trim() || null;
          if (evt.model !== undefined) meta.model = evt.model;
          if (typeof evt.thinkingLevel === "string" && evt.thinkingLevel) meta.thinkingLevel = evt.thinkingLevel;
          if (Array.isArray(evt.thinkingLevels) && evt.thinkingLevels.length) meta.thinkingLevels = evt.thinkingLevels;
          if (evt.context && typeof evt.context === "object") meta.context = evt.context;
          emitEvent(sessionId, "session_meta", {
            ...(meta.model ? { model: meta.model } : {}),
            ...(meta.thinkingLevel ? { thinkingLevel: meta.thinkingLevel } : {}),
          });
          emitSessions();
        }
        break;
      default:
        break;
    }
  }

  async function consumeSSE(body) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let eventName = "";
    let eventId = "";
    let dataLines = [];
    const dispatch = () => {
      if (!dataLines.length && !eventName) return;
      const raw = dataLines.join("\n");
      const name = eventName || "message";
      if (eventId) lastEventId = eventId;
      eventName = "";
      eventId = "";
      dataLines = [];
      if (!raw) return;
      let parsed;
      try { parsed = JSON.parse(raw); } catch { return; }
      if (name === "sessions") handleSessionsSnapshot(parsed.sessions, true);
      else if (name === "machines") handleMachinesSnapshot(parsed.machines);
      else if (name === "session_event" && !parsed.watchOnly) handleNumberedEvent(parsed.sessionId, parsed.event, parsed.epoch, parsed.seq);
      else if (name === "resync") {
        void refresh().catch(() => {});
        hub?.emit(null, "events_resync", {});
      }
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const nl = buffer.indexOf("\n");
          if (nl < 0) break;
          const line = buffer.slice(0, nl).replace(/\r$/, "");
          buffer = buffer.slice(nl + 1);
          if (line === "") dispatch();
          else if (line.startsWith("event:")) eventName = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
          else if (line.startsWith("id:")) eventId = line.slice(3).trim();
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  async function sseLoop() {
    let backoffMs = 500;
    while (!stopped) {
      sseAbort = new AbortController();
      try {
        const res = await fetchImpl(`${root}/v1/remote/events`, {
          method: "GET",
          headers: { ...headers(), ...(lastEventId ? { "last-event-id": lastEventId } : {}) },
          signal: sseAbort.signal,
        });
        if (!res.ok || !res.body) {
          if (res.status === 404) {
            backoffMs = Math.min(15_000, backoffMs * 2);
          }
          await sleep(backoffMs, sseAbort.signal);
          backoffMs = Math.min(10_000, backoffMs * 2);
          continue;
        }
        backoffMs = 500;
        await consumeSSE(res.body);
      } catch {
        if (stopped) return;
      }
      if (live.size > 0) {
        live.clear();
        emitSessions();
      }
      if (machines.size > 0) {
        machines.clear();
        emitMachines();
      }
      await sleep(backoffMs, sseAbort?.signal);
      backoffMs = Math.min(10_000, backoffMs * 2);
    }
  }

  async function refresh() {
    const [sessRes, machRes] = await Promise.all([
      fetchImpl(`${root}/v1/remote/sessions`, { method: "GET", headers: headers(), signal: AbortSignal.timeout(4_000) }).catch(() => null),
      fetchImpl(`${root}/v1/remote/machines`, { method: "GET", headers: headers(), signal: AbortSignal.timeout(4_000) }).catch(() => null),
    ]);
    if (sessRes?.ok) {
      const body = await sessRes.json().catch(() => ({}));
      if (Array.isArray(body.sessions)) handleSessionsSnapshot(body.sessions);
    }
    if (machRes?.ok) {
      const body = await machRes.json().catch(() => ({}));
      if (Array.isArray(body.machines)) handleMachinesSnapshot(body.machines);
    }
    return list();
  }

  async function transcript(sessionId) {
    let seq = hub ? hub.currentSeq() : 0;
    const res = await fetchImpl(`${root}/v1/remote/sessions/${encodeURIComponent(sessionId)}/transcript`, {
      method: "GET",
      headers: headers(),
      signal: AbortSignal.timeout(16_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { status: res.status, body };
    if (typeof body.epoch === "string" && Number.isSafeInteger(body.seq)) seq = await snapshotSeq(sessionId, body.epoch, body.seq);
    const records = entriesToRecords(Array.isArray(body.entries) ? body.entries : []);
    const st = stateFor(sessionId);
    for (const record of records) {
      if (record.role === "activity" && record.kind === "agent" && record.runId) {
        st.subagents.apply(record, { revisionProvided: true });
      }
    }
    if (Array.isArray(body.subagents)) {
      for (const item of body.subagents) {
        st.subagents.applyEvent(item?.eventType || "", item, {
          parentMessageId: item?.parentMessageId,
          source: "pi-subagents",
        });
      }
    }
    for (const record of st.subagents.snapshot()) {
      const existing = records.find(item => item.id === record.id);
      if (existing) Object.assign(existing, { ...record });
      else records.push({ ...record });
    }
    const unsaved = body.streamingMessage;
    if (unsaved?.parentId && !records.some(record => record.id === assistantRecordId(unsaved.parentId))) {
      records.push({
        id: assistantRecordId(unsaved.parentId),
        role: "assistant",
        text: String(unsaved.text || ""),
        ...(unsaved.thinking ? { thinking: String(unsaved.thinking) } : {}),
        streaming: true,
        at: Date.now(),
      });
    }
    if (body.pendingQuestion?.toolCallId && Array.isArray(body.pendingQuestion?.questions)) {
      startQuestion(sessionId, body.pendingQuestion.toolCallId, body.pendingQuestion.questions);
    }
    replayPendingQuestion(sessionId);
    const meta = live.get(sessionId);
    if (meta) {
      if (body.model !== undefined) meta.model = body.model;
      if (typeof body.project === "string") meta.project = body.project.trim() || null;
      if (typeof body.thinkingLevel === "string" && body.thinkingLevel) meta.thinkingLevel = body.thinkingLevel;
      if (Array.isArray(body.thinkingLevels) && body.thinkingLevels.length) meta.thinkingLevels = body.thinkingLevels;
      if (body.context && typeof body.context === "object") meta.context = body.context;
    }
    return {
      status: 200,
      body: {
        sessionId,
        seq,
        streaming: !!body.streaming,
        compacting: false,
        queue: runtime.get(sessionId)?.queue || { steering: [], followUp: [] },
        records,
        remote: {
          device: body.device || meta?.device || "device",
          cwd: body.cwd || meta?.cwd || "",
          cwdShort: compactCwd(body.cwd || meta?.cwd || ""),
          project: body.project || meta?.project || null,
          online: true,
          waitingDialog: body.waitingDialog || meta?.waitingDialog || null,
        },
      },
    };
  }

  async function machineHistory(device, { project = "", q = "", limit = 100 } = {}) {
    const qs = new URLSearchParams();
    if (project) qs.set("project", project);
    if (q) qs.set("q", q);
    if (limit) qs.set("limit", String(limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await fetchImpl(`${root}/v1/remote/machines/${encodeURIComponent(device)}/history${suffix}`, {
      method: "GET",
      headers: headers(),
      signal: AbortSignal.timeout(16_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { status: res.status, body };
    const sessions = (Array.isArray(body.sessions) ? body.sessions : []).map(item => ({
      ...item,
      cwdShort: compactCwd(item.cwd),
      live: live.has(item.sessionId),
    }));
    return { status: 200, body: { device, sessions } };
  }

  async function machineTranscript(device, sessionId) {
    const res = await fetchImpl(
      `${root}/v1/remote/machines/${encodeURIComponent(device)}/history/${encodeURIComponent(sessionId)}/transcript`,
      { method: "GET", headers: headers(), signal: AbortSignal.timeout(16_000) },
    );
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { status: res.status, body };
    const records = entriesToRecords(Array.isArray(body.entries) ? body.entries : []);
    return {
      status: 200,
      body: {
        sessionId: body.sessionId || sessionId,
        seq: hub ? hub.currentSeq() : 0,
        streaming: false,
        archived: true,
        compacting: false,
        queue: { steering: [], followUp: [] },
        records,
        remote: {
          device: body.device || device,
          cwd: body.cwd || "",
          cwdShort: compactCwd(body.cwd || ""),
          project: body.project || null,
          title: body.title || null,
          model: body.model || null,
          archived: true,
          online: machines.has(device),
        },
      },
    };
  }

  async function machineSpawn(device, payload = {}) {
    const res = await fetchImpl(`${root}/v1/remote/machines/${encodeURIComponent(device)}/spawn`, {
      method: "POST",
      headers: headers(true),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(16_000),
    });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, body };
  }

  async function machineResume(device, payload = {}) {
    const res = await fetchImpl(`${root}/v1/remote/machines/${encodeURIComponent(device)}/resume`, {
      method: "POST",
      headers: headers(true),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(16_000),
    });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, body };
  }

  function withCommandSupport(sessionId, out) {
    if (out.status !== 400 || out.body?.error !== "empty_message") return out;
    const device = (live.get(sessionId) || known.get(sessionId))?.device || "the device";
    return {
      status: 409,
      body: {
        error: "commands_unsupported",
        message: `Commands need a newer pi-sync on ${device}: run pi update there, then /reload in this session once.`,
      },
    };
  }

  function withFileSupport(sessionId, out) {
    if (out.status !== 400 || out.body?.error !== "empty_message") return out;
    const device = (live.get(sessionId) || known.get(sessionId))?.device || "the device";
    return {
      status: 409,
      body: {
        error: "file_access_unsupported",
        message: `File attachments need a newer pi-sync on ${device}: run pi update there, then /reload in this session once.`,
      },
    };
  }

  function withModelSupport(sessionId, out) {
    if (out.status !== 400 || out.body?.error !== "empty_message") return out;
    const device = (live.get(sessionId) || known.get(sessionId))?.device || "the device";
    return {
      status: 409,
      body: {
        error: "models_unsupported",
        message: `Listing models needs a newer pi-sync on ${device}: run pi update there, then /reload in this session once.`,
      },
    };
  }

  async function proxyPost(sessionId, subpath, body, timeoutMs = 16_000) {
    if (!live.has(sessionId)) {
      const prev = known.get(sessionId);
      return { status: 503, body: { error: "host_offline", message: `${prev?.device || "Device"} is offline.` } };
    }
    const res = await fetchImpl(`${root}/v1/remote/sessions/${encodeURIComponent(sessionId)}${subpath}`, {
      method: "POST",
      headers: headers(true),
      body: body !== undefined ? JSON.stringify(body) : "{}",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const out = await res.json().catch(() => ({}));
    return { status: res.status, body: out };
  }

  function start() {
    if (loopPromise || stopped) return;
    loopPromise = sseLoop();
    log(`pi-web: remote sessions enabled (${root})`);
  }

  function stop() {
    stopped = true;
    sseAbort?.abort();
  }

  return {
    start,
    stop,
    refresh,
    list,
    listMachines,
    owns: id => live.has(id),
    wasKnown: id => known.has(id),
    get: id => live.get(id) || known.get(id) || null,
    transcript,
    machineHistory,
    machineTranscript,
    machineSpawn,
    machineResume,
    context: id => {
      const m = live.get(id) || known.get(id);
      if (m?.context) return m.context;
      return { window: null, used: null, remaining: null, percent: null, input: 0, cacheRead: 0, cacheWrite: 0, model: m?.model || null };
    },
    thinking: id => {
      const m = live.get(id) || known.get(id);
      const levels = m?.thinkingLevels || DEFAULT_THINKING_LEVELS;
      return { level: m?.thinkingLevel || "off", levels, supported: levels.length > 1 };
    },
    setThinking: async (id, body) => {
      const out = await proxyPost(id, "/thinking", body);
      const m = live.get(id);
      if (out.status === 200 && m && typeof out.body?.level === "string") {
        m.thinkingLevel = out.body.level;
        if (Array.isArray(out.body.levels) && out.body.levels.length) m.thinkingLevels = out.body.levels;
        emitSessions();
      }
      return out;
    },
    setModel: async (id, body) => {
      const out = await proxyPost(id, "/model", body);
      const m = live.get(id);
      if (out.status === 200 && m && typeof out.body?.model === "string") {
        m.model = out.body.model;
        emitSessions();
      }
      return out;
    },
    message: (id, body) => proxyPost(id, "/message", body),
    // Slash commands, model lists and file reads ride the message route with an `op`, so the relay needs no new action.
    // A host whose pi-sync predates this answers empty_message.
    commands: async id => withCommandSupport(id, await proxyPost(id, "/message", { op: "commands" })),
    command: async (id, text, mode) => withCommandSupport(id, await proxyPost(id, "/message", { op: "command", text, mode })),
    models: async id => withModelSupport(id, await proxyPost(id, "/message", { op: "models" })),
    readFile: async (id, filePath) => withFileSupport(id, await proxyPost(id, "/message", { op: "read_file", path: filePath }, 30_000)),
    stopTurn: id => proxyPost(id, "/stop", {}),
    close: async id => {
      const out = await proxyPost(id, "/close", {});
      if (out.status === 200) {
        live.delete(id);
        known.delete(id);
        runtime.delete(id);
        clearStepper(id, true);
        emitSessions();
      }
      return out;
    },
    respondQuestion,
    cancelQuestion,
  };
}

export function remoteSessionsFromEnv(env = process.env, deps = {}) {
  const token = env.PI_SYNC_REMOTE_TOKEN?.trim();
  if (!token) return null;
  const baseUrl = env.PI_SYNC_SERVER_URL?.trim() || env.PI_SYNC_URL?.trim() || syncConfig(loadConfig()).serverUrl;
  if (!baseUrl) return null;
  const client = createRemoteSessions({ baseUrl, token, ...deps });
  client.start();
  return client;
}

export function registerRemoteSessionRoutes(api, remoteSessions, { sup = null, remote = null } = {}) {
  // ---------- machine host daemon routes ----------
  api.get("/machines", c => c.json({ machines: remoteSessions.listMachines() }));

  api.get("/machines/:device/history", async c => {
    const device = c.req.param("device");
    const { status, body } = await remoteSessions.machineHistory(device, {
      project: c.req.query("project") || "",
      q: c.req.query("q") || "",
      limit: Number(c.req.query("limit")) || 100,
    });
    return c.json(body, status);
  });

  api.get("/machines/:device/history/:sessionId/transcript", async c => {
    const { status, body } = await remoteSessions.machineTranscript(c.req.param("device"), c.req.param("sessionId"));
    return c.json(body, status);
  });

  api.post("/machines/:device/spawn", async c => {
    const body = await c.req.json().catch(() => ({}));
    const { status, body: out } = await remoteSessions.machineSpawn(c.req.param("device"), body);
    return c.json(out, status);
  });

  api.post("/machines/:device/resume", async c => {
    const body = await c.req.json().catch(() => ({}));
    const { status, body: out } = await remoteSessions.machineResume(c.req.param("device"), body);
    return c.json(out, status);
  });

  // One-way graduation: copy a codeless chat's JSONL transcript into a project on a target machine (e.g. tau).
  api.post("/chats/:id/continue-in-project", async c => {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));
    const device = typeof body?.device === "string" ? body.device.trim() : "";
    const project = typeof body?.project === "string" ? body.project.trim() : "";
    const cwd = typeof body?.cwd === "string" ? body.cwd.trim() : "";
    const label = typeof body?.label === "string" ? body.label.trim() : "";
    if (!device) return c.json({ error: "invalid_request", message: "Target machine device is required." }, 400);
    if (!project && !cwd) return c.json({ error: "invalid_request", message: "Target project or cwd is required." }, 400);

    let jsonl = "";
    try {
      if (remote?.sessionExportJsonl) {
        const exp = await remote.sessionExportJsonl(id);
        if (!exp.ok) return c.json(exp.body || { error: "export_failed" }, exp.status || 404);
        jsonl = exp.jsonl;
      } else if (sup?.exportSession) {
        const exp = await sup.exportSession(id, "jsonl");
        jsonl = typeof exp?.body === "string" ? exp.body : String(exp?.body || "");
      } else {
        return c.json({ error: "export_unavailable", message: "Chat export is unavailable." }, 503);
      }
    } catch (e) {
      if (String(e?.message || "").startsWith("unknown session")) return c.json({ error: "no_such_session" }, 404);
      return c.json({ error: "export_failed", message: e.message || String(e) }, 502);
    }
    if (!jsonl.trim()) return c.json({ error: "empty_chat", message: "Chat transcript is empty." }, 400);

    const { status, body: out } = await remoteSessions.machineSpawn(device, {
      ...(project ? { project } : {}),
      ...(cwd ? { cwd } : {}),
      ...(label ? { label } : {}),
      jsonl,
    });
    return c.json(out, status);
  });

  // ---------- live session routes ----------
  api.get("/sessions/:id/transcript", async (c, next) => {
    const id = c.req.param("id");
    if (!remoteSessions.owns(id)) {
      if (remoteSessions.wasKnown(id)) {
        const prev = remoteSessions.get(id);
        return c.json({ error: "host_offline", message: `${prev?.device || "Device"} is offline.` }, 503);
      }
      return next();
    }
    const { status, body } = await remoteSessions.transcript(id);
    return c.json(body, status);
  });

  api.get("/sessions/:id/meta", async (c, next) => {
    const id = c.req.param("id");
    if (!remoteSessions.owns(id) && !remoteSessions.wasKnown(id)) return next();
    const m = remoteSessions.get(id);
    return c.json({
      id,
      cwd: m?.cwd || "",
      project: m?.project || null,
      name: m?.title || null,
      model: m?.model || null,
      remote: true,
      device: m?.device || null,
      online: remoteSessions.owns(id),
    });
  });

  api.get("/sessions/:id/context", async (c, next) => {
    const id = c.req.param("id");
    if (!remoteSessions.owns(id) && !remoteSessions.wasKnown(id)) return next();
    return c.json(remoteSessions.context(id));
  });

  api.get("/sessions/:id/thinking", async (c, next) => {
    const id = c.req.param("id");
    if (!remoteSessions.owns(id) && !remoteSessions.wasKnown(id)) return next();
    return c.json(remoteSessions.thinking(id));
  });

  api.post("/sessions/:id/thinking", async (c, next) => {
    const id = c.req.param("id");
    if (!remoteSessions.owns(id) && !remoteSessions.wasKnown(id)) return next();
    const body = await c.req.json().catch(() => ({}));
    const { status, body: out } = await remoteSessions.setThinking(id, body);
    return c.json(out, status);
  });

  api.post("/sessions/:id/model", async (c, next) => {
    const id = c.req.param("id");
    if (!remoteSessions.owns(id) && !remoteSessions.wasKnown(id)) return next();
    const body = await c.req.json().catch(() => ({}));
    const { status, body: out } = await remoteSessions.setModel(id, body);
    return c.json(out, status);
  });

  api.post("/sessions/:id/message", async (c, next) => {
    const id = c.req.param("id");
    if (!remoteSessions.owns(id) && !remoteSessions.wasKnown(id)) return next();
    const body = await c.req.json().catch(() => ({}));
    if (typeof body?.op === "string" && body.op.startsWith("provider_login_")) {
      return c.json({ error: "reserved_message_op" }, 400);
    }
    const { status, body: out } = await remoteSessions.message(id, body);
    return c.json(out, status);
  });

  api.get("/sessions/:id/file", async (c, next) => {
    const id = c.req.param("id");
    if (!remoteSessions.owns(id) && !remoteSessions.wasKnown(id)) return next();
    const filePath = c.req.query("path") || "";
    const download = c.req.query("download") === "1";
    const { status, body: out } = await remoteSessions.readFile(id, filePath);
    if (status !== 200) return c.json(out, status);
    const raw = typeof out?.data === "string"
      ? (out.encoding === "base64" ? Buffer.from(out.data, "base64") : Buffer.from(out.data, "utf8"))
      : Buffer.alloc(0);
    const filename = typeof out?.name === "string" && out.name ? out.name : filePath.split(/[\\/]/).pop() || "attachment";
    const mimeType = typeof out?.mimeType === "string" && out.mimeType ? out.mimeType : fileMimeType(filename);
    return c.body(raw, 200, sessionFileHeaders({ filename, mimeType, download }));
  });

  api.get("/sessions/:id/commands", async (c, next) => {
    const id = c.req.param("id");
    if (!remoteSessions.owns(id) && !remoteSessions.wasKnown(id)) return next();
    const { status, body: out } = await remoteSessions.commands(id);
    if (status !== 200 && out?.error !== "commands_unsupported") return c.json(out, status);
    const commands = Array.isArray(out?.commands) ? out.commands.filter(command => command?.name !== "login") : [];
    commands.push({ name: "login", description: "Sign in to a provider on this device", argumentHint: "[provider]", source: "pi" });
    return c.json({ commands });
  });

  api.get("/sessions/:id/models", async (c, next) => {
    const id = c.req.param("id");
    if (!remoteSessions.owns(id) && !remoteSessions.wasKnown(id)) return next();
    const { status, body: out } = await remoteSessions.models(id);
    if (status !== 200) return c.json(out, status);
    const models = (Array.isArray(out?.models) ? out.models : [])
      .filter(m => typeof m?.id === "string" && m.id)
      .map(m => ({ id: m.id, provider: String(m.provider || m.id.split("/")[0]), label: String(m.label || m.id) }));
    return c.json({ models });
  });

  api.post("/sessions/:id/command", async (c, next) => {
    const id = c.req.param("id");
    if (!remoteSessions.owns(id) && !remoteSessions.wasKnown(id)) return next();
    const body = await c.req.json().catch(() => ({}));
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text.startsWith("/")) return c.json({ error: "invalid_slash_command", message: "Commands start with /." }, 400);
    if (/^\/login(?:\s|$)/.test(text)) {
      const session = remoteSessions.get(id);
      const device = session?.device || "Device";
      if (!remoteSessions.owns(id)) return c.json({ error: "host_offline", message: `${device} is offline.` }, 503);
      const argText = text.slice("/login".length).trim();
      if (!argText) return c.json({ action: "machine-login", device, hostId: session?.hostId });
      const parts = argText.split(/\s+/);
      if (parts.length > 1) return c.json({ error: "command_usage", message: "Usage: /login [provider]" }, 400);
      const aliases = {
        ultra: "google-ai-ultra",
        "ai-ultra": "google-ai-ultra",
        google: "google-ai-ultra",
        agy: "antigravity",
        claude: "anthropic",
        codex: "openai-codex",
        chatgpt: "openai-codex",
      };
      const rawProvider = parts[0].toLowerCase();
      const providerId = aliases[rawProvider] || rawProvider;
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(providerId)) {
        return c.json({ error: "command_usage", message: "Usage: /login [provider]" }, 400);
      }
      return c.json({ action: "machine-login", device, hostId: session?.hostId, providerId });
    }
    const { status, body: out } = await remoteSessions.command(id, text, body.mode);
    return c.json(out, status);
  });

  api.post("/sessions/:id/stop", async (c, next) => {
    const id = c.req.param("id");
    if (!remoteSessions.owns(id) && !remoteSessions.wasKnown(id)) return next();
    const { status, body: out } = await remoteSessions.stopTurn(id);
    return c.json(out, status);
  });

  api.post("/sessions/:id/close", async (c, next) => {
    const id = c.req.param("id");
    if (!remoteSessions.owns(id) && !remoteSessions.wasKnown(id)) return next();
    const body = await c.req.raw.clone().json().catch(() => ({}));
    if (body?.kind === "session" || body?.kind === "chat") return next();
    const { status, body: out } = await remoteSessions.close(id);
    return c.json(out, status);
  });

  api.post("/sessions/:id/extension-ui/:requestId", async (c, next) => {
    const id = c.req.param("id");
    if (!remoteSessions.owns(id) && !remoteSessions.wasKnown(id)) return next();
    const body = await c.req.json().catch(() => ({}));
    const { status, body: out } = await remoteSessions.respondQuestion(id, c.req.param("requestId"), body);
    return c.json(out, status);
  });

  api.delete("/sessions/:id/extension-ui/:requestId", async (c, next) => {
    const id = c.req.param("id");
    if (!remoteSessions.owns(id) && !remoteSessions.wasKnown(id)) return next();
    const { status, body: out } = await remoteSessions.cancelQuestion(id, c.req.param("requestId"));
    return c.json(out, status);
  });
}

function sleep(ms, signal) {
  return new Promise(resolve => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
    signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
  });
}
