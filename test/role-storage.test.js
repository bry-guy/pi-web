// B4.4 storage contract tests for fresh role runs (docs/plans/role-run-isolation.md, B4.1).
// These drive the real workspaced adapters (manifests.js, kubernetes.js, openshell.js, grants.js)
// with fake Kubernetes/OpenShell transports. Missing B4.1 interfaces are noted next to the real
// invariants that already hold today; nothing here is skipped or invented.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import YAML from "yaml";
import { kubernetesConfig, kubernetesProvider } from "../workspaced/kubernetes.js";
import { createArgs, openshellConfig, openshellProvider, sandboxName, sandboxPolicy } from "../workspaced/openshell.js";
import { deploymentManifest, pvcManifest } from "../workspaced/manifests.js";
import { parseGrants, resolveGrant } from "../workspaced/grants.js";

// The locked B4.1 run name shape: opaque "r-<12char>" so ws-r-<12char> stays under OpenShell's
// 19-character limit. B4.5 must add the allocator/naming helper in workspaced (none exists yet);
// this test uses the locked shape directly against the real adapters.
const RUN_NAME = "r-a1b2c3d4e5f6";
const PRIME_NAME = "labrat";
const ROLE_REPO = "project:labrat-dev";
const PRIME_REPO = "project:labrat";

const GRANTS = parseGrants(JSON.stringify({
  default: { anyProject: true },
  "labrat-dev": { repos: [ROLE_REPO], provider: "openshell", role: "app/dev", egress: [{ host: "api.github.com", port: 443 }] },
  [PRIME_NAME]: { repos: [PRIME_REPO], provider: "openshell", memory: false },
}));
const ROLE_GRANT = GRANTS["labrat-dev"];
const PRIME_GRANT = GRANTS[PRIME_NAME];
const CONFIG = openshellConfig({ OPENSHELL_GATEWAY_ENDPOINT: "http://127.0.0.1:8080/", OPENSHELL_BIN: "/opt/openshell", WORKSPACE_IMAGE: "img@sha256:abc" });

// In-memory Kubernetes API: POST/GET/DELETE by path, collection GET (?labelSelector…) by prefix.
function fakeKube() {
  const resources = new Map();
  const calls = [];
  return {
    calls, resources,
    request: async (method, path, body) => {
      calls.push([method, path, body]);
      if (method === "GET" && path.includes("?")) {
        const base = path.split("?")[0];
        const items = [...resources.entries()].filter(([k]) => k.startsWith(`${base}/`)).map(([, v]) => v);
        return { status: 200, body: { items } };
      }
      if (method === "GET") return resources.has(path) ? { status: 200, body: resources.get(path) } : { status: 404, body: {} };
      if (method === "POST") {
        const key = `${path}/${body?.metadata?.name}`;
        if (resources.has(key)) return { status: 409, body: { message: "already exists" } };
        resources.set(key, body);
        return { status: 201, body };
      }
      if (method === "DELETE") {
        if (!resources.has(path)) return { status: 404, body: {} };
        resources.delete(path);
        return { status: 200, body: {} };
      }
      return { status: 404, body: {} };
    },
  };
}

// Fake `openshell` CLI transport: records argv, serves sandbox list/create/delete/stop/start.
// Unknown sandboxes and unimplemented gateway commands (provider/profile) fail loudly.
function fakeCli(sandboxes = []) {
  const calls = [];
  const policies = [];
  const fail = message => Object.assign(new Error("Command failed"), { stderr: `Error: ${message}\n` });
  const flags = (args, flag) => Object.fromEntries(args.flatMap((a, i) => a === flag ? [args[i + 1].split(/=(.*)/s).slice(0, 2)] : []));
  const exec = async (bin, args, opts) => {
    calls.push(args);
    assert.equal(bin, "/opt/openshell");
    assert.equal(opts.env.OPENSHELL_GATEWAY_ENDPOINT, "http://127.0.0.1:8080");
    if (args[0] === "sandbox" && args[1] === "list") return { stdout: JSON.stringify({ sandboxes }), stderr: "" };
    if (args[0] === "sandbox" && args[1] === "create") {
      const name = args[args.indexOf("--name") + 1];
      policies.push(YAML.parse(readFileSync(args[args.indexOf("--policy") + 1], "utf8")));
      if (sandboxes.some(s => s.name === name)) throw fail(`sandbox ${name} already exists`);
      sandboxes.push({ name, phase: "Ready", labels: flags(args, "--label"), annotations: flags(args, "--annotation") });
      return { stdout: "", stderr: "" };
    }
    if (args[0] === "sandbox" && ["delete", "stop", "start"].includes(args[1])) {
      const name = args[2];
      const i = sandboxes.findIndex(s => s.name === name);
      if (i === -1) throw fail(`sandbox ${name} not found`);
      if (args[1] === "delete") sandboxes.splice(i, 1);
      if (args[1] === "stop") sandboxes[i].phase = "Stopped";
      if (args[1] === "start") sandboxes[i].phase = "Ready";
      return { stdout: "", stderr: "" };
    }
    throw fail(`${args.slice(0, 2).join(" ")} not found`);
  };
  return { exec, calls, policies, sandboxes };
}

const seedSandbox = (name, repository, grant) => ({
  name: `ws-${name}`, phase: "Ready",
  labels: { "pi-web-managed-by": "pi-web-workspaced", "pi-web-workspace": name },
  annotations: { "pi-web-grant": grant, "pi-web-repository": repository, "pi-web-image": "img@sha256:abc" },
});

test("isolated run storage: ws-r-<12char> fits OpenShell's 19-char limit and never shares prime storage", () => {
  assert.equal(RUN_NAME.length, 14, "r- plus 12 opaque characters");
  const runPvc = pvcManifest({ name: RUN_NAME, repository: ROLE_REPO, storage: CONFIG.storage, storageClassName: CONFIG.storageClassName });
  assert.equal(runPvc.metadata.name, `ws-${RUN_NAME}`);
  assert.ok(runPvc.metadata.name.length <= 19, `ws-r-<12char> must fit ${19} chars: ${runPvc.metadata.name}`);

  // sandboxName keeps short names intact, so the run's OpenShell sandbox name matches its PVC.
  assert.equal(sandboxName(RUN_NAME), `ws-${RUN_NAME}`);
  assert.ok(sandboxName(RUN_NAME).length <= 19);
  const runArgs = createArgs({ name: RUN_NAME, repository: ROLE_REPO, grant: ROLE_GRANT, config: CONFIG, policyFile: "/p.yaml" });
  assert.equal(runArgs[3], `ws-${RUN_NAME}`);
  const runClaim = JSON.parse(runArgs[runArgs.indexOf("--driver-config-json") + 1]).kubernetes.volumes[0].persistent_volume_claim.claim_name;
  assert.equal(runClaim, runPvc.metadata.name, "sandbox attaches the run's own PVC");

  // Prime storage keeps ws-<prime> and is a distinct volume from every run.
  const primePvc = pvcManifest({ name: PRIME_NAME, repository: PRIME_REPO });
  const primeArgs = createArgs({ name: PRIME_NAME, repository: PRIME_REPO, grant: PRIME_GRANT, config: CONFIG, policyFile: "/p.yaml" });
  assert.equal(primePvc.metadata.name, "ws-labrat");
  assert.equal(primeArgs[3], "ws-labrat");
  const primeClaim = JSON.parse(primeArgs[primeArgs.indexOf("--driver-config-json") + 1]).kubernetes.volumes[0].persistent_volume_claim.claim_name;
  assert.equal(primeClaim, "ws-labrat");
  assert.notEqual(runClaim, primeClaim);
  assert.notEqual(sandboxName(RUN_NAME), sandboxName(PRIME_NAME));
});

test("run storage keeps the exact repository and grant binding with no suffixing or loosening", async () => {
  // Grant resolution: only the exact granted repository passes; no run-id or prefix/suffix loosening.
  assert.equal(resolveGrant(GRANTS, "labrat-dev", ROLE_REPO).name, "labrat-dev");
  for (const wrong of ["project:labrat-dev-run", "project:labrat-dev2", "project:labrat", "project:other"]) {
    assert.throws(() => resolveGrant(GRANTS, "labrat-dev", wrong), { status: 403, code: "grant_not_allowed" }, wrong);
  }

  const cli = fakeCli([seedSandbox(PRIME_NAME, PRIME_REPO, PRIME_NAME)]);
  const kube = fakeKube();
  const provider = openshellProvider({ kube, config: CONFIG, exec: cli.exec, reconcileMs: 0, pollMs: 1, log: () => {} });
  await provider.create({ name: RUN_NAME, repository: ROLE_REPO, grant: ROLE_GRANT });

  // PVC and sandbox carry the exact repository and grant, never a run-suffixed repository.
  const pvcCall = kube.calls.find(([m]) => m === "POST");
  assert.equal(pvcCall[2].metadata.name, `ws-${RUN_NAME}`);
  assert.equal(pvcCall[2].metadata.annotations["pi-web.dev/repository"], ROLE_REPO);
  const createCall = cli.calls.find(a => a[0] === "sandbox" && a[1] === "create");
  assert.ok(createCall.includes(`pi-web-workspace=${RUN_NAME}`));
  assert.ok(createCall.includes(`pi-web-grant=labrat-dev`));
  assert.ok(createCall.includes(`pi-web-repository=${ROLE_REPO}`));
  assert.ok(!createCall.includes("project:labrat"), "prime repository must not leak into the run sandbox");
  // Worker env names the granted project exactly, with no run-id suffix.
  const env = createCall.flatMap((a, i) => a === "--env" ? [createCall[i + 1]] : []);
  assert.ok(env.includes("PI_WEB_PROJECT=labrat-dev"));
  // The policy is the grant's policy exactly: only its egress rules, nothing widened by the run name.
  assert.deepEqual(cli.policies[0], sandboxPolicy(ROLE_GRANT));
  assert.deepEqual(Object.keys(cli.policies[0].network_policies), ["egress-1"]);

  // Idempotent for the same exact repository; a different repository cannot take the name.
  await provider.create({ name: RUN_NAME, repository: ROLE_REPO, grant: ROLE_GRANT });
  assert.equal(cli.calls.filter(a => a[1] === "create").length, 1);
  await assert.rejects(provider.create({ name: RUN_NAME, repository: "project:labrat", grant: PRIME_GRANT }), { code: "workspace_name_taken" });

  // Kubernetes manifests keep the same exact binding.
  const deployment = deploymentManifest({ name: RUN_NAME, repository: ROLE_REPO, image: CONFIG.image, grant: { name: ROLE_GRANT.name, env: [] } });
  assert.equal(deployment.metadata.annotations["pi-web.dev/repository"], ROLE_REPO);
  assert.equal(deployment.metadata.annotations["pi-web.dev/grant"], ROLE_GRANT.name);
  assert.equal(deployment.spec.template.spec.volumes.find(v => v.name === "data").persistentVolumeClaim.claimName, `ws-${RUN_NAME}`);

  // TODO(B4.5, missing B4.1 interfaces): nothing here yet checks (a) exclusive PVC creation that
  // fails on 409 instead of adopting an existing ws-r-<12char> PVC (ensurePvc currently reuses it),
  // (b) binding/verifying the real sandbox UID and volume UID rather than reusable names, or
  // (c) caller/prime/role-list binding with recheck on wake/proxy/cleanup.
});

test("disposable run removal is idempotent and never targets the prime's storage", async () => {
  // OpenShell: the prime sandbox and PVC predate the run.
  const cli = fakeCli([seedSandbox(PRIME_NAME, PRIME_REPO, PRIME_NAME)]);
  const kube = fakeKube();
  const primePvcPath = "/api/v1/namespaces/openshell/persistentvolumeclaims/ws-labrat";
  kube.resources.set(primePvcPath, pvcManifest({ name: PRIME_NAME, repository: PRIME_REPO }));
  const provider = openshellProvider({ kube, config: CONFIG, exec: cli.exec, reconcileMs: 0, pollMs: 1, log: () => {} });
  await provider.create({ name: RUN_NAME, repository: ROLE_REPO, grant: ROLE_GRANT });

  // Partial cleanup after restart: the run PVC is already gone; removal still completes (404 tolerated).
  kube.resources.delete(`/api/v1/namespaces/openshell/persistentvolumeclaims/ws-${RUN_NAME}`);
  await provider.remove(RUN_NAME, { purge: true });
  assert.deepEqual(cli.sandboxes.map(s => s.name), ["ws-labrat"], "only the run sandbox was deleted");
  assert.ok(kube.calls.some(([m, p]) => m === "DELETE" && p.endsWith(`/persistentvolumeclaims/ws-${RUN_NAME}`)));
  assert.ok(!kube.calls.some(([m, p]) => m === "DELETE" && p.includes("ws-labrat")), "prime PVC never targeted");
  assert.ok(kube.resources.has(primePvcPath), "prime storage intact");
  assert.ok(cli.calls.filter(a => a[1] === "delete").every(a => a[2] === `ws-${RUN_NAME}`));

  // Kubernetes: repeated removal is idempotent (404s tolerated) and never touches ws-<prime>.
  const kube2 = fakeKube();
  const primeK8sPath = "/api/v1/namespaces/pi-workspaced/persistentvolumeclaims/ws-labrat";
  kube2.resources.set(primeK8sPath, pvcManifest({ name: PRIME_NAME, repository: PRIME_REPO }));
  const k8s = kubernetesProvider({ kube: kube2, config: kubernetesConfig({}), removePollMs: 1 });
  await k8s.create({ name: RUN_NAME, repository: ROLE_REPO, grant: { name: "default", env: [] } });
  await k8s.remove(RUN_NAME, { purge: true });
  await k8s.remove(RUN_NAME, { purge: true });
  const deletes = kube2.calls.filter(([m]) => m === "DELETE").map(([, p]) => p);
  assert.ok(deletes.length >= 3);
  assert.ok(deletes.every(p => p.endsWith(`/ws-${RUN_NAME}`)), `only the run's resources deleted: ${deletes.join(", ")}`);
  assert.ok(kube2.resources.has(primeK8sPath), "prime PVC intact");

  // TODO(B4.5, missing B4.1 interfaces): deletes carry no DeleteOptions.preconditions.uid, there is
  // no controllerEpoch/CAS ownership or tombstone, and OpenShell sandbox deletion itself is not
  // idempotent (deleting an already-deleted sandbox fails in the CLI), so only storage cleanup is
  // idempotent today.
});

test("archived chat stays readable after disposable run storage is removed without purge", async () => {
  // Today the real protection is that removal keeps the run's PVC (the disk holding its chats)
  // unless explicitly purged; only the disposable sandbox/deployment is removed.
  const cli = fakeCli([seedSandbox(PRIME_NAME, PRIME_REPO, PRIME_NAME)]);
  const kube = fakeKube();
  const provider = openshellProvider({ kube, config: CONFIG, exec: cli.exec, reconcileMs: 0, pollMs: 1, log: () => {} });
  await provider.create({ name: RUN_NAME, repository: ROLE_REPO, grant: ROLE_GRANT });
  const runPvcPath = `/api/v1/namespaces/openshell/persistentvolumeclaims/ws-${RUN_NAME}`;

  await provider.remove(RUN_NAME); // no purge
  assert.deepEqual(cli.sandboxes.map(s => s.name), ["ws-labrat"]);
  assert.ok(!kube.calls.some(([m, p]) => m === "DELETE" && p.includes("/persistentvolumeclaims/")), "disk not deleted without purge");
  assert.equal(kube.resources.get(runPvcPath)?.metadata.annotations["pi-web.dev/repository"], ROLE_REPO, "retained run volume keeps its exact binding");

  const kube2 = fakeKube();
  const k8s = kubernetesProvider({ kube: kube2, config: kubernetesConfig({}), removePollMs: 1 });
  await k8s.create({ name: RUN_NAME, repository: ROLE_REPO, grant: { name: "default", env: [] } });
  await k8s.remove(RUN_NAME); // no purge
  assert.ok(!kube2.calls.some(([m, p]) => m === "DELETE" && p.includes("/persistentvolumeclaims/")), "k8s remove keeps the run PVC");
  assert.ok(kube2.resources.has(`/api/v1/namespaces/pi-workspaced/persistentvolumeclaims/ws-${RUN_NAME}`));

  // TODO(B4.5, missing B4.1 interfaces): there is no control-plane pull archive before sleep/cleanup,
  // no external archive store or independent archive reader, and no archive receipt on the ConfigMap
  // record. So "archived chat stays readable after PURGED storage removal" cannot be asserted until
  // B4.5 adds those interfaces; today only unpurged removal preserves the chat history.
});
