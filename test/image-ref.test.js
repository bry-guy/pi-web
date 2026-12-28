import assert from "node:assert/strict";
import test from "node:test";
import { followWorkspaceImage, resolveImage } from "../workspaced/image-ref.js";
import { kubernetesConfig } from "../workspaced/kubernetes.js";
import { openshellConfig } from "../workspaced/openshell.js";

const A = `sha256:${"a".repeat(64)}`, B = `sha256:${"b".repeat(64)}`;

test("a tag resolves to the digest the registry reports; a digest is left alone", async () => {
  const seen = [];
  const fetch = async (url, init) => {
    seen.push([init.method || "GET", url, init.headers?.authorization]);
    return url.includes("/token") ? Response.json({ token: "t" }) : new Response(null, { headers: { "docker-content-digest": A } });
  };
  assert.equal(await resolveImage("ghcr.io/o/app:latest", { fetch }), `ghcr.io/o/app@${A}`);
  assert.deepEqual(seen, [["GET", "https://ghcr.io/token?scope=repository:o/app:pull", undefined], ["HEAD", "https://ghcr.io/v2/o/app/manifests/latest", "Bearer t"]]);
  assert.equal(await resolveImage(`ghcr.io/o/app@${A}`, { fetch: () => assert.fail("no request") }), `ghcr.io/o/app@${A}`);
  await assert.rejects(resolveImage("ghcr.io/o/app:latest", { fetch: async () => new Response(null, { status: 401 }) }), /answered 401/);
  await assert.rejects(resolveImage("app"), /expected <registry>/);
});

test("both providers see a moved tag, a failed check keeps the last digest, and starting without one fails", async () => {
  const answers = [new Error("down"), `ghcr.io/o/app@${A}`, `ghcr.io/o/app@${B}`, new Error("down")];
  const resolve = async () => { const next = answers.shift() ?? new Error("down"); if (next instanceof Error) throw next; return next; };
  const logs = [];
  const env = await followWorkspaceImage({ WORKSPACE_IMAGE: "ghcr.io/o/app:latest", OPENSHELL_GATEWAY_ENDPOINT: "http://gw" }, { resolve, everyMs: 5, retryMs: 1, log: line => logs.push(line) });
  const configs = [kubernetesConfig(env), openshellConfig(env)];
  assert.deepEqual(configs.map(c => c.image), [`ghcr.io/o/app@${A}`, `ghcr.io/o/app@${A}`]);
  while (!logs.some(line => line.includes("staying on"))) await new Promise(done => setTimeout(done, 5));
  assert.deepEqual(configs.map(c => c.image), [`ghcr.io/o/app@${B}`, `ghcr.io/o/app@${B}`]);
  await assert.rejects(followWorkspaceImage({ WORKSPACE_IMAGE: "ghcr.io/o/app:latest" }, { resolve, attempts: 2, retryMs: 1 }), /down/);
});
