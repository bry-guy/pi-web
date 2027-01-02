// Durable per-run Kubernetes ConfigMap CAS store for disposable role runs (B4.5).
// Stores one ConfigMap (`role-run-<runId>`) per run in WORKSPACED_NAMESPACE with
// server-side metadata.resourceVersion CAS and monotonic numeric revision/controllerEpoch.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { roleGrantDigest } from "../server/role-runs.js";
import { DEFAULT_NAMING, isRoleRunName } from "./manifests.js";

export { roleGrantDigest };

const RECORD_KEY = "record.json";
const IDEM_KEY = "idempotency.json";
const ROLE_RUN_LABEL = "pi-web.dev/role-run";
const RUN_ID_LABEL = "pi-web.dev/run-id";
const IDEM_LABEL = "pi-web.dev/role-run-idem";

export const allocateRoleRunId = () => `r-${randomBytes(6).toString("hex")}`;
export const allocateUuid = () => randomUUID();

export function roleRunConfigMapName(runId) {
  return `role-run-${runId}`;
}

export function idempotencyConfigMapName(caller, idempotencyKey) {
  const hash = createHash("sha256").update(`${caller}\0${idempotencyKey}`).digest("hex").slice(0, 32);
  return `role-run-idem-${hash}`;
}

export function requestFingerprint({ caller, prime = null, project, repository = null, grant, role, pinnedDigest, clientFingerprint = null }) {
  return createHash("sha256").update(JSON.stringify({
    caller: caller || null,
    prime: prime || null,
    project: project || null,
    repository: repository || null,
    grant: grant || null,
    role: role || null,
    pinnedDigest: pinnedDigest || null,
    clientFingerprint: clientFingerprint || null,
  })).digest("hex");
}

function httpError(message, status, code) {
  return Object.assign(new Error(message), { status, code });
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function parseConfigMapRecord(cm) {
  const raw = cm?.data?.[RECORD_KEY];
  if (typeof raw !== "string") return null;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed !== "object") return null;
  const rv = cm?.metadata?.resourceVersion ?? null;
  return {
    ...parsed,
    kubeResourceVersion: rv,
  };
}

function buildRecordConfigMap(record, { namespace, naming = DEFAULT_NAMING }) {
  const persisted = { ...record };
  const kubeResourceVersion = persisted.kubeResourceVersion || null;
  delete persisted.kubeResourceVersion;
  return {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: {
      name: roleRunConfigMapName(record.runId),
      namespace,
      ...(kubeResourceVersion ? { resourceVersion: String(kubeResourceVersion) } : {}),
      labels: {
        "app.kubernetes.io/managed-by": naming.managedBy,
        "app.kubernetes.io/part-of": "pi-workspaced",
        [ROLE_RUN_LABEL]: "true",
        [RUN_ID_LABEL]: record.runId,
      },
    },
    data: {
      [RECORD_KEY]: JSON.stringify(persisted),
    },
  };
}

function buildIdempotencyConfigMap(cmName, payload, { namespace, naming = DEFAULT_NAMING }) {
  return {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: {
      name: cmName,
      namespace,
      labels: {
        "app.kubernetes.io/managed-by": naming.managedBy,
        "app.kubernetes.io/part-of": "pi-workspaced",
        [IDEM_LABEL]: "true",
      },
    },
    data: {
      [IDEM_KEY]: JSON.stringify(payload),
    },
  };
}

export function createInitialRoleRunRecord({
  runId,
  uuid = allocateUuid(),
  caller,
  prime = null,
  project,
  repository,
  grant,
  role,
  grantDigest,
  provider = "openshell",
  idempotencyKey = null,
  fingerprint = null,
  sandboxUid = null,
  pvcUid = null,
  now = Date.now(),
}) {
  return {
    runId,
    uuid,
    workspaceName: runId,
    isPrime: false,
    kind: "role",
    caller,
    owner: caller,
    prime: prime || null,
    project,
    projectId: `pp-${project}`,
    repository,
    grant,
    role,
    grantDigest,
    pinnedDigest: grantDigest,
    provider,
    idempotencyKey: idempotencyKey || null,
    requestFingerprint: fingerprint || null,
    state: "active",
    revision: 1,
    controllerEpoch: 1,
    generation: 1,
    sessions: [],
    sandboxUid: sandboxUid || null,
    pvcUid: pvcUid || null,
    resources: [],
    activeTurn: false,
    activity: "known",
    disconnected: false,
    archiveReceipt: null,
    transcriptRef: null,
    tombstone: false,
    createdAt: now,
    lastUsedAt: now,
    fencedAt: null,
    cleanupStartedAt: null,
    deletedAt: null,
    deletedUids: [],
    fencedBy: null,
    cleanupOwner: null,
    controllerRestarted: false,
    cleanupInterrupted: false,
    resumeRequired: false,
  };
}

export function createKubeRoleRunStore({ kube, namespace = "pi-workspaced", naming = DEFAULT_NAMING }) {
  const base = `/api/v1/namespaces/${namespace}/configmaps`;

  async function get(runId) {
    if (!isRoleRunName(runId)) return null;
    const res = await kube.request("GET", `${base}/${roleRunConfigMapName(runId)}`);
    if (res.status === 404) return null;
    if (res.status !== 200) throw httpError(`kubernetes ${res.status}`, 502, "kubernetes_error");
    return parseConfigMapRecord(res.body);
  }

  async function list() {
    const selector = encodeURIComponent(`${ROLE_RUN_LABEL}=true`);
    const res = await kube.request("GET", `${base}?labelSelector=${selector}`);
    if (res.status !== 200) throw httpError(`kubernetes ${res.status}`, 502, "kubernetes_error");
    return (res.body?.items || []).map(parseConfigMapRecord).filter(Boolean);
  }

  async function create(record) {
    const cm = buildRecordConfigMap({ ...record, kubeResourceVersion: null }, { namespace, naming });
    const res = await kube.request("POST", base, cm);
    if (res.status === 409) return { ok: false, code: "already_exists" };
    if (res.status < 200 || res.status >= 300) throw httpError(res.body?.message || `kubernetes ${res.status}`, 502, "kubernetes_error");
    return { ok: true, record: parseConfigMapRecord(res.body) };
  }

  async function replace(nextRecord, { expectedKubeResourceVersion = null } = {}) {
    const rv = expectedKubeResourceVersion ?? nextRecord.kubeResourceVersion;
    if (!rv) return { ok: false, code: "missing_revision" };
    const cm = buildRecordConfigMap({ ...nextRecord, kubeResourceVersion: rv }, { namespace, naming });
    const res = await kube.request("PUT", `${base}/${roleRunConfigMapName(nextRecord.runId)}`, cm);
    if (res.status === 409) return { ok: false, code: "revision_conflict" };
    if (res.status === 404) return { ok: false, code: "missing_record" };
    if (res.status < 200 || res.status >= 300) throw httpError(res.body?.message || `kubernetes ${res.status}`, 502, "kubernetes_error");
    return { ok: true, record: parseConfigMapRecord(res.body) };
  }

  async function claimIdempotency({ caller, idempotencyKey, fingerprint, runId }) {
    const cmName = idempotencyConfigMapName(caller, idempotencyKey);
    const payload = { caller, idempotencyKey, fingerprint, runId };
    const res = await kube.request("POST", base, buildIdempotencyConfigMap(cmName, payload, { namespace, naming }));
    if (res.status >= 200 && res.status < 300) return { ok: true, created: true, runId, fingerprint };
    if (res.status !== 409) throw httpError(res.body?.message || `kubernetes ${res.status}`, 502, "kubernetes_error");
    const existing = await kube.request("GET", `${base}/${cmName}`);
    if (existing.status !== 200) throw httpError(`kubernetes ${existing.status}`, 502, "kubernetes_error");
    const parsed = JSON.parse(existing.body?.data?.[IDEM_KEY] || "{}");
    if (parsed.fingerprint !== fingerprint) return { ok: false, code: "idempotency_conflict", existingRunId: parsed.runId || null };
    return { ok: true, created: false, runId: parsed.runId, fingerprint: parsed.fingerprint };
  }

  async function releaseIdempotency({ caller, idempotencyKey }) {
    const cmName = idempotencyConfigMapName(caller, idempotencyKey);
    await kube.request("DELETE", `${base}/${cmName}`).catch(() => {});
  }

  return { get, list, create, replace, claimIdempotency, releaseIdempotency };
}

export function createMemoryRoleRunStore() {
  const records = new Map();
  const idems = new Map();
  let rvSeq = 1;

  return {
    async get(runId) {
      if (!isRoleRunName(runId)) return null;
      return clone(records.get(runId) || null);
    },
    async list() {
      return [...records.values()].map(clone);
    },
    async create(record) {
      if (records.has(record.runId)) return { ok: false, code: "already_exists" };
      const stored = clone({ ...record, kubeResourceVersion: String(rvSeq++) });
      records.set(record.runId, stored);
      return { ok: true, record: clone(stored) };
    },
    async replace(nextRecord, { expectedKubeResourceVersion = null } = {}) {
      const existing = records.get(nextRecord.runId);
      if (!existing) return { ok: false, code: "missing_record" };
      const rv = expectedKubeResourceVersion ?? nextRecord.kubeResourceVersion;
      if (!rv || String(rv) !== String(existing.kubeResourceVersion)) {
        return { ok: false, code: "revision_conflict" };
      }
      const stored = clone({ ...nextRecord, kubeResourceVersion: String(rvSeq++) });
      records.set(nextRecord.runId, stored);
      return { ok: true, record: clone(stored) };
    },
    async claimIdempotency({ caller, idempotencyKey, fingerprint, runId }) {
      const key = idempotencyConfigMapName(caller, idempotencyKey);
      const existing = idems.get(key);
      if (!existing) {
        idems.set(key, { caller, idempotencyKey, fingerprint, runId });
        return { ok: true, created: true, runId, fingerprint };
      }
      if (existing.fingerprint !== fingerprint) return { ok: false, code: "idempotency_conflict", existingRunId: existing.runId };
      return { ok: true, created: false, runId: existing.runId, fingerprint: existing.fingerprint };
    },
    async releaseIdempotency({ caller, idempotencyKey }) {
      idems.delete(idempotencyConfigMapName(caller, idempotencyKey));
    },
  };
}
