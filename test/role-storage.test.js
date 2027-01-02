// B4.4 / B4.5 storage contract tests for fresh role runs (docs/plans/role-run-isolation.md, B4.1).
// Drives the real workspaced adapters (manifests.js, kubernetes.js, openshell.js, grants.js,
// role-archive.js, role-run-store.js) with fake Kubernetes/OpenShell/S3 transports.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import YAML from "yaml";
import { kubernetesConfig, kubernetesProvider } from "../workspaced/kubernetes.js";
import { createArgs, openshellConfig, openshellProvider, sandboxName, sandboxPolicy } from "../workspaced/openshell.js";
import { deploymentManifest, pvcManifest } from "../workspaced/manifests.js";
import { parseGrants, resolveGrant } from "../workspaced/grants.js";
import { createS3RoleArchive } from "../workspaced/role-archive.js";
import { allocateRoleRunId } from "../workspaced/role-run-store.js";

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

// In-memory Kubernetes API with UID generation, resourceVersion, and DeleteOptions.preconditions.uid enforcement.
function fakeKube() {
  const resources = new Map();
  const calls = [];
  let seq = 1;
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
        const stored = structuredClone(body);
        stored.metadata = { ...stored.metadata, uid: stored.metadata?.uid || `uid-${seq}`, resourceVersion: String(seq) };
        seq++;
        resources.set(key, stored);
        return { status: 201, body: stored };
      }
      if (method === "DELETE") {
        const existing = resources.get(path);
        if (!existing) return { status: 404, body: {} };
        const wantUid = body?.preconditions?.uid;
        if (wantUid && existing.metadata?.uid && existing.metadata.uid !== wantUid) {
          return { status: 409, body: { message: `uid mismatch: expected ${wantUid}, got ${existing.metadata.uid}` } };
        }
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

  // Exclusive PVC creation fails closed on 409 instead of adopting an existing ws-r-<12char> PVC,
  // and captures bound sandbox/PVC UIDs.
  const preExistingRun = allocateRoleRunId();
  assert.match(preExistingRun, /^r-[0-9a-f]{12}$/);
  assert.ok(sandboxName(preExistingRun).length <= 19);
  const prePvcPath = `/api/v1/namespaces/openshell/persistentvolumeclaims/ws-${preExistingRun}`;
  kube.resources.set(prePvcPath, { ...pvcManifest({ name: preExistingRun, repository: ROLE_REPO }), metadata: { ...pvcManifest({ name: preExistingRun, repository: ROLE_REPO }).metadata, uid: "preexisting-pvc-uid" } });
  await assert.rejects(
    provider.create({ name: preExistingRun, repository: ROLE_REPO, grant: ROLE_GRANT, exclusive: true }),
    { status: 409, code: "pvc_already_exists" },
  );
  const freshRun = allocateRoleRunId();
  const made = await provider.create({ name: freshRun, repository: ROLE_REPO, grant: ROLE_GRANT, exclusive: true });
  assert.ok(made.pvcUid, "exclusive create captures PVC UID");
  assert.ok(made.sandboxUid, "exclusive create captures sandbox UID");
  await assert.rejects(
    provider.create({ name: freshRun, repository: ROLE_REPO, grant: ROLE_GRANT, exclusive: true }),
    { status: 409, code: "workspace_name_taken" },
  );
});

test("disposable run removal is idempotent, UID-preconditioned, and never targets the prime's storage", async () => {
  // OpenShell: the prime sandbox and PVC predate the run.
  const cli = fakeCli([seedSandbox(PRIME_NAME, PRIME_REPO, PRIME_NAME)]);
  const kube = fakeKube();
  const primePvcPath = "/api/v1/namespaces/openshell/persistentvolumeclaims/ws-labrat";
  kube.resources.set(primePvcPath, pvcManifest({ name: PRIME_NAME, repository: PRIME_REPO }));
  const provider = openshellProvider({ kube, config: CONFIG, exec: cli.exec, reconcileMs: 0, pollMs: 1, log: () => {} });
  const created = await provider.create({ name: RUN_NAME, repository: ROLE_REPO, grant: ROLE_GRANT, exclusive: true });
  assert.ok(created.pvcUid && created.sandboxUid);

  // UID mismatch on replacement PVC or sandbox is refused without deleting the replacement.
  const runPvcPath = `/api/v1/namespaces/openshell/persistentvolumeclaims/ws-${RUN_NAME}`;
  await assert.rejects(
    provider.remove(RUN_NAME, { purge: true, expectedSandboxUid: "wrong-sandbox-uid", expectedPvcUid: created.pvcUid }),
    { status: 409, code: "uid_mismatch" },
  );
  assert.ok(cli.sandboxes.some(s => s.name === `ws-${RUN_NAME}`), "sandbox untouched on UID mismatch");
  await assert.rejects(
    provider.remove(RUN_NAME, { purge: true, expectedSandboxUid: created.sandboxUid, expectedPvcUid: "wrong-pvc-uid" }),
    { status: 409, code: "uid_mismatch" },
  );
  assert.ok(kube.resources.has(runPvcPath), "PVC untouched on UID mismatch");

  // Repeated removal is idempotent (both already-deleted sandbox and 404 PVC succeed) and sends DeleteOptions.preconditions.uid.
  await provider.remove(RUN_NAME, { purge: true, expectedSandboxUid: created.sandboxUid, expectedPvcUid: created.pvcUid });
  await provider.remove(RUN_NAME, { purge: true, expectedSandboxUid: created.sandboxUid, expectedPvcUid: created.pvcUid });
  assert.deepEqual(cli.sandboxes.map(s => s.name), ["ws-labrat"], "only the run sandbox was deleted");
  const pvcDelete = kube.calls.find(([m, p, b]) => m === "DELETE" && p === runPvcPath && b?.preconditions?.uid === created.pvcUid);
  assert.ok(pvcDelete, "PVC delete sends DeleteOptions.preconditions.uid");
  assert.ok(!kube.calls.some(([m, p]) => m === "DELETE" && p.includes("ws-labrat")), "prime PVC never targeted");
  assert.ok(kube.resources.has(primePvcPath), "prime storage intact");
  assert.ok(cli.calls.filter(a => a[1] === "delete").every(a => a[2] === `ws-${RUN_NAME}`));

  // Kubernetes: exclusive create rejects 409, repeated removal is idempotent with preconditions.uid, and never touches ws-<prime>.
  const kube2 = fakeKube();
  const primeK8sPath = "/api/v1/namespaces/pi-workspaced/persistentvolumeclaims/ws-labrat";
  kube2.resources.set(primeK8sPath, pvcManifest({ name: PRIME_NAME, repository: PRIME_REPO }));
  const k8s = kubernetesProvider({ kube: kube2, config: kubernetesConfig({}), removePollMs: 1 });
  const k8sCreated = await k8s.create({ name: RUN_NAME, repository: ROLE_REPO, grant: { name: "default", env: [] }, exclusive: true });
  assert.ok(k8sCreated.pvcUid && k8sCreated.deploymentUid);
  await assert.rejects(
    k8s.create({ name: RUN_NAME, repository: ROLE_REPO, grant: { name: "default", env: [] }, exclusive: true }),
    { status: 409, code: "workspace_name_taken" },
  );
  await assert.rejects(
    k8s.remove(RUN_NAME, { purge: true, expectedPvcUid: "wrong-uid" }),
    { status: 409, code: "uid_mismatch" },
  );
  await k8s.remove(RUN_NAME, { purge: true, expectedPvcUid: k8sCreated.pvcUid, expectedDeploymentUid: k8sCreated.deploymentUid });
  await k8s.remove(RUN_NAME, { purge: true, expectedPvcUid: k8sCreated.pvcUid, expectedDeploymentUid: k8sCreated.deploymentUid });
  const deletes = kube2.calls.filter(([m]) => m === "DELETE").map(([, p]) => p);
  assert.ok(deletes.length >= 3);
  assert.ok(deletes.every(p => p.endsWith(`/ws-${RUN_NAME}`)), `only the run's resources deleted: ${deletes.join(", ")}`);
  assert.ok(kube2.resources.has(primeK8sPath), "prime PVC intact");
});

test("archived chat stays readable from Garage archive after disposable run storage is purged", async () => {
  const cli = fakeCli([seedSandbox(PRIME_NAME, PRIME_REPO, PRIME_NAME)]);
  const kube = fakeKube();
  const provider = openshellProvider({ kube, config: CONFIG, exec: cli.exec, reconcileMs: 0, pollMs: 1, log: () => {} });
  const created = await provider.create({ name: RUN_NAME, repository: ROLE_REPO, grant: ROLE_GRANT, exclusive: true });
  const runPvcPath = `/api/v1/namespaces/openshell/persistentvolumeclaims/ws-${RUN_NAME}`;

  // Fake Garage S3 bucket + fake idle worker serving session state & transcript.
  const objects = new Map();
  const s3Fetch = async (url, init = {}) => {
    const u = new URL(url);
    assert.ok(init.headers?.authorization?.startsWith("AWS4-HMAC-SHA256 "), "S3 requests are SigV4 signed");
    if (init.method === "PUT") {
      objects.set(u.pathname, String(init.body));
      return new Response("", { status: 200 });
    }
    if (init.method === "GET") {
      if (!objects.has(u.pathname)) return new Response("Not Found", { status: 404 });
      return new Response(objects.get(u.pathname), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("", { status: 405 });
  };
  let workerDeleted = false;
  const workerFetch = async url => {
    if (workerDeleted) return new Response("gone", { status: 502 });
    const u = new URL(url);
    if (u.pathname === "/api/health") return Response.json({ ok: true, busy: false });
    if (u.pathname === "/api/state") return Response.json({ sessions: [{ id: "sess-1" }] });
    if (u.pathname === "/api/sessions/sess-1/transcript") return Response.json({ id: "sess-1", records: [{ role: "assistant", text: "preserved answer" }], seq: 2 });
    if (u.pathname === "/api/sessions/sess-1/export") return new Response('{"type":"session","id":"sess-1"}\n', { status: 200 });
    return new Response("not found", { status: 404 });
  };
  const archive = createS3RoleArchive(
    { endpoint: "http://garage.garage.svc.cluster.local:3900", bucket: "role-run-archives", region: "garage", accessKeyId: "GKtest", secretAccessKey: "secret" },
    { fetchImpl: s3Fetch, workerFetch, now: () => 1_700_000_000_000 },
  );

  const pulled = await archive.pullArchive({ runId: RUN_NAME, workspaceName: RUN_NAME, generation: 1, knownSessions: [], upstream: { url: "http://worker.local", headers: {} } });
  assert.equal(pulled.ok, true);
  assert.deepEqual(pulled.sessions, ["sess-1"]);
  const verified = await archive.verifyArchive(pulled.receipt, { record: { runId: RUN_NAME, generation: 1, sessions: ["sess-1"] } });
  assert.equal(verified.ok, true);
  assert.equal(verified.readable, true);

  // Purge disposable run sandbox + PVC completely.
  await provider.remove(RUN_NAME, { purge: true, expectedSandboxUid: created.sandboxUid, expectedPvcUid: created.pvcUid });
  workerDeleted = true;
  assert.deepEqual(cli.sandboxes.map(s => s.name), ["ws-labrat"]);
  assert.equal(kube.resources.has(runPvcPath), false, "run PVC purged");

  // Independent archive reader still reads back the exact transcript after storage purge.
  const restored = await archive.readArchivedRun(pulled.receipt.transcriptRef);
  assert.ok(restored);
  assert.equal(restored.manifest.runId, RUN_NAME);
  assert.equal(restored.sessions["sess-1"].transcript.records[0].text, "preserved answer");
});
