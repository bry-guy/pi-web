// Built-in virtual models (tier/main, tier/advisor, tier/subagent, tier/notary) for pi-web workers and OpenShell
// sandboxes. Shares tier order and error classification with workspaced/consolidate-tiers.js so prime turns and
// memory consolidation fail over across subscriptions the same way.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import {
  CONSOLIDATE_TIERS,
  TIER_ADJUSTABLE,
  TIER_THINKING,
  classifyProviderError,
  withHostPreference,
} from "../../workspaced/consolidate-tiers.js";

const LADDER_HOURS = [1, 5, 24, 72, 168];
const STRIKE_MEMORY_MS = 24 * 3_600_000;
const RECHECK_MS = 3_600_000;
const HOOK = Symbol.for("pi.model-cooldown");

const cooldownPath = (env = process.env) => path.join(env.PI_CODING_AGENT_DIR || path.join(homedir(), ".pi/agent"), "model-tiers-cooldown.json");
const keyOf = m => `${m.provider}/${m.id ?? m.model}`;
const providerKey = key => `${key.split("/")[0]}/*`;
const isTierModel = key => Object.values(CONSOLIDATE_TIERS).some(list => list.some(c => `${c.provider}/${c.model}` === key));

function readCooldowns(file) {
  let raw = {};
  try { raw = JSON.parse(readFileSync(file, "utf8")); } catch { /* missing or unreadable */ }
  const out = {};
  for (const [k, v] of Object.entries(raw || {})) {
    if (typeof v === "number") out[k] = { until: v, strikes: 1 };
    else if (v && typeof v === "object" && typeof v.until === "number") out[k] = v;
  }
  return out;
}

function writeCooldowns(file, all, now = Date.now()) {
  for (const [k, v] of Object.entries(all)) {
    if (v.until + STRIKE_MEMORY_MS < now) delete all[k];
  }
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(all, null, 1));
  renameSync(tmp, file);
}

const coolingUntil = (all, key) => Math.max(all[key]?.until ?? 0, all[providerKey(key)]?.until ?? 0);

function recordFailure(file, key, error = "", { anyError = false, now = Date.now() } = {}) {
  const cls = classifyProviderError(error, 0, now);
  if (!cls.failover && !anyError) return null;
  const all = readCooldowns(file);
  const target = cls.providerWide ? providerKey(key) : key;
  const prev = all[target];
  const strikes = prev && prev.until + STRIKE_MEMORY_MS > now ? prev.strikes + 1 : 1;
  let until = cls.resetAt ? cls.resetAt + 30_000 : undefined;
  if (!until) {
    if (cls.kind === "auth" || cls.kind === "gone") until = now + RECHECK_MS;
    else if (cls.kind === "allowance") until = now + LADDER_HOURS[Math.min(strikes, LADDER_HOURS.length) - 1] * 3_600_000;
    else until = now + (cls.kind === "rate_limit" ? 5 : 2) * 60_000;
  }
  if (prev && prev.until > until) until = prev.until;
  all[target] = { until, strikes, reason: String(error || "").slice(0, 200) };
  writeCooldowns(file, all, now);
  return { key: target, until, strikes };
}

function recordSuccess(file, key, now = Date.now()) {
  const all = readCooldowns(file);
  if (!all[key] && !all[providerKey(key)]) return;
  delete all[key];
  delete all[providerKey(key)];
  writeCooldowns(file, all, now);
}

function statusOf(order, registry, cooldowns, now = Date.now()) {
  return order.map(({ provider, model }) => {
    const key = `${provider}/${model}`;
    const found = registry?.find?.(provider, model);
    if (!found) return { key, state: "unavailable" };
    if (registry.hasConfiguredAuth?.(found) === false) return { key, state: "unavailable" };
    // pi-antigravity-bridge registers apiKey: "not-used", so check agy's actual sign-in state when known.
    if (provider === "antigravity" && globalThis.__piWebAgySignIn?.signedIn === false) return { key, state: "unavailable" };
    const until = coolingUntil(cooldowns, key);
    if (until <= now) return { key, model: found, state: "ready" };
    return { key, model: found, state: "cooling", until };
  });
}

const pick = statuses => {
  const usable = statuses.filter(s => s.state !== "unavailable");
  return usable.find(s => s.state === "ready") ?? usable.sort((a, b) => (a.until ?? 0) - (b.until ?? 0))[0];
};

export default function modelTiersExtension(pi) {
  const file = () => cooldownPath();

  Reflect.set(globalThis, HOOK, {
    reportFailure: (provider, model, errorMessage = "") => {
      const key = `${provider}/${model}`;
      if (isTierModel(key)) recordFailure(file(), key, errorMessage);
    },
    reportSuccess: (provider, model) => recordSuccess(file(), `${provider}/${model}`),
    isCooling: (provider, model) => coolingUntil(readCooldowns(file()), `${provider}/${model}`) > Date.now(),
  });

  // Pi looks a routed model up again, so a host preference set in route() would be lost; it is added on the way out.
  const completions = openAICompletionsApi();
  pi.registerProvider("openrouter", {
    api: "openai-completions",
    streamSimple: (model, context, options) => completions.streamSimple(withHostPreference(model), context, options),
  });

  for (const [id, order] of Object.entries(CONSOLIDATE_TIERS)) {
    const adjustable = TIER_ADJUSTABLE[id];
    const defaultLevel = TIER_THINKING[id] || "medium";
    pi.registerVirtualModel({
      provider: "tier",
      id,
      name: `tier ${id}`,
      contextWindow: id === "main" ? 1_000_000 : 272_000,
      ...(adjustable ? { thinkingLevels: adjustable } : {}),
      route(request, ctx) {
        const cooldownFile = file();
        if (request.reason === "retry" && request.failed && coolingUntil(readCooldowns(cooldownFile), keyOf(request.failed.model)) <= Date.now()) {
          recordFailure(cooldownFile, keyOf(request.failed.model), request.failed.message?.errorMessage ?? "", { anyError: true });
        }
        const statuses = statusOf(order, ctx?.modelRegistry, readCooldowns(cooldownFile));
        if (!statuses.some(s => s.state !== "unavailable")) throw new Error(`tier/${id}: none of its models are available`);
        const previous = request.reason === "continuation" && request.previous
          && statuses.find(s => s.state === "ready" && s.key === keyOf(request.previous.model));
        const chosen = previous || pick(statuses);
        return { model: chosen.model, thinkingLevel: adjustable ? request.thinkingLevel : defaultLevel };
      },
    });
  }

  // Pi does not retry used-up quotas or lost logins on its own. Record the failure, then reword the error as
  // temporary so Pi retries the message and route() selects the next available model in the tier.
  pi.on("message_end", (event, ctx) => {
    const m = event.message;
    if (m?.role !== "assistant") return;
    const key = `${m.provider}/${m.model}`;
    if (!isTierModel(key)) return;
    const cooldownFile = file();
    if (m.stopReason !== "error") {
      if (m.stopReason !== "aborted") recordSuccess(cooldownFile, key);
      return;
    }
    const lockout = recordFailure(cooldownFile, key, m.errorMessage ?? "");
    if (!lockout || ctx?.model?.provider !== "tier" || !CONSOLIDATE_TIERS[ctx.model.id]) return;
    const next = pick(statusOf(CONSOLIDATE_TIERS[ctx.model.id], ctx.modelRegistry, readCooldowns(cooldownFile)));
    if (next?.state !== "ready" || next.key === key) return;
    return { message: { ...m, errorMessage: `${key}: ${m.errorMessage || "failed"}. Provider temporarily unavailable; trying ${next.key}.` } };
  });
}
