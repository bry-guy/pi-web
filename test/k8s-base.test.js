import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { workspaceNaming } from "../workspaced/manifests.js";

const dir = new URL("../deploy/k8s/base/", import.meta.url);
const docs = file => YAML.parseAllDocuments(readFileSync(new URL(file, dir), "utf8")).map(d => d.toJSON());
const find = (all, kind, name) => all.find(d => d.kind === kind && d.metadata.name === name);
const envOf = container => Object.fromEntries(container.env.map(e => [e.name, e.value ?? e.valueFrom]));

test("the starter base wires web, workspaced and workers with workspaced's default names", () => {
  const naming = workspaceNaming();
  const web = docs("web.yaml");
  const ws = docs("workspaced.yaml");
  const workerEnvMap = docs("workspace-env.yaml")[0];
  const policies = docs("network-policy.yaml");
  const kustomization = YAML.parse(readFileSync(new URL("kustomization.yaml", dir), "utf8"));

  const webContainer = find(web, "Deployment", "pi-web").spec.template.spec.containers[0];
  const wsDeployment = find(ws, "Deployment", "pi-workspaced");
  const wsContainer = wsDeployment.spec.template.spec.containers[0];
  const wsEnv = envOf(wsContainer);

  assert.equal(envOf(webContainer).PI_WEB_WORKSPACED_URL, `http://${find(ws, "Service", "pi-workspaced").metadata.name}:3150`);
  assert.deepEqual(envOf(webContainer).WORKSPACED_TOKEN, wsEnv.WORKSPACED_TOKEN);
  assert.equal(wsEnv.WORKSPACE_ENV_CONFIGMAP, workerEnvMap.metadata.name);
  assert.equal(wsEnv.WORKSPACED_GRANTS.configMapKeyRef.name, kustomization.configMapGenerator[0].name);
  assert.equal(wsDeployment.spec.template.spec.serviceAccountName, find(ws, "RoleBinding", "pi-workspaced").subjects[0].name);

  const role = find(ws, "Role", "pi-workspaced");
  assert.deepEqual(role.rules.find(r => r.resourceNames).resourceNames, [naming.githubSecret, naming.modelSecret]);
  assert.equal(find(policies, "NetworkPolicy", "pi-web-workers-ingress").spec.podSelector.matchLabels["app.kubernetes.io/managed-by"], naming.managedBy);
  assert.deepEqual(find(policies, "NetworkPolicy", "pi-workspaced-ingress").spec.ingress[0].from[0].podSelector.matchLabels, find(web, "Deployment", "pi-web").spec.selector.matchLabels);
});

test("the starter base renders, and an overlay image reaches workers too", (t) => {
  const overlay = mkdtempSync(path.join(tmpdir(), "k8s-overlay-"));
  writeFileSync(path.join(overlay, "kustomization.yaml"), YAML.stringify({
    resources: [path.relative(overlay, fileURLToPath(dir))],
    images: [{ name: "ghcr.io/bry-guy/pi-web", newName: "registry.example/pi-web-custom", newTag: "v1" }],
  }));
  let out;
  try { out = execFileSync("kubectl", ["kustomize", overlay], { encoding: "utf8" }); }
  catch (e) {
    if (e.code === "ENOENT") return t.skip("kubectl is not installed");
    throw e;
  }
  const all = YAML.parseAllDocuments(out).map(d => d.toJSON());
  const container = find(all, "Deployment", "pi-workspaced").spec.template.spec.containers[0];
  assert.equal(container.image, "registry.example/pi-web-custom:v1");
  assert.equal(envOf(container).WORKSPACE_IMAGE, container.image);
  assert.equal(find(all, "Deployment", "pi-web").spec.template.spec.containers[0].image, container.image);
  assert.ok(all.every(d => d.metadata.namespace === "pi-web"));
});
