// OpenShell sandbox workers only (loaded when PI_MODEL_PLACEHOLDERS_FILE or PI_ANTHROPIC_PLACEHOLDER_FILE is set):
// model requests carry a marker from the worker's auth.json; this swaps it for the gateway placeholder, which the
// gateway's proxy swaps for the real token. The gateway rewrites only a header that is exactly `Bearer <placeholder>`.
// Placeholders are read per request from PI_MODEL_PLACEHOLDERS_FILE / PI_ANTHROPIC_PLACEHOLDER_FILE (workspaced
// rewrites them after each new login, as a running process keeps the placeholder version it started with), else env.
import { readFileSync } from "node:fs";

const PROVIDERS = [
  {
    id: "anthropic",
    mark: "sk-ant-oat01-openshell",
    envVar: "OPENSHELL_ANTHROPIC_PLACEHOLDER",
  },
  {
    id: "google-ai-ultra",
    mark: "ya29.openshell-google-ai-ultra",
    envVar: "OPENSHELL_GOOGLE_AI_ULTRA_PLACEHOLDER",
  },
];

export default function () {
  const placeholdersFile = process.env.PI_MODEL_PLACEHOLDERS_FILE;
  const anthropicFile = process.env.PI_ANTHROPIC_PLACEHOLDER_FILE;
  if ((!placeholdersFile && !anthropicFile) || globalThis.__openshellOauth) return;
  globalThis.__openshellOauth = true;

  const currentMap = () => {
    const map = {};
    if (placeholdersFile) {
      try {
        const parsed = JSON.parse(readFileSync(placeholdersFile, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === "string" && v.trim()) map[k] = v.trim();
          }
        }
      } catch { /* not written yet */ }
    }
    if (!map.anthropic && anthropicFile) {
      try {
        const fromFile = readFileSync(anthropicFile, "utf8").trim();
        if (fromFile) map.anthropic = fromFile;
      } catch { /* not written yet */ }
    }
    for (const p of PROVIDERS) {
      if (!map[p.id] && process.env[p.envVar]?.trim()) map[p.id] = process.env[p.envVar].trim();
    }
    return map;
  };

  const orig = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (input, init) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const auth = headers.get("authorization");
    const match = PROVIDERS.find(p => auth === `Bearer ${p.mark}`);
    if (!match) return orig(input, init);
    const placeholder = currentMap()[match.id];
    if (!placeholder) return orig(input, init);
    headers.set("authorization", `Bearer ${placeholder}`);
    return orig(input, { ...init, headers });
  };
}
