// Subscription quotas, one row per account wherever it is signed in. This server's own logins are always checked;
// machines with a live session add the accounts only they have. pi-sync's MachineUsage does the reading on both sides.
import { setTimeout as sleep } from "node:timers/promises";
import { loadPiSyncModule } from "./pi-sync.js";

// The page asks again while a machine is still checking, so one that is slow or gone must not hold up the rest.
const MACHINE_WAIT_MS = 4_000;

/** The newest working report of each account. A report without an account key cannot be told apart from its provider's others. */
export function mergeProviders(reports) {
  const rows = new Map();
  for (const provider of reports.flatMap(report => report.providers || [])) {
    const same = [...rows].find(([, row]) => row.id === provider.id && (row.accountKey === provider.accountKey || !row.accountKey || !provider.accountKey));
    const better = !same || (!!same[1].error && !provider.error)
      || (!same[1].error === !provider.error && String(provider.updatedAt || "") > String(same[1].updatedAt || ""));
    if (better) rows.set(same?.[0] ?? `${provider.id}:${provider.accountKey || ""}`, { ...provider, accountKey: provider.accountKey || same?.[1].accountKey });
  }
  return [...rows.values()];
}

export function createUsage({ sup, remoteSessions, own, machineWaitMs = MACHINE_WAIT_MS }) {
  let mine = own ? Promise.resolve(own) : null;
  const local = async refresh => {
    mine ||= loadPiSyncModule().then(({ MachineUsage }) => new MachineUsage({
      token: async id => (await (await sup._modelRuntime?.())?.getAuth(id))?.auth.apiKey,
    }));
    mine.catch(() => { mine = null; });
    return (await (await mine).report(refresh)).body;
  };
  const machine = (id, refresh) => Promise.race([
    remoteSessions.message(id, { op: "usage", refresh }).then(({ status, body }) => status === 200 ? body : null),
    sleep(machineWaitMs, { state: "checking" }),
  ]);
  return async (refresh = false) => {
    const onePerMachine = new Map((remoteSessions?.list() || []).map(session => [session.device, session.id]));
    const reports = (await Promise.all([local(refresh), ...[...onePerMachine.values()].map(id => machine(id, refresh))]
      .map(report => report.catch(() => null)))).filter(Boolean);
    return {
      state: reports.some(report => report.state === "checking") ? "checking" : "ready",
      installed: reports.some(report => report.installed || report.state === "checking"),
      providers: mergeProviders(reports),
    };
  };
}

export function registerUsageRoute(api, usage) {
  api.get("/usage", async c => c.json(await usage(c.req.query("refresh") === "1")));
}
