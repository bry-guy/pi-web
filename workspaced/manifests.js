export const WORKSPACE_PORT = 3141;
// The one worker without a repository; web runs plain chats in it.
export const CHATS_WORKSPACE = "chats";
export const DATA = "/data";
const SA_DIR = "/var/run/secrets/kubernetes.io/serviceaccount";
const NAME_RE = /^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/;

export function workspaceNaming(env = {}) {
  const managedBy = env.WORKSPACED_MANAGED_BY || "pi-web-workspaced";
  const labelPrefix = env.WORKSPACED_LABEL_PREFIX || "pi-web.dev";
  const secretPrefix = env.WORKSPACED_SECRET_PREFIX || "pi-web";
  const openshellPrefix = env.WORKSPACED_OPENSHELL_PREFIX || "pi-web";
  const homeDir = `${DATA}/${env.WORKSPACED_HOME_DIR || "home"}`;
  const webDir = `${DATA}/${env.WORKSPACED_WEB_DIR || "pi-web"}`;
  const agentDir = `${DATA}/${env.WORKSPACED_AGENT_DIR || "pi-agent"}`;
  return {
    managedBy,
    labelPrefix,
    nameLabel: `${labelPrefix}/workspace`,
    repoAnnotation: `${labelPrefix}/repository`,
    pinAnnotation: `${labelPrefix}/keep-awake`,
    grantAnnotation: `${labelPrefix}/grant`,
    scoreAnnotation: `${labelPrefix}/score`,
    egressLabel: `${labelPrefix}/egress`,
    githubSecret: `${secretPrefix}-github-auth`,
    githubDir: `/run/secrets/${secretPrefix}-github`,
    modelSecret: `${secretPrefix}-model-auth`,
    modelDir: `/run/secrets/${secretPrefix}-model`,
    openshellManagedLabel: `${openshellPrefix}-managed-by`,
    openshellNameLabel: `${openshellPrefix}-workspace`,
    openshellRepoAnnotation: `${openshellPrefix}-repository`,
    openshellGrantAnnotation: `${openshellPrefix}-grant`,
    openshellImageAnnotation: `${openshellPrefix}-image`,
    openshellSpecAnnotation: `${openshellPrefix}-spec`,
    homeDir,
    webDir,
    agentDir,
    placeholderFile: `${agentDir}/openshell-placeholder`,
  };
}

export const DEFAULT_NAMING = workspaceNaming();
export const MANAGED_BY = DEFAULT_NAMING.managedBy;
export const NAME_LABEL = DEFAULT_NAMING.nameLabel;
export const REPO_ANNOTATION = DEFAULT_NAMING.repoAnnotation;
export const PIN_ANNOTATION = DEFAULT_NAMING.pinAnnotation;
export const GRANT_ANNOTATION = DEFAULT_NAMING.grantAnnotation;
export const SCORE_ANNOTATION = DEFAULT_NAMING.scoreAnnotation;
export const EGRESS_LABEL = DEFAULT_NAMING.egressLabel;
export const GITHUB_SECRET = DEFAULT_NAMING.githubSecret;
export const MODEL_SECRET = DEFAULT_NAMING.modelSecret;

// Kubernetes quantities ("250m", "512Mi", "123456789n") as base units: cores, bytes.
const SUFFIX = { n: 1e-9, u: 1e-6, m: 1e-3, k: 1e3, M: 1e6, G: 1e9, T: 1e12, Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40 };
export function quantity(text) {
  const m = /^(\d+(?:\.\d+)?)([a-zA-Z]*)$/.exec(String(text ?? ""));
  return m && (m[2] === "" || m[2] in SUFFIX) ? Number(m[1]) * (SUFFIX[m[2]] ?? 1) : null;
}

export function validName(name) {
  return typeof name === "string" && NAME_RE.test(name);
}

// A pi project's worker records "project:<name>" where others record a repository.
export const projectOf = repository => typeof repository === "string" && repository.startsWith("project:") ? repository.slice(8) : null;

/** Environment that makes a worker serve one pi project from PI_PROJECTS_DIR on its volume. */
export function projectEnvironment(project, dataDir) {
  if (!project) return {};
  const projects = `${dataDir}/projects`;
  return { PI_PROJECTS_DIR: projects, PI_WEB_PROJECT: project, PI_WEB_REPOS_ROOT: `${projects}/${project}/repos` };
}

export function slugFromRepository(repository) {
  const last = String(repository || "").trim().replace(/\.git$/, "").replace(/\/+$/, "").split(/[/:]/).pop() || "";
  const slug = last.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  return validName(slug) ? slug : null;
}

function meta(name, repository, naming = DEFAULT_NAMING) {
  return {
    name: `ws-${name}`,
    labels: { "app.kubernetes.io/managed-by": naming.managedBy, [naming.nameLabel]: name },
    annotations: repository ? { [naming.repoAnnotation]: repository } : {},
  };
}

export function pvcManifest({ name, repository, storage = "20Gi", storageClassName, naming = DEFAULT_NAMING }) {
  return {
    apiVersion: "v1", kind: "PersistentVolumeClaim", metadata: meta(name, repository, naming),
    spec: { accessModes: ["ReadWriteOnce"], resources: { requests: { storage } }, ...(storageClassName ? { storageClassName } : {}) },
  };
}

export function serviceManifest({ name, repository, naming = DEFAULT_NAMING }) {
  return {
    apiVersion: "v1", kind: "Service", metadata: meta(name, repository, naming),
    spec: { selector: { [naming.nameLabel]: name }, ports: [{ name: "http", port: WORKSPACE_PORT, targetPort: WORKSPACE_PORT }] },
  };
}

/** The environment workspaced gives every worker, as [{name, value}]; the OpenShell provider shares it. */
export function workerEnv({ name, repository, naming = DEFAULT_NAMING }) {
  const env = [
    ["PORT", String(WORKSPACE_PORT)], ["PI_WEB_MODE", "real"],
    // Shared conversations name the machine that last wrote them; a worker is "web-<project>" in that list.
    ["PI_SYNC_DEVICE_LABEL", `web-${name}`],
    // Workers always sync their conversations (projects + web chats) and never act as remote-control hosts.
    ["PI_SYNC_ALL_SESSIONS", "on"],
    ["PI_SYNC_REMOTE_CONTROL", "off"],
    ["HOME", naming.homeDir], ["XDG_CONFIG_HOME", `${naming.homeDir}/.config`], ["XDG_DATA_HOME", `${naming.homeDir}/.local/share`], ["XDG_CACHE_HOME", `${naming.homeDir}/.cache`],
    ["PI_WEB_HOME", naming.webDir], ["PI_CODING_AGENT_DIR", naming.agentDir], ["PI_WEB_REPOS_ROOT", `${DATA}/repos`],
    ["PI_WEB_GITHUB_AUTH_FILE", `${naming.githubDir}/github-auth.json`],
    ["PI_WEB_MODEL_AUTH_FILE", `${naming.modelDir}/auth.json`],
  ].map(([n, value]) => ({ name: n, value }));
  for (const [n, value] of Object.entries(projectEnvironment(projectOf(repository), DATA))) {
    const existing = env.find(e => e.name === n);
    if (existing) existing.value = value;
    else env.push({ name: n, value });
  }
  return env;
}

// The grant (see grants.js) supplies the ServiceAccount, env Secrets and egress
// label; nothing else may give a worker credentials.
// score: a plan from score.js (native sidecars, env, and the record kept in an annotation), or null.
export function deploymentManifest({ name, repository, image, grant = { name: "default", env: [] }, envConfigMap = null, imagePullSecret = null, resources = {}, score = null, naming = DEFAULT_NAMING }) {
  if (!validName(name)) throw new Error("invalid workspace name");
  const serviceAccountName = grant.serviceAccount || null;
  // With score sidecars, the pod-wide automount would also reach the database, so the token moves to a
  // projected volume on the workspace container only (the same files the automount would provide).
  const scopedToken = !!(score && serviceAccountName);
  const env = workerEnv({ name, repository, naming });
  const taken = new Set(env.map(e => e.name));
  for (const e of score?.env || []) {
    if (taken.has(e.name)) throw Object.assign(new Error(`score variable ${e.name} collides with a workspace setting`), { status: 422, code: "invalid_score" });
  }
  env.push(...(score?.env || []));
  const envFrom = [
    // A Secret with the ConfigMap's name carries the personal layer's secrets (PI_SYNC_TOKEN).
    ...(envConfigMap ? [{ configMapRef: { name: envConfigMap, optional: true } }, { secretRef: { name: envConfigMap, optional: true } }] : []),
    // Optional: a grant may name Secrets the deployer hasn't filled yet.
    ...(grant.env || []).map(secret => ({ secretRef: { name: secret, optional: true } })),
  ];
  const containers = [{
    name: "workspace", image, env, resources, ...(envFrom.length ? { envFrom } : {}),
    ports: [{ name: "http", containerPort: WORKSPACE_PORT }],
    readinessProbe: { httpGet: { path: "/api/health", port: WORKSPACE_PORT }, periodSeconds: 1 },
    // Startup allows a slow first boot without liveness killing it;
    // liveness then restarts a worker that stops answering for a minute.
    startupProbe: { httpGet: { path: "/api/health", port: WORKSPACE_PORT }, periodSeconds: 1, failureThreshold: 300 },
    livenessProbe: { httpGet: { path: "/api/health", port: WORKSPACE_PORT }, periodSeconds: 10, timeoutSeconds: 5, failureThreshold: 6 },
    volumeMounts: [{ name: "data", mountPath: DATA }, { name: "github", mountPath: naming.githubDir, readOnly: true }, { name: "model", mountPath: naming.modelDir, readOnly: true },
      ...(scopedToken ? [{ name: "sa-token", mountPath: SA_DIR, readOnly: true }] : [])],
  }];
  return {
    apiVersion: "apps/v1", kind: "Deployment",
    metadata: { ...meta(name, repository, naming), annotations: { ...meta(name, repository, naming).annotations, [naming.grantAnnotation]: grant.name, ...(score ? { [naming.scoreAnnotation]: score.record } : {}) } },
    spec: {
      replicas: 1,
      strategy: { type: "Recreate" },
      selector: { matchLabels: { [naming.nameLabel]: name } },
      template: {
        metadata: { labels: { "app.kubernetes.io/managed-by": naming.managedBy, [naming.nameLabel]: name, ...(grant.egress ? { [naming.egressLabel]: grant.egress } : {}) } },
        spec: {
          // Workers have no business discovering each other via injected *_SERVICE_HOST env.
          enableServiceLinks: false,
          ...(serviceAccountName ? { serviceAccountName, automountServiceAccountToken: !scopedToken } : { automountServiceAccountToken: false }),
          ...(imagePullSecret ? { imagePullSecrets: [{ name: imagePullSecret }] } : {}),
          securityContext: { runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 },
          ...(score ? { initContainers: score.sidecars } : {}),
          containers,
          volumes: [
            { name: "data", persistentVolumeClaim: { claimName: `ws-${name}` } },
            // Optional so workspaces start before the first web login; kubelet refreshes it after.
            { name: "github", secret: { secretName: naming.githubSecret, optional: true, defaultMode: 0o440 } },
            { name: "model", secret: { secretName: naming.modelSecret, optional: true, defaultMode: 0o440 } },
            ...(scopedToken ? [{ name: "sa-token", projected: { sources: [
              { serviceAccountToken: { path: "token", expirationSeconds: 3607 } },
              { configMap: { name: "kube-root-ca.crt", items: [{ key: "ca.crt", path: "ca.crt" }] } },
              { downwardAPI: { items: [{ path: "namespace", fieldRef: { apiVersion: "v1", fieldPath: "metadata.namespace" } }] } },
            ] } }] : []),
          ],
        },
      },
    },
  };
}
