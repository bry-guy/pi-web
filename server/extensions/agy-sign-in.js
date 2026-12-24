// Loaded by supervisor/real.js only when the worker uses @estebanforge/pi-antigravity-bridge. agy signs in to Google
// by printing a URL and reading the pasted code (`agy acp --login`). Before the first Antigravity turn this checks the
// sign-in and, when it is missing, relays that URL and code through the chat's dialogs.
import { spawn } from "node:child_process";

// Whitespace after the URL: output arrives in chunks, and a chunk may end inside it.
const URL_PATTERN = /https:\/\/accounts\.google\.com\/\S+(?=\s)/;
// CSI, OSC, charset and two-byte escapes; agy's terminal UI draws its menu with them.
const ANSI_PATTERN = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[0-_]/g;
const SIGN_IN_REQUIRED = /authenticat|sign[ -]?in|log[ -]?in/i;
const SIGNED_IN_AS = /signed in as\s+([^\s(]+)/i;

export const stripAnsi = text => String(text).replace(ANSI_PATTERN, "");
const tail = text => stripAnsi(text).replace(/\s+/g, " ").trim().slice(-300);

/** Checks `agy login --status`. Returns { installed, signedIn, account }. */
export function checkAuthStatus({ bin = process.env.AGY_BIN || "agy", timeoutMs = 15_000 } = {}) {
  return new Promise(resolve => {
    let output = "";
    let child;
    try { child = spawn(bin, ["login", "--status"], { stdio: ["ignore", "pipe", "pipe"] }); }
    catch { return resolve({ installed: false, signedIn: false, account: null }); }
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    timer.unref?.();
    const append = chunk => { output = (output + chunk).slice(-8_000); };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.on("error", error => {
      clearTimeout(timer);
      resolve({ installed: error.code !== "ENOENT", signedIn: false, account: null });
    });
    child.on("close", code => {
      clearTimeout(timer);
      const text = stripAnsi(output).trim();
      if (code === 0) {
        const account = text.match(SIGNED_IN_AS)?.[1] || null;
        return resolve({ installed: true, signedIn: true, account });
      }
      resolve({ installed: true, signedIn: false, account: null });
    });
  });
}

/**
 * Runs `agy login --no-browser` bridged through an AuthFlow interaction (`notify` + `prompt`).
 * Resolves on successful login; rejects with `auth_flow_cancelled` or an Error on failure.
 */
export function loginWithInteraction(interaction, {
  bin = process.env.AGY_BIN || "agy",
  timeoutMs = 10 * 60_000,
  promptMs = 60_000,
} = {}) {
  return new Promise((resolve, reject) => {
    const signal = interaction?.signal;
    const cancelled = () => Object.assign(new Error("auth_flow_cancelled"), { code: "auth_flow_cancelled" });
    if (signal?.aborted) return reject(cancelled());
    let child;
    try { child = spawn(bin, ["login", "--no-browser"], { stdio: ["pipe", "pipe", "pipe"], detached: true }); }
    catch (error) { return reject(new Error(`Could not start agy for sign-in: ${error.message}`)); }
    let output = "";
    let asked = false;
    let codeSent = false;
    let done = false;
    const timers = [];
    const later = (ms, fn) => { const timer = setTimeout(fn, ms); timer.unref?.(); timers.push(timer); };
    const stop = () => {
      try { process.kill(-child.pid, "SIGTERM"); } catch { /* already gone */ }
    };
    const cleanup = () => {
      for (const timer of timers) clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      stop();
    };
    const succeed = () => {
      if (done) return;
      done = true;
      cleanup();
      resolve();
    };
    const fail = error => {
      if (done) return;
      done = true;
      cleanup();
      reject(error);
    };
    const onAbort = () => fail(cancelled());
    signal?.addEventListener?.("abort", onAbort, { once: true });
    const onOutput = chunk => {
      output = (output + chunk).slice(-64_000);
      if (done || asked) return;
      const text = stripAnsi(output);
      const url = text.match(URL_PATTERN)?.[0];
      if (!url) return;
      asked = true;
      interaction.notify?.({
        type: "auth_url",
        url,
        instructions: "Sign in to Google for Antigravity, then paste the authorization code or callback URL below.",
      });
      Promise.resolve(interaction.prompt({
        type: "manual_code",
        message: "Paste the authorization code (or full callback URL)",
        placeholder: "authorization code",
        signal,
      })).then(code => {
        if (done) return;
        const trimmed = String(code || "").trim();
        if (!trimmed) return fail(cancelled());
        codeSent = true;
        child.stdin.write(`${trimmed}\n`);
        child.stdin.end();
      }, error => fail(error?.code === "auth_flow_cancelled" || error?.name === "AbortError" ? cancelled() : error));
    };
    child.stdout.on("data", onOutput);
    child.stderr.on("data", onOutput);
    child.stdin.on("error", () => {});
    child.on("error", error => fail(new Error(`Could not start agy for sign-in: ${error.message}`)));
    child.on("close", code => {
      if (code === 0) return succeed();
      fail(new Error(`Antigravity sign-in did not complete. ${tail(output)}`.trim()));
    });
    later(promptMs, () => { if (!asked) fail(new Error(`agy did not offer a Google sign-in. ${tail(output)}`.trim())); });
    later(timeoutMs, () => { if (!codeSent) fail(Object.assign(new Error("auth_flow_timeout"), { code: "auth_flow_timeout" })); });
  });
}

/** Runs `agy logout` to clear saved Antigravity credentials. */
export function logout({ bin = process.env.AGY_BIN || "agy", timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    let output = "";
    let child;
    try { child = spawn(bin, ["logout"], { stdio: ["ignore", "pipe", "pipe"] }); }
    catch (error) { return reject(new Error(`Could not start agy logout: ${error.message}`)); }
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    timer.unref?.();
    const append = chunk => { output = (output + chunk).slice(-8_000); };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.on("error", error => { clearTimeout(timer); reject(new Error(`Could not start agy logout: ${error.message}`)); });
    child.on("close", code => {
      clearTimeout(timer);
      if (code === 0) return resolve();
      reject(new Error(`agy logout failed. ${tail(output)}`.trim()));
    });
  });
}

/** true when `agy models` lists models, false when agy wants a sign-in or fails, null when agy is not installed. */
export function checkSignedIn({ bin = process.env.AGY_BIN || "agy", timeoutMs = 30_000 } = {}) {
  return new Promise(resolve => {
    let output = "";
    let child;
    try { child = spawn(bin, ["models"], { stdio: ["ignore", "pipe", "pipe"] }); }
    catch { return resolve(null); }
    // `agy models` waits on a prompt or the network when it is not signed in.
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    const append = chunk => { output = (output + chunk).slice(-16_000); };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.on("error", error => { clearTimeout(timer); resolve(error.code === "ENOENT" ? null : false); });
    child.on("close", code => {
      clearTimeout(timer);
      const text = stripAnsi(output).trim();
      resolve(code === 0 && !!text && !SIGN_IN_REQUIRED.test(text));
    });
  });
}

/**
 * Runs `agy acp --login`, which needs no terminal (OpenShell sandboxes cannot open one): shows the URL, asks for the
 * code. agy may go on serving ACP after the code instead of exiting, so it gets settleMs to exit before it is stopped and the
 * sign-in checked with `agy models`. Resolves { ok, message }.
 */
export function signIn(ui, {
  bin = process.env.AGY_BIN || "agy",
  timeoutMs = 10 * 60_000,
  promptMs = 60_000,
  settleMs = 30_000,
  signal,
  check = () => checkSignedIn({ bin }),
} = {}) {
  return new Promise(resolve => {
    const child = spawn(bin, ["acp", "--login"], { stdio: ["pipe", "pipe", "pipe"], detached: true });
    let output = "";
    let asked = false;
    let codeSent = false;
    let done = false;
    const timers = [];
    const later = (ms, fn) => { const timer = setTimeout(fn, ms); timer.unref?.(); timers.push(timer); };
    const stop = () => {
      // agy leads its own process group (detached).
      try { process.kill(-child.pid, "SIGTERM"); } catch { /* already gone */ }
    };
    const finish = result => {
      if (done) return;
      done = true;
      for (const timer of timers) clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      stop();
      resolve(result);
    };
    const onAbort = () => finish({ ok: false, message: "Antigravity sign-in was cancelled." });
    if (signal?.aborted) return onAbort();
    signal?.addEventListener?.("abort", onAbort, { once: true });
    const verify = async () => {
      if (done) return;
      const ok = await check();
      finish(ok
        ? { ok: true, message: "Antigravity is signed in." }
        : { ok: false, message: `Antigravity sign-in did not complete. ${tail(output)}`.trim() });
    };
    const onOutput = chunk => {
      output = (output + chunk).slice(-64_000);
      if (done || asked) return;
      const text = stripAnsi(output);
      const url = text.match(URL_PATTERN)?.[0];
      if (!url) return;
      asked = true;
      ui.notify(`Sign in to Google for Antigravity: open ${url} and copy the authorization code it shows.`, "info");
      ui.input("Antigravity sign-in: paste the authorization code from Google", "authorization code", { timeout: timeoutMs, signal })
        .then(code => {
          if (done) return;
          if (!code?.trim()) return finish({ ok: false, message: "Antigravity sign-in was cancelled." });
          codeSent = true;
          child.stdin.write(`${code.trim()}\n`);
          later(settleMs, () => { stop(); });
        });
    };
    child.stdout.on("data", onOutput);
    child.stderr.on("data", onOutput);
    child.stdin.on("error", () => {});
    child.on("error", error => finish({ ok: false, message: `Could not start agy for sign-in: ${error.message}` }));
    child.on("close", () => {
      if (codeSent) return void verify();
      finish({ ok: false, message: `agy exited without a Google sign-in prompt. ${tail(output)}`.trim() });
    });
    later(promptMs, () => { if (!asked) finish({ ok: false, message: `agy did not offer a Google sign-in. ${tail(output)}`.trim() }); });
    later(timeoutMs, () => { if (!codeSent) finish({ ok: false, message: "Antigravity sign-in timed out." }); });
  });
}

export default function agySignIn(pi, { check = checkSignedIn, run = signIn } = {}) {
  pi.on("before_agent_start", async (_event, ctx) => {
    const model = ctx.model;
    if (model?.provider !== "antigravity" || model.api !== "agy-bridge" || !ctx.hasUI) return;
    // One check and one sign-in per process, shared by every session that starts a turn meanwhile.
    const state = globalThis.__piWebAgySignIn ||= { signedIn: false, pending: null };
    if (state.signedIn) return;
    state.pending ||= (async () => {
      const status = await check();
      if (status !== false) return status; // null: agy is missing, which the bridge reports itself
      const result = await run(ctx.ui, { signal: ctx.signal });
      ctx.ui.notify(result.message, result.ok ? "info" : "error");
      return result.ok;
    })().finally(() => { state.pending = null; });
    if (await state.pending === true) state.signedIn = true;
  });
}
