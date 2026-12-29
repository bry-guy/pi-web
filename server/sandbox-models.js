// The one list of model logins an OpenShell sandbox can use. Workers and the memory consolidator give pi a marker as
// the access token or API key; placeholderFetch swaps it for the gateway's placeholder, which the gateway's proxy swaps for the
// real token. The gateway rewrites only a header that is exactly `Bearer <placeholder>`, or the bare
// placeholder in the API key header of a model that names one.
import { readFileSync } from "node:fs";

// Pi reads the ChatGPT account from the access token itself, so that marker is a token holding a stand-in account.
const CODEX_ACCOUNT_HEADER = "chatgpt-account-id";
const codexMark = `openshell.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "openshell" } }))}.openshell`;

export const SANDBOX_MODELS = [
  { id: "anthropic", mark: "sk-ant-oat01-openshell", envVar: "OPENSHELL_ANTHROPIC_PLACEHOLDER" },
  { id: "google-ai-ultra", mark: "ya29.openshell-google-ai-ultra", envVar: "OPENSHELL_GOOGLE_AI_ULTRA_PLACEHOLDER" },
  // PI_CODEX_ACCOUNT_ID is the real account; it is an identifier, not a credential.
  { id: "openai-codex", mark: codexMark, envVar: "OPENSHELL_OPENAI_CODEX_PLACEHOLDER", headers: env => ({ [CODEX_ACCOUNT_HEADER]: env.PI_CODEX_ACCOUNT_ID }) },
  { id: "openrouter", mark: "openshell-openrouter", envVar: "OPENSHELL_OPENROUTER_PLACEHOLDER", apiKey: true },
  { id: "google", mark: "openshell-gemini", envVar: "OPENSHELL_GEMINI_PLACEHOLDER", apiKey: true, header: "x-goog-api-key" },
];

/** Provider id → current placeholder. Read per use: a running process keeps the placeholder version it started with, so workspaced rewrites the files after each new login. */
export function sandboxPlaceholders(env = process.env) {
  const map = {};
  const put = (id, value) => { if (!map[id] && typeof value === "string" && value.trim()) map[id] = value.trim(); };
  if (env.PI_MODEL_PLACEHOLDERS_FILE) {
    try {
      const parsed = JSON.parse(readFileSync(env.PI_MODEL_PLACEHOLDERS_FILE, "utf8")) || {};
      for (const { id } of SANDBOX_MODELS) put(id, parsed[id]);
    } catch { /* not written yet */ }
  }
  if (env.PI_ANTHROPIC_PLACEHOLDER_FILE) {
    try { put("anthropic", readFileSync(env.PI_ANTHROPIC_PLACEHOLDER_FILE, "utf8")); } catch { /* not written yet */ }
  }
  for (const { id, envVar } of SANDBOX_MODELS) put(id, env[envVar]);
  return map;
}

/** auth.json for those providers: markers only, so nothing real is stored in the sandbox. */
export function sandboxModelAuthFor(providers = ["anthropic"]) {
  return Object.fromEntries(SANDBOX_MODELS.filter(m => providers.includes(m.id))
    .map(m => [m.id, m.apiKey ? { type: "api_key", key: m.mark } : { type: "oauth", access: m.mark, refresh: "refreshed-by-pi-web", expires: 4102444800000 }]));
}

export function placeholderFetch(fetch, env = process.env) {
  return (input, init) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const credential = (m, value) => (m.header ? value : `Bearer ${value}`);
    const model = SANDBOX_MODELS.find(m => headers.get(m.header || "authorization") === credential(m, m.mark));
    const placeholder = model && sandboxPlaceholders(env)[model.id];
    if (!placeholder) return fetch(input, init);
    headers.set(model.header || "authorization", credential(model, placeholder));
    for (const [name, value] of Object.entries(model.headers?.(env) || {})) if (value) headers.set(name, value);
    return fetch(input, { ...init, headers });
  };
}
