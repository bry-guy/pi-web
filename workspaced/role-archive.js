// Control-plane pull archive and independent reader for disposable role runs (B4.5).
// Stores session transcripts and a generation-bound manifest in Garage (role-run-archives)
// using path-style AWS Signature Version 4 over node:crypto + fetch (no SDK dependency).
import { createHash, createHmac } from "node:crypto";
import { upstreamFetch } from "./lifecycle.js";

const sha256Hex = data => createHash("sha256").update(data).digest("hex");
const hmac = (key, data) => createHmac("sha256", key).update(data).digest();

function encodeS3Path(path) {
  return path.split("/").map(seg =>
    encodeURIComponent(seg).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`),
  ).join("/");
}

function amzTimestamps(date) {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

export function signS3Request({ method, url, region, accessKeyId, secretAccessKey, body = "", contentType = null, now = () => new Date() }) {
  const parsed = new URL(url);
  const payload = typeof body === "string" || body instanceof Uint8Array ? body : Buffer.from(body || "");
  const payloadHash = sha256Hex(payload);
  const { amzDate, dateStamp } = amzTimestamps(now());
  const canonicalUri = encodeS3Path(parsed.pathname);
  const queryParams = [...parsed.searchParams.entries()].sort(([a, av], [b, bv]) => (a === b ? av.localeCompare(bv) : a.localeCompare(b)));
  const canonicalQuery = queryParams.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");

  const headerPairs = [
    ["host", parsed.host],
    ["x-amz-content-sha256", payloadHash],
    ["x-amz-date", amzDate],
  ];
  if (contentType) headerPairs.push(["content-type", contentType]);
  headerPairs.sort(([a], [b]) => a.localeCompare(b));
  const canonicalHeaders = headerPairs.map(([k, v]) => `${k}:${String(v).trim()}\n`).join("");
  const signedHeaders = headerPairs.map(([k]) => k).join(";");

  const canonicalRequest = [method.toUpperCase(), canonicalUri, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");

  const headers = {
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    ...(contentType ? { "content-type": contentType } : {}),
  };
  return { url: parsed.toString(), headers };
}

export function roleArchiveConfig(env = process.env) {
  const endpoint = String(env.ROLE_ARCHIVE_S3_ENDPOINT || "").trim().replace(/\/+$/, "");
  const bucket = String(env.ROLE_ARCHIVE_S3_BUCKET || "role-run-archives").trim();
  const region = String(env.ROLE_ARCHIVE_S3_REGION || "garage").trim() || "garage";
  const accessKeyId = String(env.ROLE_ARCHIVE_S3_ACCESS_KEY_ID || "").trim();
  const secretAccessKey = String(env.ROLE_ARCHIVE_S3_SECRET_ACCESS_KEY || "").trim();
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  return { endpoint, bucket, region, accessKeyId, secretAccessKey };
}

export function archiveKeys(runId, generation) {
  const prefix = `runs/${runId}/gen-${generation}`;
  return {
    prefix,
    manifestKey: `${prefix}/manifest.json`,
    sessionKey: sessionId => `${prefix}/sessions/${encodeURIComponent(sessionId)}.json`,
  };
}

function normalizeSessions(list) {
  return [...new Set((Array.isArray(list) ? list : []).filter(s => typeof s === "string" && s.trim()).map(s => s.trim()))].sort();
}

function sessionsEqual(a, b) {
  const left = normalizeSessions(a);
  const right = normalizeSessions(b);
  return left.length === right.length && left.every((v, i) => v === right[i]);
}

export function createS3RoleArchive(config, { fetchImpl = globalThis.fetch, workerFetch = upstreamFetch, now = () => Date.now(), timeoutMs = 15_000 } = {}) {
  if (!config) return null;
  const { endpoint, bucket, region, accessKeyId, secretAccessKey } = config;
  const objectUrl = key => `${endpoint.replace(/\/+$/, "")}/${bucket}/${key}`;

  async function s3Put(key, text, contentType = "application/json") {
    const signed = signS3Request({
      method: "PUT",
      url: objectUrl(key),
      region,
      accessKeyId,
      secretAccessKey,
      body: text,
      contentType,
      now: () => new Date(now()),
    });
    const res = await fetchImpl(signed.url, {
      method: "PUT",
      headers: signed.headers,
      body: text,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw Object.assign(new Error(`archive PUT ${key} failed (${res.status})`), { code: "archive_write_failed", status: res.status });
    return { key, sha256: sha256Hex(text) };
  }

  async function s3Get(key) {
    const signed = signS3Request({
      method: "GET",
      url: objectUrl(key),
      region,
      accessKeyId,
      secretAccessKey,
      now: () => new Date(now()),
    });
    const res = await fetchImpl(signed.url, {
      method: "GET",
      headers: signed.headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 404) return { ok: false, status: 404, text: null };
    if (!res.ok) return { ok: false, status: res.status, text: null };
    const text = await res.text();
    return { ok: true, status: res.status, text, sha256: sha256Hex(text) };
  }

  async function checkIdle(upstream) {
    try {
      const res = await workerFetch(`${upstream.url}/api/health`, {
        headers: upstream.headers,
        agent: upstream.agent,
        signal: AbortSignal.timeout(Math.min(timeoutMs, 5_000)),
      });
      if (!res.ok) return { reachable: false, busy: true };
      const body = await res.json().catch(() => null);
      if (!body || typeof body !== "object") return { reachable: false, busy: true };
      return { reachable: true, busy: body.busy === true };
    } catch {
      return { reachable: false, busy: true };
    }
  }

  // Control-plane pull archive: verifies worker is idle BEFORE and AFTER pulling
  // /api/state and every session transcript so in-flight turns never produce a receipt.
  async function pullArchive({ runId, workspaceName, generation, knownSessions = [], upstream }) {
    if (!runId || !Number.isFinite(generation) || generation <= 0 || !upstream || upstream.error) {
      return { ok: false, reason: "archive_precondition_failed" };
    }
    const before = await checkIdle(upstream);
    if (!before.reachable) return { ok: false, reason: "worker_unreachable" };
    if (before.busy) return { ok: false, reason: "worker_busy" };

    const stateRes = await workerFetch(`${upstream.url}/api/state`, {
      headers: upstream.headers,
      agent: upstream.agent,
      signal: AbortSignal.timeout(timeoutMs),
    }).catch(() => null);
    if (!stateRes?.ok) return { ok: false, reason: "worker_state_unavailable" };
    const stateBody = await stateRes.json().catch(() => null);
    const stateSessions = Array.isArray(stateBody?.sessions)
      ? stateBody.sessions.map(s => (typeof s === "string" ? s : s?.id)).filter(Boolean)
      : [];
    const sessions = normalizeSessions([...knownSessions, ...stateSessions]);

    const keys = archiveKeys(runId, generation);
    const sha256BySession = {};
    for (const sessionId of sessions) {
      const tRes = await workerFetch(`${upstream.url}/api/sessions/${encodeURIComponent(sessionId)}/transcript`, {
        headers: upstream.headers,
        agent: upstream.agent,
        signal: AbortSignal.timeout(timeoutMs),
      }).catch(() => null);
      if (!tRes?.ok) return { ok: false, reason: `transcript_unavailable:${sessionId}` };
      const transcript = await tRes.json().catch(() => null);
      if (!transcript || typeof transcript !== "object") return { ok: false, reason: `transcript_invalid:${sessionId}` };

      let jsonl = null;
      const eRes = await workerFetch(`${upstream.url}/api/sessions/${encodeURIComponent(sessionId)}/export?format=jsonl`, {
        headers: upstream.headers,
        agent: upstream.agent,
        signal: AbortSignal.timeout(timeoutMs),
      }).catch(() => null);
      if (eRes?.ok) jsonl = await eRes.text().catch(() => null);

      const sessionDoc = JSON.stringify({ runId, workspaceName, generation, sessionId, transcript, ...(jsonl !== null ? { jsonl } : {}) });
      const putRes = await s3Put(keys.sessionKey(sessionId), sessionDoc);
      sha256BySession[sessionId] = putRes.sha256;
    }

    // Re-check worker liveness/idle after pull to rule out a concurrent turn starting mid-pull.
    const after = await checkIdle(upstream);
    if (!after.reachable) return { ok: false, reason: "worker_unreachable_after_pull" };
    if (after.busy) return { ok: false, reason: "worker_busy_after_pull" };

    const transcriptRef = `s3://${bucket}/${keys.manifestKey}`;
    const archivedAt = now();
    const manifest = {
      version: 1,
      runId,
      workspaceName,
      generation,
      sessions,
      sha256BySession,
      transcriptRef,
      archivedAt,
    };
    const manifestPut = await s3Put(keys.manifestKey, JSON.stringify(manifest));
    const receipt = {
      runId,
      generation,
      sessions,
      transcriptRef,
      manifestKey: keys.manifestKey,
      manifestSha256: manifestPut.sha256,
      archivedAt,
    };
    return { ok: true, receipt, sessions };
  }

  // Independent archive reader: reads back manifest and every session payload from Garage
  // and verifies runId, generation, session set, transcriptRef, and content hashes.
  async function verifyArchive(receipt, { record } = {}) {
    if (!receipt || typeof receipt !== "object" || !receipt.transcriptRef) {
      return { ok: false, readable: false, reason: "missing_receipt" };
    }
    const manifestKey = receipt.manifestKey || parseTranscriptRef(receipt.transcriptRef, bucket);
    if (!manifestKey) return { ok: false, readable: false, reason: "invalid_transcript_ref" };

    const got = await s3Get(manifestKey).catch(() => ({ ok: false }));
    if (!got.ok || !got.text) return { ok: false, readable: false, reason: "manifest_unreadable" };
    if (receipt.manifestSha256 && got.sha256 !== receipt.manifestSha256) {
      return { ok: false, readable: false, reason: "manifest_sha256_mismatch" };
    }
    let manifest;
    try { manifest = JSON.parse(got.text); } catch { return { ok: false, readable: false, reason: "manifest_corrupt" }; }
    if (!manifest || typeof manifest !== "object") return { ok: false, readable: false, reason: "manifest_corrupt" };
    if (manifest.runId !== receipt.runId) return { ok: false, readable: false, reason: "manifest_run_mismatch" };
    if (manifest.generation !== receipt.generation) return { ok: false, readable: false, reason: "manifest_generation_mismatch" };
    if (manifest.transcriptRef !== receipt.transcriptRef) return { ok: false, readable: false, reason: "manifest_ref_mismatch" };
    if (!sessionsEqual(manifest.sessions, receipt.sessions)) return { ok: false, readable: false, reason: "manifest_sessions_mismatch" };
    if (record) {
      if (manifest.runId !== record.runId) return { ok: false, readable: false, reason: "record_run_mismatch" };
      if (manifest.generation !== record.generation) return { ok: false, readable: false, reason: "record_generation_mismatch" };
      if (!sessionsEqual(manifest.sessions, record.sessions)) return { ok: false, readable: false, reason: "record_sessions_mismatch" };
    }

    const keys = archiveKeys(manifest.runId, manifest.generation);
    for (const sessionId of normalizeSessions(manifest.sessions)) {
      const expectedHash = manifest.sha256BySession?.[sessionId];
      if (!expectedHash) return { ok: false, readable: false, reason: `missing_session_hash:${sessionId}` };
      const sGot = await s3Get(keys.sessionKey(sessionId)).catch(() => ({ ok: false }));
      if (!sGot.ok || !sGot.text || sGot.sha256 !== expectedHash) {
        return { ok: false, readable: false, reason: `session_unreadable:${sessionId}` };
      }
      let parsed;
      try { parsed = JSON.parse(sGot.text); } catch { return { ok: false, readable: false, reason: `session_corrupt:${sessionId}` }; }
      if (parsed?.runId !== manifest.runId || parsed?.sessionId !== sessionId || parsed?.generation !== manifest.generation) {
        return { ok: false, readable: false, reason: `session_binding_mismatch:${sessionId}` };
      }
    }

    return {
      ok: true,
      readable: true,
      runId: manifest.runId,
      generation: manifest.generation,
      sessions: normalizeSessions(manifest.sessions),
      transcriptRef: manifest.transcriptRef,
    };
  }

  async function readArchivedRun(recordOrRef) {
    const transcriptRef = typeof recordOrRef === "string"
      ? recordOrRef
      : recordOrRef?.transcriptRef || recordOrRef?.archiveReceipt?.transcriptRef || null;
    const manifestKey = (typeof recordOrRef === "object" ? recordOrRef?.archiveReceipt?.manifestKey : null)
      || parseTranscriptRef(transcriptRef, bucket);
    if (!manifestKey) return null;
    const got = await s3Get(manifestKey).catch(() => ({ ok: false }));
    if (!got.ok || !got.text) return null;
    let manifest;
    try { manifest = JSON.parse(got.text); } catch { return null; }
    const keys = archiveKeys(manifest.runId, manifest.generation);
    const sessions = {};
    for (const sessionId of normalizeSessions(manifest.sessions)) {
      const sGot = await s3Get(keys.sessionKey(sessionId)).catch(() => ({ ok: false }));
      if (!sGot.ok || !sGot.text) return null;
      if (manifest.sha256BySession?.[sessionId] && sGot.sha256 !== manifest.sha256BySession[sessionId]) return null;
      try { sessions[sessionId] = JSON.parse(sGot.text); } catch { return null; }
    }
    return { manifest, sessions };
  }

  return { config, pullArchive, verifyArchive, readArchivedRun };
}

function parseTranscriptRef(ref, expectedBucket) {
  if (typeof ref !== "string") return null;
  const match = /^s3:\/\/([^/]+)\/(.+)$/.exec(ref);
  if (!match) return null;
  if (expectedBucket && match[1] !== expectedBucket) return null;
  return match[2];
}
