// SSE hub. One stream per tab; all sessions multiplexed; `seq` is for
// client-side ordering/dedupe only (no server replay buffer by design —
// reconnect resumes via transcript snapshot + client-side event buffer).
export const CONTRACT_VERSION = 1;

export class EventHub {
  constructor() {
    this.clients = new Set();
    this.listeners = new Set();
    this.seq = 0;
    // Sessions whose turn runs on this pi-web (or one of its workers); a stream watched from another device is not one.
    this.localTurns = new Set();
  }
  currentSeq() { return this.seq; }
  emit(sessionId, type, data = {}) {
    if (type === "turn_start" && !data.watch) this.localTurns.add(sessionId);
    else if (type === "turn_end" && !data.watch) this.localTurns.delete(sessionId);
    const evt = { v: CONTRACT_VERSION, seq: ++this.seq, sessionId, type, ...data };
    const frame = `id: ${evt.seq}\ndata: ${JSON.stringify(evt)}\n\n`;
    for (const write of this.clients) {
      try { write(frame); } catch { /* client gone; removed on close */ }
    }
    for (const listener of this.listeners) {
      try { listener(evt); } catch (error) { console.error("pi-web: an event listener failed", error); }
    }
    return evt;
  }
  /** For code in this process: gets each event as an object, with or without a browser connected. */
  listen(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  addClient(write) {
    this.clients.add(write);
    write(`: connected v${CONTRACT_VERSION}\n\n`);
    return () => this.clients.delete(write);
  }
}

export const hub = new EventHub();
