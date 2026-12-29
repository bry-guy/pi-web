// One status line per service pi-web depends on, for Settings → Diagnostics.
import { memInstalled } from "./mem.js";

const PROBE_MS = 4_000;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const OFF = { state: "off", status: "Not configured", detail: "" };

async function within(promise, ms = PROBE_MS) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), ms); });
  try { return await Promise.race([promise, late]); } finally { clearTimeout(timer); }
}

async function syncStatus(remoteSessions) {
  if (!remoteSessions) return OFF;
  const machines = new Set(remoteSessions.listMachines().map(machine => machine.device));
  const sessions = remoteSessions.list();
  const missing = [...new Set(sessions.map(session => session.device))].filter(device => !machines.has(device));
  const detail = [
    machines.size ? `Host daemon connected on ${[...machines].join(", ")}.` : "No host daemon is connected.",
    `${plural(sessions.length, "live session")}.`,
    missing.length ? `${missing.join(", ")}: sessions are live, but pi-sync-host is not connected, so new ones can't start there.` : "",
  ].filter(Boolean).join(" ");
  if (missing.length) return { state: "warn", status: `${missing.join(", ")} host offline`, detail };
  return { state: machines.size ? "ok" : "warn", status: machines.size ? `${plural(machines.size, "host")} online` : "No hosts connected", detail };
}

async function switchboardStatus(url, fetchImpl) {
  if (!url) return OFF;
  const res = await fetchImpl(`${url.replace(/\/+$/, "")}/healthz`, { signal: AbortSignal.timeout(PROBE_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const { hosts = 0, queued = 0 } = await res.json();
  return {
    state: queued > 0 || !hosts ? "warn" : "ok",
    status: queued > 0 ? `${plural(queued, "message")} queued` : `${plural(hosts, "host")} connected`,
    detail: `${plural(hosts, "host")} connected to the relay. ${queued > 0 ? `${plural(queued, "message")} held until the recipient reconnects.` : "Nothing is queued."}`,
  };
}

async function workersStatus(remote) {
  if (!remote?.inventory) return OFF;
  const { workspaces } = await remote.inventory();
  const awake = workspaces.filter(worker => worker.state === "running").length;
  return { state: "ok", status: `${awake} of ${workspaces.length} awake`, detail: workspaces.map(worker => `${worker.name}: ${worker.state}`).join(" · ") };
}

async function primeRunnerStatus(primeRunner) {
  if (!primeRunner) return OFF;
  const res = await primeRunner.req("GET", "/v1/primes");
  if (res.status >= 300) throw new Error(`HTTP ${res.status}`);
  const names = (res.body?.primes || []).map(prime => prime.name);
  return { state: "ok", status: plural(names.length, "prime"), detail: names.join(" · ") };
}

function defaultMemStatus(hasMem) {
  if (hasMem()) return { state: "ok", status: "Installed", detail: "Read from the mem CLI on this server." };
  return { ...OFF, status: "Not on this server", detail: "The mem CLI and its database are not installed where pi-web runs." };
}

export function register(api, {
  remote = null, remoteSessions = null, primeRunner = null, fetchImpl = globalThis.fetch,
  relayUrl = () => process.env.PI_WEB_SWITCHBOARD_URL || "", hasMem = memInstalled, memSync = null,
} = {}) {
  api.get("/diagnostics", async c => {
    const probes = [
      ["pi-sync", () => syncStatus(remoteSessions)],
      ["Switchboard", () => switchboardStatus(relayUrl(), fetchImpl)],
      ["Workers", () => workersStatus(remote)],
      ["prime-runner", () => primeRunnerStatus(primeRunner)],
      ["mem", async () => (memSync ? memSync.status() : defaultMemStatus(hasMem))],
    ];
    const services = await Promise.all(probes.map(async ([name, probe]) => {
      try { return { name, ...await within(probe()) }; }
      catch (error) { return { name, state: "error", status: "Unreachable", detail: String(error?.message || error) }; }
    }));
    return c.json({ services });
  });
}
