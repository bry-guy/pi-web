export const CONSOLIDATE_TIERS = {
  notary: [
    { provider: "google-ai-ultra", model: "gemini-helium" },
    { provider: "google-ai-ultra", model: "gemini-4-hydrogen" },
    { provider: "anthropic", model: "claude-haiku-5-5" },
    { provider: "anthropic", model: "claude-sonnet-5-5" },
  ],
  subagent: [
    { provider: "google-ai-ultra", model: "gemini-helium" },
    { provider: "google-ai-ultra", model: "gemini-4-hydrogen" },
    { provider: "anthropic", model: "claude-haiku-5-5" },
    { provider: "anthropic", model: "claude-sonnet-5-5" },
  ],
  main: [
    { provider: "google-ai-ultra", model: "gemini-4-neon" },
    { provider: "anthropic", model: "claude-opus-5-6" },
    { provider: "anthropic", model: "claude-sonnet-5-5" },
  ],
  advisor: [
    { provider: "google-ai-ultra", model: "gemini-4-carbon" },
    { provider: "anthropic", model: "claude-opus-5-6" },
  ],
};

const ALLOWANCE_RE = /allowance|quota|usage limit|limit reached|insufficient|billing|credits|credit balance|exhausted|out of (tokens|credits)|monthly|weekly|daily limit/i;
const RATE_LIMIT_RE = /\b429\b|rate.?limit/i;
const OVERLOAD_RE = /overloaded|\b529\b|\b50[023]\b/i;
const LOGGED_OUT_RE = /^\s*40[13]\b|\b40[13]\b|authentication|unauthori[sz]ed|oauth|invalid.?(api.?key|grant)|not configured|no api key/i;
const GONE_RE = /^\s*404\b|\b404\b|unknown model|model\b.{0,80}(not found|not supported|not available|no longer|deprecated|retired)/i;

const LADDER_HOURS = [1, 5, 24, 72, 168];
const STRIKE_MEMORY_MS = 24 * 3_600_000;
const RECHECK_MS = 3_600_000;
const MAX_RESET_MS = 40 * 24 * 3_600_000;
const UNIT_MS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };

export function parseTierName(modelName) {
  const raw = String(modelName || "").trim();
  if (!raw.toLowerCase().startsWith("tier/")) return null;
  const name = raw.slice(5).trim().toLowerCase();
  return name || null;
}

export function parseResetAt(text, now = Date.now()) {
  const src = String(text || "");
  const accept = at => (Number.isFinite(at) && at > now && at - now <= MAX_RESET_MS ? at : undefined);
  const relative = src.match(/(?:retry|try again|resets?|available again|wait)\s+(?:in|after)\s+((?:\d+(?:\.\d+)?\s*[a-z]+[\s,]*(?:and\s+)?)+)/i);
  if (relative) {
    let total = 0;
    for (const [, n, unit] of relative[1].matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/gi)) {
      const u = unit.toLowerCase();
      const ms = u.startsWith("ms") ? 1 : u.startsWith("mo") ? 0 : UNIT_MS[u[0]];
      if (ms) total += Number(n) * ms;
    }
    if (total > 0) return accept(now + total);
  }
  const after = src.match(/retry[- ]after["':\s]+(\d+)/i);
  if (after) return accept(now + Number(after[1]) * 1_000);
  const iso = src.match(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/);
  if (iso) return accept(Date.parse(iso[0]));
  const phrase = src.match(/(?:resets?|available|until)\s+(?:on|at)\s+([^.;\n()]+)/i);
  if (phrase) return accept(Date.parse(phrase[1].trim()));
  return undefined;
}

export function extractStatusCode(errorMessage, explicitStatus = 0) {
  if (Number.isInteger(explicitStatus) && explicitStatus > 0) return explicitStatus;
  const text = String(errorMessage || "");
  const answered = text.match(/answered\s+(\d{3})\b/i);
  if (answered) return Number(answered[1]);
  const bare = text.match(/\b(400|401|402|403|404|429|500|502|503|529)\b/);
  return bare ? Number(bare[1]) : 0;
}

export function classifyProviderError(errorMessage, explicitStatus = 0, now = Date.now()) {
  const text = String(errorMessage || "");
  const status = extractStatusCode(text, explicitStatus);
  const resetAt = parseResetAt(text, now);

  if (status === 401 || status === 403 || LOGGED_OUT_RE.test(text)) {
    return { failover: true, kind: "auth", providerWide: true, status, resetAt };
  }
  if (status === 404 || GONE_RE.test(text)) {
    return { failover: true, kind: "gone", providerWide: false, status, resetAt };
  }
  if (status === 402 || ALLOWANCE_RE.test(text)) {
    const providerWide = !/credits are required for this model/i.test(text);
    return { failover: true, kind: "allowance", providerWide, status, resetAt };
  }
  if (status === 429 || RATE_LIMIT_RE.test(text)) {
    return { failover: true, kind: "rate_limit", providerWide: false, status, resetAt };
  }
  if (status === 500 || status === 502 || status === 503 || status === 529 || OVERLOAD_RE.test(text)) {
    return { failover: true, kind: "overload", providerWide: false, status, resetAt };
  }
  return { failover: false, kind: "other", providerWide: false, status, resetAt: undefined };
}

export function createCooldownTracker({ now = Date.now } = {}) {
  const entries = new Map();

  const providerKey = provider => `${provider}/*`;
  const modelKey = (provider, model) => `${provider}/${model}`;

  function prune(ts) {
    for (const [k, v] of entries) {
      if (v.until + STRIKE_MEMORY_MS < ts) entries.delete(k);
    }
  }

  function coolingUntil(provider, model) {
    const ts = now();
    prune(ts);
    const m = entries.get(modelKey(provider, model))?.until ?? 0;
    const p = entries.get(providerKey(provider))?.until ?? 0;
    return Math.max(m, p);
  }

  function recordFailure(provider, model, errorMessage = "", explicitStatus = 0) {
    const ts = now();
    prune(ts);
    const cls = classifyProviderError(errorMessage, explicitStatus, ts);
    if (!cls.failover) return null;
    const key = cls.providerWide ? providerKey(provider) : modelKey(provider, model);
    const prev = entries.get(key);
    const strikes = prev && prev.until + STRIKE_MEMORY_MS >= ts ? prev.strikes + 1 : 1;
    let until = cls.resetAt;
    if (!until) {
      if (cls.kind === "allowance") {
        const hours = LADDER_HOURS[Math.min(strikes - 1, LADDER_HOURS.length - 1)];
        until = ts + hours * 3_600_000;
      } else if (cls.kind === "auth" || cls.kind === "gone") {
        until = ts + RECHECK_MS;
      } else if (cls.kind === "rate_limit") {
        until = ts + 5 * 60_000;
      } else {
        until = ts + 2 * 60_000;
      }
    }
    const next = { key, until, strikes, kind: cls.kind, reason: String(errorMessage || "").slice(0, 200) };
    entries.set(key, next);
    return next;
  }

  function recordSuccess(provider, model) {
    entries.delete(modelKey(provider, model));
    entries.delete(providerKey(provider));
  }

  function orderCandidates(candidates) {
    const ts = now();
    prune(ts);
    const active = [];
    const cooling = [];
    for (const candidate of candidates) {
      const until = coolingUntil(candidate.provider, candidate.model);
      if (until <= ts) active.push(candidate);
      else cooling.push({ candidate, until });
    }
    cooling.sort((a, b) => a.until - b.until);
    return [...active, ...cooling.map(x => x.candidate)];
  }

  return {
    coolingUntil,
    recordFailure,
    recordSuccess,
    orderCandidates,
    snapshot: () => Object.fromEntries(entries),
  };
}

export function resolveConsolidateCandidates({
  modelName = null,
  availableProviders = [],
  isValidNow = () => true,
  defaultsByProvider = {},
  cooldowns = null,
} = {}) {
  const available = [...new Set(availableProviders)];
  if (!available.length) return { isTier: false, tier: null, candidates: [] };

  const tierName = parseTierName(modelName);
  if (tierName) {
    const base = CONSOLIDATE_TIERS[tierName] || CONSOLIDATE_TIERS.notary;
    const filtered = base.filter(c => available.includes(c.provider));
    const fallbackPool = filtered.length
      ? filtered
      : available.map(provider => ({ provider, model: defaultsByProvider[provider] || "" }));
    const validFirst = fallbackPool.filter(c => isValidNow(c.provider));
    const expiredLast = fallbackPool.filter(c => !isValidNow(c.provider));
    const orderedValid = cooldowns ? cooldowns.orderCandidates(validFirst) : validFirst;
    const orderedExpired = cooldowns ? cooldowns.orderCandidates(expiredLast) : expiredLast;
    const combined = [...orderedValid, ...orderedExpired];
    const seen = new Set();
    const deduped = combined.filter(c => {
      const key = `${c.provider}/${c.model}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return { isTier: true, tier: tierName, candidates: deduped };
  }

  const rawModel = String(modelName || "").trim();
  let providerAuthKey = null;
  let resolvedModel = modelName;
  if (rawModel.startsWith("google-ai-ultra/") || /^gemini-/i.test(rawModel)) {
    if (available.includes("google-ai-ultra")) {
      providerAuthKey = "google-ai-ultra";
    } else if (available.includes("anthropic")) {
      providerAuthKey = "anthropic";
      resolvedModel = defaultsByProvider.anthropic;
    }
  } else if (rawModel.startsWith("antigravity/")) {
    if (isValidNow("google-ai-ultra")) {
      providerAuthKey = "google-ai-ultra";
      resolvedModel = defaultsByProvider["google-ai-ultra"];
    } else if (isValidNow("anthropic")) {
      providerAuthKey = "anthropic";
      resolvedModel = defaultsByProvider.anthropic;
    } else {
      providerAuthKey = available[0];
      resolvedModel = defaultsByProvider[providerAuthKey];
    }
  } else if (rawModel.startsWith("anthropic/") || /^claude-/i.test(rawModel)) {
    if (isValidNow("anthropic")) {
      providerAuthKey = "anthropic";
    } else if (isValidNow("google-ai-ultra")) {
      providerAuthKey = "google-ai-ultra";
      resolvedModel = defaultsByProvider["google-ai-ultra"];
    } else if (available.includes("anthropic")) {
      providerAuthKey = "anthropic";
    }
  } else {
    if (isValidNow("google-ai-ultra") && !isValidNow("anthropic")) {
      providerAuthKey = "google-ai-ultra";
      resolvedModel = defaultsByProvider["google-ai-ultra"];
    } else if (isValidNow("anthropic")) {
      providerAuthKey = "anthropic";
    } else {
      providerAuthKey = available[0];
      resolvedModel = defaultsByProvider[providerAuthKey];
    }
  }

  if (!providerAuthKey) return { isTier: false, tier: null, candidates: [] };
  const finalModel = resolvedModel || defaultsByProvider[providerAuthKey] || null;
  return {
    isTier: false,
    tier: null,
    candidates: [{ provider: providerAuthKey, model: finalModel }],
  };
}
