// Optional proxy routes from pi-web to prime-runner (PI_WEB_PRIME_RUNNER_URL) plus direct
// worker /memory fallback so read-only canonical memory works even before prime-runner is live.

const NAME_RE = /^[a-z0-9]([a-z0-9.-]{0,61}[a-z0-9])?$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const RUN_ID_RE = /^[a-zA-Z0-9_-]{3,80}$/;

export function createPrimeRunnerClient({ baseUrl = "", token = "", fetchImpl = globalThis.fetch } = {}) {
  const root = String(baseUrl || "").trim().replace(/\/+$/, "");
  const bearer = String(token || "").trim();
  if (!root) return null;

  async function req(method, p, body = undefined) {
    const headers = {
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    };
    const res = await fetchImpl(`${root}${p}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let json = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    return { status: res.status, body: json };
  }

  return { req, baseUrl: root };
}

export function primeRunnerClientFromEnv(env = process.env, opts = {}) {
  return createPrimeRunnerClient({
    baseUrl: env.PI_WEB_PRIME_RUNNER_URL || "",
    token: env.PI_WEB_PRIME_RUNNER_TOKEN || env.PRIME_RUNNER_TOKEN || "",
    ...opts,
  });
}

export function registerPrimeRunnerRoutes(api, { primeRunner = null, remote = null } = {}) {
  const unavailable = c => c.json({ error: "prime_runner_unconfigured", message: "PI_WEB_PRIME_RUNNER_URL is not configured." }, 503);

  api.get("/prime-runner/overview", async c => {
    if (!primeRunner) return c.json({ configured: false, primes: [], runs: [] });
    try {
      const primeFilter = c.req.query("prime");
      const runsPath = primeFilter && NAME_RE.test(primeFilter)
        ? `/v1/runs?prime=${encodeURIComponent(primeFilter)}&limit=30`
        : "/v1/runs?limit=30";
      const [pRes, rRes] = await Promise.all([
        primeRunner.req("GET", "/v1/primes"),
        primeRunner.req("GET", runsPath),
      ]);
      return c.json({
        configured: true,
        primes: pRes.status < 300 ? (pRes.body?.primes || []) : [],
        runs: rRes.status < 300 ? (rRes.body?.runs || []) : [],
        ...(pRes.status >= 300 ? { error: pRes.body?.error || `status_${pRes.status}` } : {}),
      });
    } catch (error) {
      return c.json({ configured: true, primes: [], runs: [], error: error?.message || "prime_runner_unreachable" }, 502);
    }
  });

  api.post("/prime-runner/primes/:name/run", async c => {
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ error: "invalid_prime" }, 400);
    if (!primeRunner) return unavailable(c);
    const body = await c.req.json().catch(() => ({}));
    const res = await primeRunner.req("POST", `/v1/primes/${encodeURIComponent(name)}/run`, body);
    return c.json(res.body, res.status);
  });

  api.post("/prime-runner/primes/:name/workflows/:workflow/run", async c => {
    const name = c.req.param("name");
    const workflow = c.req.param("workflow");
    if (!NAME_RE.test(name) || !NAME_RE.test(workflow)) return c.json({ error: "invalid_name" }, 400);
    if (!primeRunner) return unavailable(c);
    const body = await c.req.json().catch(() => ({}));
    const res = await primeRunner.req("POST", `/v1/workflows/${encodeURIComponent(name)}/${encodeURIComponent(workflow)}/run`, body);
    return c.json(res.body, res.status);
  });

  api.post("/prime-runner/primes/:name/consolidate", async c => {
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ error: "invalid_prime" }, 400);
    if (!primeRunner) return unavailable(c);
    const body = await c.req.json().catch(() => ({}));
    const res = await primeRunner.req("POST", `/v1/primes/${encodeURIComponent(name)}/consolidate`, body);
    return c.json(res.body, res.status);
  });

  api.post("/prime-runner/runs/:id/approve", async c => {
    const id = c.req.param("id");
    if (!RUN_ID_RE.test(id)) return c.json({ error: "invalid_run_id" }, 400);
    if (!primeRunner) return unavailable(c);
    const body = await c.req.json().catch(() => ({}));
    const res = await primeRunner.req("POST", `/v1/runs/${encodeURIComponent(id)}/approve`, body);
    return c.json(res.body, res.status);
  });

  api.post("/prime-runner/runs/:id/reject", async c => {
    const id = c.req.param("id");
    if (!RUN_ID_RE.test(id)) return c.json({ error: "invalid_run_id" }, 400);
    if (!primeRunner) return unavailable(c);
    const body = await c.req.json().catch(() => ({}));
    const res = await primeRunner.req("POST", `/v1/runs/${encodeURIComponent(id)}/reject`, body);
    return c.json(res.body, res.status);
  });

  api.post("/prime-runner/runs/:id/cancel", async c => {
    const id = c.req.param("id");
    if (!RUN_ID_RE.test(id)) return c.json({ error: "invalid_run_id" }, 400);
    if (!primeRunner) return unavailable(c);
    const res = await primeRunner.req("POST", `/v1/runs/${encodeURIComponent(id)}/cancel`);
    return c.json(res.body, res.status);
  });

  api.get("/prime-runner/primes/:name/memory", async c => {
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ error: "invalid_prime" }, 400);
    if (primeRunner) {
      const res = await primeRunner.req("GET", `/v1/primes/${encodeURIComponent(name)}/memory`);
      return c.json(res.body, res.status);
    }
    if (remote?.workerGet) {
      const res = await remote.workerGet(name, "/memory");
      return c.json(res.body || { configured: false, core: null, topics: [], inboxCount: 0 }, res.status >= 300 ? 200 : res.status);
    }
    return c.json({ configured: false, core: null, topics: [], inboxCount: 0 });
  });

  api.get("/prime-runner/primes/:name/memory/topics/:slug", async c => {
    const name = c.req.param("name");
    const slug = c.req.param("slug");
    if (!NAME_RE.test(name) || !SLUG_RE.test(slug)) return c.json({ error: "invalid_params" }, 400);
    if (primeRunner) {
      const res = await primeRunner.req("GET", `/v1/primes/${encodeURIComponent(name)}/memory/topics/${encodeURIComponent(slug)}`);
      return c.json(res.body, res.status);
    }
    if (remote?.workerGet) {
      const res = await remote.workerGet(name, `/memory/topics/${encodeURIComponent(slug)}`);
      return c.json(res.body || { error: "topic_not_found" }, res.status);
    }
    return c.json({ error: "memory_unavailable" }, 404);
  });
}
