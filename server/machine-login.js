// Signs a machine's own agy in to Google through one of its live sessions (pi-sync's agy_* ops). The machine keeps the
// login; web only carries the URL one way and the code the other.
import { randomUUID } from "node:crypto";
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

const CODEX = "openai-codex";
const CODEX_DEVICE_URL = "https://auth.openai.com/codex/device";

function providerLoginError(device, code) {
  switch (code) {
    case "empty_message": return failed(upgrade(device));
    case "login_active": return failed(`Another sign-in is already under way in this session on ${device}.`);
    case "session_busy": return failed(`Wait for the current response on ${device} to finish, then try again.`);
    case "login_unsupported": return failed(`This Pi on ${device} does not support the expected Codex device-code login. Update Pi and try again.`);
    case "login_expired": return failed(`The sign-in on ${device} expired. Try again.`);
    case "login_failed": return failed(`ChatGPT Codex sign-in on ${device} did not complete. Check that device-code authentication is enabled in ChatGPT Settings → Security, then try again.`);
    case "host_offline":
    case "login_host_changed":
    case "login_not_found":
    case "cancelled": return failed(`The sign-in session on ${device} disconnected or closed. Run /login again in a live session.`);
    default: return failed(`${device} did not answer the sign-in request. Try again.`);
  }
}

export async function machineProviderLogin(remoteSessions, target, interaction, { pollMs = 1_000 } = {}) {
  const { id, device, hostId } = target;
  const { signal, notify } = interaction;
  const loginId = randomUUID();
  const send = op => remoteSessions.message(id, { op, loginId, loginHostId: hostId, ...(op === "provider_login_start" ? { providerId: CODEX } : {}) });
  const stillConnected = () => remoteSessions.owns(id) && remoteSessions.get(id)?.hostId === hostId;
  const askProvider = async op => {
    signal.throwIfAborted();
    if (!stillConnected()) throw providerLoginError(device, "login_host_changed");
    const { status, body } = await send(op).catch(() => ({}));
    signal.throwIfAborted();
    if (!stillConnected()) throw providerLoginError(device, "login_host_changed");
    if (status !== 200) throw providerLoginError(device, body?.error);
    return body;
  };
  let cancelRequest;
  const cancel = () => {
    if (stillConnected()) cancelRequest ??= send("provider_login_cancel").catch(() => {});
  };
  let settled = false;
  signal.addEventListener("abort", cancel, { once: true });
  try {
    let result = await askProvider("provider_login_start");
    while (result?.state === "pending") {
      const { verificationUri, userCode } = result.deviceCode || {};
      if (verificationUri === CODEX_DEVICE_URL && typeof userCode === "string" && /^[A-Z0-9]{4,6}-[A-Z0-9]{4,6}$/.test(userCode)) {
        notify({ type: "device_code", verificationUri: CODEX_DEVICE_URL, userCode });
      }
      await sleep(pollMs, undefined, { signal });
      result = await askProvider("provider_login_state");
    }
    settled = ["complete", "error", "cancelled"].includes(result?.state);
    if (result?.state !== "complete") throw providerLoginError(device, result?.state === "cancelled" ? "cancelled" : result?.error);
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!settled) cancel();
    await cancelRequest;
  }
}

export function registerMachineLoginRoutes(api, remoteSessions, authFlows) {
  api.post("/sessions/:id/provider-login", async c => {
    c.header("Cache-Control", "no-store");
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => null);
    if (body?.providerId !== CODEX) return c.json({ error: "unsupported_provider" }, 400);
    const session = remoteSessions.get(id);
    if (!session || !remoteSessions.owns(id)) {
      const error = providerLoginError(session?.device || "the device", "host_offline");
      return c.json({ error: "host_offline", message: error.message }, 503);
    }
    const { device, hostId } = session;
    if (!hostId || body.hostId !== hostId || body.device !== device) {
      const error = providerLoginError(device, "login_host_changed");
      return c.json({ error: "login_host_changed", message: error.message }, 409);
    }
    try {
      const flow = authFlows.startWith(CODEX, "oauth", interaction => machineProviderLogin(remoteSessions, { id, device, hostId }, interaction), id);
      return c.json({ flow: flow.view() }, 202);
    } catch (e) {
      if (e.code === "auth_flow_active") return c.json({ error: e.code, message: providerLoginError(device, "login_active").message }, 409);
      throw e;
    }
  });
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
