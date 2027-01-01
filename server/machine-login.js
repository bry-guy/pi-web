import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const failed = message => Object.assign(new Error(message), { code: "machine_login_failed" });
const upgrade = device => `Signing in from here needs a newer pi-sync on ${device}: run pi update there, then /reload in a session once.`;

const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CODEX = "openai-codex";
const CODEX_DEVICE_URL = "https://auth.openai.com/codex/device";
const DEFAULT_MACHINE_PROVIDERS = [
  {
    id: "google-ai-ultra",
    name: "Google AI Ultra",
    configured: false,
    sourceLabel: null,
    authMethods: [{ id: "oauth", label: "Google AI Ultra", subscription: true }],
  },
  {
    id: "antigravity",
    name: "Antigravity",
    configured: false,
    sourceLabel: null,
    authMethods: [{ id: "oauth", label: "Antigravity (Google)", subscription: true }],
  },
  {
    id: "anthropic",
    name: "Anthropic",
    configured: false,
    sourceLabel: null,
    authMethods: [
      { id: "oauth", label: "Anthropic (Claude Pro/Max)", subscription: true },
      { id: "api_key", label: "Anthropic API key", subscription: false },
    ],
  },
  {
    id: "openai-codex",
    name: "ChatGPT Codex",
    configured: false,
    sourceLabel: null,
    authMethods: [{ id: "oauth", label: "ChatGPT Codex", subscription: true }],
  },
  {
    id: "openai",
    name: "OpenAI",
    configured: false,
    sourceLabel: null,
    authMethods: [{ id: "api_key", label: "OpenAI API key", subscription: false }],
  },
];

function safeHttpUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function hasControlChar(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function sanitizeMachineNotification(raw, providerId) {
  if (!raw || typeof raw !== "object" || typeof raw.type !== "string") return null;
  if (raw.type === "auth_url") {
    const url = safeHttpUrl(raw.url);
    if (!url) return null;
    return {
      type: "auth_url",
      url,
      instructions: typeof raw.instructions === "string" && raw.instructions.trim()
        ? raw.instructions.slice(0, 600)
        : "Complete authentication in your browser.",
    };
  }
  if (raw.type === "device_code") {
    const verificationUri = safeHttpUrl(raw.verificationUri);
    const userCode = typeof raw.userCode === "string" ? raw.userCode.trim() : "";
    if (!verificationUri || !userCode || userCode.length > 64 || /\s/.test(userCode) || hasControlChar(userCode)) return null;
    if (providerId === CODEX && (verificationUri !== CODEX_DEVICE_URL || !/^[A-Z0-9]{4,6}-[A-Z0-9]{4,6}$/.test(userCode))) {
      return null;
    }
    return { type: "device_code", verificationUri, userCode };
  }
  if (raw.type === "info" || raw.type === "progress") {
    if (typeof raw.message !== "string" || !raw.message.trim()) return null;
    const links = raw.type === "info" && Array.isArray(raw.links)
      ? raw.links.slice(0, 5).flatMap(link => {
        const url = safeHttpUrl(link?.url);
        return url ? [{ url, label: String(link?.label || "Open link").slice(0, 100) }] : [];
      })
      : [];
    return { type: raw.type, message: raw.message.slice(0, 600), ...(links.length ? { links } : {}) };
  }
  return null;
}

function sanitizeMachinePrompt(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !raw.id) return null;
  if (!["text", "secret", "select", "manual_code"].includes(raw.type)) return null;
  const prompt = {
    id: raw.id.slice(0, 64),
    type: raw.type,
    message: String(raw.message || "").slice(0, 600),
  };
  if (raw.type !== "select" && typeof raw.placeholder === "string" && raw.placeholder) {
    prompt.placeholder = raw.placeholder.slice(0, 300);
  }
  if (raw.type === "select") {
    if (!Array.isArray(raw.options) || !raw.options.length) return null;
    prompt.options = raw.options.slice(0, 20).map(option => ({
      id: String(option?.id || "").slice(0, 120),
      label: String(option?.label || option?.id || "").slice(0, 200),
      ...(option?.description ? { description: String(option.description).slice(0, 300) } : {}),
    }));
  }
  return prompt;
}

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

async function runAgyLogin(remoteSessions, sessionId, device, interaction, { pollMs = 1_000, checkMs = 60_000, stillConnected = null } = {}) {
  const verifyConnected = () => {
    if (stillConnected && !stillConnected()) throw providerLoginError(device, "login_host_changed", "antigravity");
  };
  verifyConnected();
  const { loginId, url } = await ask(remoteSessions, sessionId, device, { op: "agy_login" });
  let settled = false;
  try {
    interaction.notify({ type: "auth_url", url, instructions: `Sign in to Google for Antigravity on ${device}, then paste the authorization code below.` });
    const code = await interaction.prompt({ type: "manual_code", message: "Paste the authorization code (or full callback URL)", placeholder: "authorization code", signal: interaction.signal });
    verifyConnected();
    await ask(remoteSessions, sessionId, device, { op: "agy_code", loginId, code });
    const deadline = Date.now() + checkMs;
    while (Date.now() < deadline) {
      verifyConnected();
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
    if (!settled && (!stillConnected || stillConnected())) {
      await remoteSessions.message(sessionId, { op: "agy_cancel", loginId }).catch(() => {});
    }
  }
}

export async function agyLogin(remoteSessions, device, interaction, opts = {}) {
  const sessionId = sessionOn(remoteSessions, device);
  return runAgyLogin(remoteSessions, sessionId, device, interaction, opts);
}

function providerDisplayName(providerId) {
  const known = DEFAULT_MACHINE_PROVIDERS.find(item => item.id === providerId);
  return known ? known.name : providerId;
}

function providerLoginError(device, code, providerId = CODEX) {
  const name = providerDisplayName(providerId);
  switch (code) {
    case "empty_message": return failed(upgrade(device));
    case "unsupported_provider":
      return failed(providerId !== CODEX
        ? upgrade(device)
        : `This Pi on ${device} does not support signing in to ${name}.`);
    case "unsupported_auth_type": return failed(`${name} does not support that sign-in method on ${device}.`);
    case "login_active": return failed(`Another sign-in is already under way in this session on ${device}.`);
    case "session_busy": return failed(`Wait for the current response on ${device} to finish, then try again.`);
    case "login_unsupported":
      return failed(providerId === CODEX
        ? `This Pi on ${device} does not support the expected Codex device-code login. Update Pi and try again.`
        : `This Pi on ${device} could not run ${name} sign-in. Update Pi and try again.`);
    case "login_expired": return failed(`The sign-in on ${device} expired. Try again.`);
    case "login_failed":
      return failed(providerId === CODEX
        ? `ChatGPT Codex sign-in on ${device} did not complete. Check that device-code authentication is enabled in ChatGPT Settings → Security, then try again.`
        : `${name} sign-in on ${device} did not complete. Try again.`);
    case "host_offline":
    case "login_host_changed":
    case "login_not_found":
    case "cancelled": return failed(`The sign-in session on ${device} disconnected or closed. Run /login again in a live session.`);
    default: return failed(`${device} did not answer the sign-in request. Try again.`);
  }
}

export async function machineProviderLogin(remoteSessions, target, interaction, { pollMs = 1_000 } = {}) {
  const { id, device, hostId, providerId = CODEX, authType = "oauth" } = target;
  const stillConnected = () => remoteSessions.owns(id) && remoteSessions.get(id)?.hostId === hostId;
  if (providerId === "antigravity") {
    return runAgyLogin(remoteSessions, id, device, interaction, { pollMs, stillConnected });
  }
  const { signal, notify, prompt } = interaction;
  const loginId = randomUUID();
  const send = (op, extra = {}) => remoteSessions.message(id, {
    op,
    loginId,
    loginHostId: hostId,
    ...extra,
  });
  const askProvider = async (op, extra = {}) => {
    signal.throwIfAborted();
    if (!stillConnected()) throw providerLoginError(device, "login_host_changed", providerId);
    const { status, body } = await send(op, extra).catch(() => ({}));
    signal.throwIfAborted();
    if (!stillConnected()) throw providerLoginError(device, "login_host_changed", providerId);
    if (status !== 200) throw providerLoginError(device, body?.error, providerId);
    return body;
  };
  let cancelRequest;
  const cancel = () => {
    if (stillConnected()) cancelRequest ??= send("provider_login_cancel").catch(() => {});
  };
  let settled = false;
  let activePrompt = null;
  let promptError = null;
  const clearPrompt = () => {
    if (!activePrompt) return;
    activePrompt.controller.abort();
    activePrompt = null;
  };
  const forwardState = result => {
    const primary = sanitizeMachineNotification(result?.notification, providerId);
    if (primary) {
      notify(primary);
    } else if (result?.deviceCode) {
      const { verificationUri, userCode } = result.deviceCode;
      const legacy = sanitizeMachineNotification({ type: "device_code", verificationUri, userCode }, providerId);
      if (legacy) notify(legacy);
    }
    if (Array.isArray(result?.notices)) {
      for (const item of result.notices) {
        const sanitized = sanitizeMachineNotification(item, providerId);
        if (sanitized && (sanitized.type === "info" || sanitized.type === "progress")) notify(sanitized);
      }
    }
    const nextPrompt = sanitizeMachinePrompt(result?.prompt);
    if (!nextPrompt) {
      clearPrompt();
      return;
    }
    if (activePrompt?.id === nextPrompt.id) return;
    clearPrompt();
    const controller = new AbortController();
    const promptId = nextPrompt.id;
    const entry = { id: promptId, controller };
    activePrompt = entry;
    const promptSignal = AbortSignal.any([signal, controller.signal]);
    void Promise.resolve(prompt({ ...nextPrompt, signal: promptSignal }))
      .then(async value => {
        if (activePrompt !== entry || signal.aborted) return;
        activePrompt = null;
        await askProvider("provider_login_input", { promptId, value: String(value ?? "") });
      })
      .catch(err => {
        if (activePrompt === entry) activePrompt = null;
        if (err?.name === "AbortError" || signal.aborted || controller.signal.aborted) return;
        promptError ??= err;
      });
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const startExtra = { providerId, ...(authType && authType !== "oauth" ? { authType } : {}) };
    let result = await askProvider("provider_login_start", startExtra);
    while (result?.state === "pending") {
      if (promptError) throw promptError;
      forwardState(result);
      await sleep(pollMs, undefined, { signal });
      if (promptError) throw promptError;
      result = await askProvider("provider_login_state");
    }
    if (promptError) throw promptError;
    settled = ["complete", "error", "cancelled"].includes(result?.state);
    if (result?.state !== "complete") {
      throw providerLoginError(device, result?.state === "cancelled" ? "cancelled" : result?.error, providerId);
    }
  } finally {
    clearPrompt();
    signal.removeEventListener("abort", cancel);
    if (!settled) cancel();
    await cancelRequest;
  }
}

async function listMachineProviders(remoteSessions, id) {
  const reply = await remoteSessions.message(id, { op: "provider_login_providers" }).catch(() => null);
  if (reply?.status === 200 && Array.isArray(reply.body?.providers)) {
    const providers = reply.body.providers
      .filter(p => p && typeof p.id === "string" && PROVIDER_ID_RE.test(p.id) && Array.isArray(p.authMethods) && p.authMethods.length > 0)
      .map(p => ({
        id: p.id,
        name: String(p.name || p.id).slice(0, 120),
        configured: !!p.configured,
        sourceLabel: typeof p.sourceLabel === "string" ? p.sourceLabel.slice(0, 120) : null,
        authMethods: p.authMethods
          .filter(m => m && (m.id === "oauth" || m.id === "api_key"))
          .map(m => ({ id: m.id, label: String(m.label || m.id).slice(0, 120), subscription: !!m.subscription })),
        ...(typeof p.installed === "boolean" ? { installed: p.installed } : {}),
      }))
      .filter(p => p.authMethods.length > 0);
    if (providers.length) return { providers, source: "machine" };
  }
  const providers = DEFAULT_MACHINE_PROVIDERS.map(p => ({ ...p, authMethods: p.authMethods.map(m => ({ ...m })) }));
  const agyReply = await remoteSessions.message(id, { op: "agy_status" }).catch(() => null);
  if (agyReply?.status === 200 && agyReply.body) {
    const agy = providers.find(p => p.id === "antigravity");
    if (agy) {
      agy.configured = !!agyReply.body.signedIn;
      agy.sourceLabel = agyReply.body.signedIn ? (agyReply.body.account || "Google OAuth") : null;
      agy.installed = !!agyReply.body.installed;
    }
  }
  return { providers, source: "default" };
}

export function registerMachineLoginRoutes(api, remoteSessions, authFlows) {
  api.get("/sessions/:id/provider-login/providers", async c => {
    c.header("Cache-Control", "no-store");
    const id = c.req.param("id");
    const session = remoteSessions.get(id);
    if (!session || !remoteSessions.owns(id)) {
      const error = providerLoginError(session?.device || "the device", "host_offline");
      return c.json({ error: "host_offline", message: error.message }, 503);
    }
    return c.json(await listMachineProviders(remoteSessions, id));
  });

  api.post("/sessions/:id/provider-login", async c => {
    c.header("Cache-Control", "no-store");
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => null);
    const providerId = typeof body?.providerId === "string" ? body.providerId.trim() : "";
    if (!providerId || !PROVIDER_ID_RE.test(providerId)) return c.json({ error: "unsupported_provider" }, 400);
    const authType = body?.authType === undefined ? "oauth" : body.authType;
    if (authType !== "oauth" && authType !== "api_key") return c.json({ error: "unsupported_auth_type" }, 400);
    if (providerId === "antigravity" && authType !== "oauth") return c.json({ error: "unsupported_auth_type" }, 400);
    const session = remoteSessions.get(id);
    if (!session || !remoteSessions.owns(id)) {
      const error = providerLoginError(session?.device || "the device", "host_offline", providerId);
      return c.json({ error: "host_offline", message: error.message }, 503);
    }
    const { device, hostId } = session;
    if (!hostId || body.hostId !== hostId || body.device !== device) {
      const error = providerLoginError(device, "login_host_changed", providerId);
      return c.json({ error: "login_host_changed", message: error.message }, 409);
    }
    try {
      const flow = authFlows.startWith(
        providerId,
        authType,
        interaction => machineProviderLogin(remoteSessions, { id, device, hostId, providerId, authType }, interaction),
        id,
      );
      return c.json({ flow: flow.view() }, 202);
    } catch (e) {
      if (e.code === "auth_flow_active") return c.json({ error: e.code, message: providerLoginError(device, "login_active", providerId).message }, 409);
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
