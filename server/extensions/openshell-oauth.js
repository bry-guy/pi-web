// OpenShell sandbox workers only (loaded when PI_MODEL_PLACEHOLDERS_FILE or PI_ANTHROPIC_PLACEHOLDER_FILE is set):
// sends the gateway's placeholders in place of the marker logins. See ../sandbox-models.js.
import { placeholderFetch } from "../sandbox-models.js";

export default function () {
  if ((!process.env.PI_MODEL_PLACEHOLDERS_FILE && !process.env.PI_ANTHROPIC_PLACEHOLDER_FILE) || globalThis.__openshellOauth) return;
  globalThis.__openshellOauth = true;
  globalThis.fetch = placeholderFetch(globalThis.fetch.bind(globalThis));
}
