// Signs a machine's own agy in to Google through one of its live sessions (pi-sync's agy_* ops). The machine keeps the
// login; web only carries the URL one way and the code the other.
import { setTimeout as sleep } from "node:timers/promises";

const failed = message => Object.assign(new Error(message), { code: "machine_login_failed" });
const upgrade = device => `Signing in from here needs a newer pi-sync on ${device}: run pi update there, then /reload in a session once.`;

async function ask(remoteSessions, sessionId, device, payload) {
  const { status, body } = await remoteSessions.message(sessionId, payload).catch(() => ({ status: 504, body: null }));
  if (status === 200) return body || {};
  throw failed(body?.error === "empty_message" ? upgrade(device) : body?.message || `${device} did not answer.`);
}

function sessionOn(remoteSessions, device) {
  const session = remoteSessions.list().find(item => item.device === device);
  if (!session) throw failed(`Open a pi session on ${device} first: sign-in runs through it.`);
  return session.id;
}

export async function agyStatus(remoteSessions, device) {
  const { installed, signedIn, account } = await ask(remoteSessions, sessionOn(remoteSessions, device), device, { op: "agy_status" });
  return { installed: !!installed, signedIn: !!signedIn, account: account || null };
}

/** An AuthFlow login: shows the machine's URL, passes the code back, waits for agy to accept it. */
export async function agyLogin(remoteSessions, device, interaction, { pollMs = 1_000, checkMs = 60_000 } = {}) {
  const sessionId = sessionOn(remoteSessions, device);
  const { loginId, url } = await ask(remoteSessions, sessionId, device, { op: "agy_login" });
  let settled = false;
  try {
    interaction.notify({ type: "auth_url", url, instructions: `Sign in to Google for Antigravity on ${device}, then paste the authorization code below.` });
    const code = await interaction.prompt({ type: "manual_code", message: "Paste the authorization code (or full callback URL)", placeholder: "authorization code", signal: interaction.signal });
    await ask(remoteSessions, sessionId, device, { op: "agy_code", loginId, code });
    const deadline = Date.now() + checkMs;
    while (Date.now() < deadline) {
      const { state } = await ask(remoteSessions, sessionId, device, { op: "agy_login_state", loginId });
      if (state !== "checking") {
        settled = true;
        if (state === "complete") return;
        throw failed(`${device} did not accept that code. Try again.`);
      }
      await sleep(pollMs, undefined, { signal: interaction.signal });
    }
    throw failed(`${device} did not finish signing in. Try again.`);
  } finally {
    if (!settled) await remoteSessions.message(sessionId, { op: "agy_cancel", loginId }).catch(() => {});
  }
}

export function registerMachineLoginRoutes(api, remoteSessions, authFlows) {
  api.get("/machines/:device/sign-ins", async c => {
    try {
      return c.json({ antigravity: await agyStatus(remoteSessions, c.req.param("device")) });
    } catch (e) {
      if (e.code === "machine_login_failed") return c.json({ error: e.code, message: e.message }, 409);
      throw e;
    }
  });
  // The flow is then read, answered and cancelled through /auth-flows like a provider login.
  api.post("/machines/:device/sign-ins/antigravity", c => {
    try {
      const flow = authFlows.startWith("antigravity", "oauth", interaction => agyLogin(remoteSessions, c.req.param("device"), interaction));
      return c.json({ flow: flow.view() }, 202);
    } catch (e) {
      if (e.code === "auth_flow_active") return c.json({ error: e.code, message: "Another sign-in is under way. Finish or cancel it first." }, 409);
      throw e;
    }
  });
}
