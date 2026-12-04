// Auto-continue: a project conversation whose turn stopped on another device before it finished (the laptop slept,
// lost its connection or crashed mid-turn; pi-syncd lists it as `interrupted` once that turn's lease runs out) is
// continued on the project's web worker with pi-sync's /sync continue. Each interruption is continued at most once.
// Off with PI_WEB_AUTO_CONTINUE=off.

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { syncedConversations } from "./pi-sync.js";

const TICK_MS = 30_000;
// pi-syncd reports a stop two minutes after the device's last renewal. A device that only lost the sync server (its
// model still answering) keeps working meanwhile; waiting a little longer keeps a short network outage from running
// the same turn in two places.
const SETTLE_MS = 3 * 60_000;
// An interruption older than this is left to the owner (/sync continue): web was not around when it happened.
const FRESH_MS = 30 * 60_000;
// pi-syncd forgets an interruption nobody picked up after 7 days; so does this file.
const KEEP_MS = 8 * 24 * 3600_000;
const RETRY_MS = 2_000;

export function createAutoContinue({ remote, list = syncedConversations, path = null, log = console.log, now = Date.now, readyTimeoutMs = 180_000, retryMs = RETRY_MS }) {
  // Interruptions already continued (or tried), by `<conversation>@<time>`: never twice, across restarts too.
  let done = {};
  try { done = path ? JSON.parse(readFileSync(path, "utf8")) : {}; } catch { done = {}; }
  const save = () => {
    if (!path) return;
    try {
      writeFileSync(`${path}.tmp`, JSON.stringify(done), { mode: 0o600 });
      renameSync(`${path}.tmp`, path);
    } catch (e) { log(`pi-web: could not save ${path} (${e.message})`); }
  };

  // A worker that just woke may still be fetching its project folder.
  async function open(name, item) {
    const deadline = now() + readyTimeoutMs;
    for (;;) {
      const { status, body } = await remote.createSession(name, `pp-${item.project}`, { mode: "synced", syncSessionId: item.sessionId });
      if (status < 300 && body.id) return body.id;
      if (![404, 503].includes(status) || now() > deadline) throw new Error(`could not open it (${body.message || body.error || status})`);
      await new Promise(resolve => setTimeout(resolve, retryMs));
    }
  }

  async function continueOn(worker, item) {
    await remote.workspaceAction(worker.name, "wake");
    await remote.waitReady(worker.name);
    const id = await open(worker.name, item);
    // `interrupted`: only if the turn is still stopped and nobody holds it; never asks a device to hand over.
    const sent = await remote.sessionPost(id, "/command", { text: "/sync continue interrupted" });
    if (sent.status >= 300) throw new Error(`/sync continue failed (${sent.body.message || sent.body.error || sent.status})`);
  }

  let busy = false;
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const items = await list({ timeoutMs: 5_000 }).catch(() => null);
      if (!items) return;
      const stopped = [...items.values()].filter(item => item.interrupted && item.project
        // A web worker's own turns are not restarted: a turn that kills its worker would loop.
        && !/^web(-|$)/.test(item.interrupted.device)
        && now() - Date.parse(item.interrupted.at) >= SETTLE_MS
        && now() - Date.parse(item.interrupted.at) < FRESH_MS
        && !done[`${item.sessionId}@${item.interrupted.at}`]);
      if (!stopped.length) return;
      const workers = await remote.list().catch(() => []);
      for (const item of stopped) {
        // Only a project web already runs, under its default grant: agent sandboxes do not sync.
        const worker = workers.find(w => w.repository === `project:${item.project}` && (w.grant || "default") === "default");
        if (!worker) continue;
        // Recorded first: a crash part-way leaves it to the owner rather than continuing it twice.
        done[`${item.sessionId}@${item.interrupted.at}`] = new Date(now()).toISOString();
        save();
        const what = `${item.title || item.sessionId} in ${item.project}`;
        try {
          await continueOn(worker, item);
          log(`pi-web: continued ${what} on ${worker.name}; its turn stopped on ${item.interrupted.device}`);
        } catch (e) {
          log(`pi-web: could not continue ${what} on ${worker.name}: ${e.message}`);
        }
      }
    } finally {
      const cutoff = now() - KEEP_MS;
      for (const [key, at] of Object.entries(done)) if (Date.parse(at) < cutoff) delete done[key];
      busy = false;
    }
  }

  let timer = null;
  return {
    tick,
    start(intervalMs = TICK_MS) {
      timer = setInterval(() => void tick().catch(e => log(`pi-web: auto-continue failed: ${e.message}`)), intervalMs);
      timer.unref?.();
    },
    stop() { clearInterval(timer); },
  };
}
