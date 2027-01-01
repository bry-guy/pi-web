# workspaced

The control plane. It creates, wakes, sleeps and deletes one worker per project and proxies web's requests to them. It is `node workspaced/index.js` from the same pi-web image, on port 3150. It is the only component that needs a Kubernetes client, and the most privileged one: it can do whatever its largest grant allows.

web can also run it inside itself: with `PI_WEB_WORKSPACED_URL=local`, web builds the same gateway with the `local` provider and calls it in-process (no port, a random token), with workers under `PI_WEB_HOME/workspaces`. See [web](web.md).

## Providers

| `WORKSPACED_PROVIDER` | Workers are | Isolation |
| --- | --- | --- |
| `local` (default) | Child processes in workspaced's container, state under `WORKSPACED_ROOT` | None: one user, one HOME, one trust zone. Grants are recorded, not enforced |
| `kubernetes` | A Deployment, Service and PVC named `ws-<project>` each | Own pod, volume and ServiceAccount, enforced grants, NetworkPolicy-ready labels |

## Configure

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3150` | Listen port |
| `WORKSPACED_TOKEN` | unset | Legacy shared bearer token, accepted as caller `legacy` with full rights while set. Use for the changeover only |
| `WORKSPACED_CALLERS_DIR` | unset | Directory with one Secret file per caller (`pi-web`, `prime-runner`, `mac`, `tau`), file name = caller name, content = token (at least 32 characters, unique). Read per request so rotated Secrets need no restart |
| `WORKSPACED_AUTH` | `token` | `network` drops the token and trusts a NetworkPolicy that admits only web (caller `local`). Use it only where policies are enforced |
| `WORKSPACED_DM_TOKEN` | unset (off) | Opens the [worker DM](#worker-dms) port and is the bearer token it requires. At least 16 characters |
| `WORKSPACED_DM_PORT` | `3151` | Worker DM port |
| `WORKSPACED_MAX_AWAKE` | `3` | Soft target for concurrent workers. Waking another puts the least recently used idle one to sleep (never a pinned or busy one). `0` disables this target. Separately, the minute sweep stops even busy OpenShell roles after two hours awake. It uses the Ready transition when available, otherwise first observation (which resets on workspaced restart). Primes and chats have no such deadline. Sleeping keeps the volume; background processes stop unless the project is pinned *Keep awake* |
| `WORKSPACED_IDLE_MINUTES` | `0` (off) | Optionally also sleep any worker after this long without use |
| `WORKSPACED_GRANTS` | `{"default":{"anyProject":true}}` | Grant shapes as JSON, see below |
| `WORKSPACED_ROOT` | `~/.pi-workspaced` | local: where workers' state lives |
| `WORKSPACED_NAMESPACE` | `pi-workspaced` | kubernetes: home namespace for workers |
| `WORKSPACE_IMAGE` | `ghcr.io/bry-guy/pi-web:latest` | worker image. workspaced follows a tag's digest (checked every 10 minutes); a digest pins it. The registry must allow anonymous pulls |
| `WORKSPACE_IMAGE_PULL_SECRET` | unset | kubernetes: pull Secret name |
| `WORKSPACE_STORAGE` / `WORKSPACE_STORAGE_CLASS` | `20Gi` / cluster default | kubernetes: each worker's PVC |
| `WORKSPACE_ENV_CONFIGMAP` | unset | kubernetes: ConfigMap loaded into every worker's environment, e.g. `PI_WEB_PRESTART_COMMAND` |
| `WORKSPACE_CPU_REQUEST` / `WORKSPACE_MEMORY_REQUEST` | `250m` / `512Mi` | kubernetes: each worker's requests. Empty unsets |
| `WORKSPACE_CPU_LIMIT` / `WORKSPACE_MEMORY_LIMIT` | unset / `4Gi` | kubernetes: each worker's limits. Empty unsets. Existing workers pick up changes when they next move to a new image |
| `WORKSPACED_MANAGED_BY` | `pi-web-workspaced` | kubernetes and openshell: `managed-by` value on every worker |
| `WORKSPACED_LABEL_PREFIX` | `pi-web.dev` | kubernetes: prefix of the `workspace`, `repository`, `grant`, `score`, `keep-awake` and `egress` labels and annotations |
| `WORKSPACED_SECRET_PREFIX` | `pi-web` | kubernetes: model auth Secret `<prefix>-model-auth` (mounted at `/run/secrets/<prefix>-model`) and `workspaced`-only OAuth source Secret `<prefix>-model-auth-oauth` |
| `WORKSPACED_OWN_OAUTH` | unset (`0`) | When `1`/`true`, `workspaced` persists raw OAuth credentials in `<prefix>-model-auth-oauth`, refreshes expiring tokens every 5 minutes, and strips refresh tokens before publishing `<prefix>-model-auth` and feeding OpenShell |
| `WORKSPACED_OPENSHELL_PREFIX` | `pi-web` | openshell: prefix of sandbox labels and annotations |
| `WORKSPACED_HOME_DIR` / `WORKSPACED_WEB_DIR` / `WORKSPACED_AGENT_DIR` | `home` / `pi-web` / `pi-agent` | kubernetes and openshell: worker `HOME`, `PI_WEB_HOME` and `PI_CODING_AGENT_DIR` under `/data` |

The naming variables only matter for a cluster that already has workers: Deployment selectors, NetworkPolicies and running sandboxes match these values, so keep them fixed once workers exist.

workspaced's own ServiceAccount needs, in each worker namespace: create/get/list/patch/delete on Deployments, Services and PVCs, plus create/update on the model auth Secret `pi-web-model-auth` (with the default `WORKSPACED_SECRET_PREFIX`). When `WORKSPACED_OWN_OAUTH=1`, it also needs get/create/update on `pi-web-model-auth-oauth` in its home namespace only (never mounted into worker pods). It does not need to create ServiceAccounts, Roles or other Secrets.

For live CPU and memory in the sidebar, grant one more read: `get` and `list` on `pods` in apiGroup `metrics.k8s.io`, in each worker namespace (a namespaced Role and RoleBinding). Without it, or without metrics-server, usage shows as unavailable and nothing else changes. This repository ships no RBAC manifests; add the rule to your deployment's Role.

## Callers

With `WORKSPACED_CALLERS_DIR`, each caller has its own token. `pi-web` and the legacy `WORKSPACED_TOKEN` may do everything. `mac` and `tau` may list/read and create, wake, sleep, restart, reload, delete (with or without purge) and use `/api/*` only for role sandboxes (grants from `agent-grants`, not primes, chats or static grants). `prime-runner` may do the same plus consolidate for prime sandboxes, and may touch a role sandbox only when it sends `x-pi-prime: <prime>` and that prime's `roles` list names the sandbox's actual role. Unknown routes or workspaces, model-auth changes, grant changes, reset, pin, consolidate (for `mac`/`tau`), and purging a prime are refused with `403` `caller_not_allowed`. Tokens shorter than 32 characters or shared between callers disable those callers and log a warning. Auth `network` (embedded/local mode) is caller `local` with full rights.

Changeover: create the `workspaced-callers` Secret (keys `pi-web`, `prime-runner`, `mac`, `tau`); workspaced picks it up without a restart. Then switch each consumer to its own key (web's `PI_WEB_WORKSPACED_TOKEN` from `pi-web`, prime-runner's `WORKSPACED_TOKEN` from `prime-runner`, tau/mac from their keys), checking each works. Once all consumers use caller tokens, remove `WORKSPACED_TOKEN` from workspaced.

## Service dependencies

With `WORKSPACED_PROVIDER=kubernetes`, a repository's root `score.yaml` can declare resources (today: `postgres`). Each runs as a native sidecar in the worker's pod with its data on the worker's volume, and its connection settings reach the worker's environment. Users: [dependencies](dependencies.md). Design: [score-resources](score-resources.md).

## Grants

A grant says what a project's worker may hold. The deployer defines grants; a user picks one when adding a repository, and the sidebar shows it read-only. A repository-locked grant refuses other repositories, also when a worker wakes.

```json
{
  "default": { "anyProject": true, "description": "No secrets, internet only." },
  "deployer": {
    "repos": ["you/infra"],
    "serviceAccount": "infra-operator",
    "env": ["operator-env"],
    "namespace": "pi-workspaced",
    "egress": "open",
    "description": "Cluster access and deploy secrets for the infra repo only."
  }
}
```

| Field | Effect on the worker (kubernetes) |
| --- | --- |
| `anyProject` / `repos` | Who may use it; a `default` grant is required |
| `serviceAccount` | Pod ServiceAccount, token mounted. You create it and its RBAC |
| `env` | Secret names loaded with `envFrom` (optional, so they may be filled later) |
| `namespace` | Where the worker runs |
| `egress` | Value of the pod label `<WORKSPACED_LABEL_PREFIX>/egress` (`pi-web.dev/egress` by default), for your NetworkPolicies to match |

How Secrets get filled (kubectl, External Secrets, a CI job) is your choice. Workers never talk to a secret manager; they see plain environment variables.

## OpenShell sandboxes

A grant with `"provider": "openshell"` creates its workers as [OpenShell](https://github.com/ai-openshell/openshell) sandboxes (CLI 0.1.10) instead of Deployments, next to whatever `WORKSPACED_PROVIDER` runs. It is off unless `OPENSHELL_GATEWAY_ENDPOINT` is set; without it, creating a worker with such a grant fails with `501 provider_unconfigured`, and nothing else changes. workspaced drives the gateway with the `openshell` CLI (in the image) and keeps no record of its own: the gateway's sandbox list is the record.

| Variable | Default | Purpose |
| --- | --- | --- |
| `OPENSHELL_GATEWAY_ENDPOINT` | unset (off) | Gateway URL, e.g. `https://openshell.openshell.svc.cluster.local:8080`. Also where workspaced proxies sandbox workers. `https://` means mutual TLS (below) |
| `OPENSHELL_GATEWAY` | unset | Gateway name: the CLI's config entry, and where the client bundle lives. Required with `https://` |
| `XDG_CONFIG_HOME` | `$HOME/.config` | Where the CLI and workspaced look for `openshell/gateways/<OPENSHELL_GATEWAY>/mtls/` |
| `OPENSHELL_WORKSPACE` | `default` | OpenShell workspace for the sandboxes and their PVCs' attach label |
| `OPENSHELL_NAMESPACE` | `openshell` | Namespace the gateway puts sandboxes in; workers' PVCs go there |
| `OPENSHELL_SERVICE_DOMAIN` | `openshell.localhost` | Host the gateway routes exposed services by: `<workspace>--ws-<name>.<domain>[:port]` |
| `OPENSHELL_BIN` | `openshell` | CLI path |

`WORKSPACE_IMAGE`, `WORKSPACE_STORAGE` and `WORKSPACE_STORAGE_CLASS` apply as for Deployment workers. Other `OPENSHELL_*` variables the CLI reads (such as `OPENSHELL_GATEWAY_INSECURE`) pass through.

With an `https://` endpoint, workspaced proxies worker traffic and health checks over TLS with the CLI's client bundle: `ca.crt` (the gateway's CA), `tls.crt` and `tls.key` in `$XDG_CONFIG_HOME/openshell/gateways/$OPENSHELL_GATEWAY/mtls/`, the keys of the chart's `openshell-client-tls` Secret. It checks the files at most every 30 s and re-reads them when they change, so a rotated, remounted Secret is picked up without a restart. A missing or broken bundle is one log line at startup (and one when it is fixed); meanwhile sandbox workers answer `502 openshell_tls_unavailable` and nothing else is affected. The certificate is checked against the endpoint's host name, not the `Host` header the gateway routes by.

workspaced lists sandboxes in the background (every 10 s, and right after it creates, removes, sleeps or wakes one), so listing and routing never wait on the CLI. A gateway that can't be reached keeps the last list and logs once when it goes away and once when it is back.

A sandbox worker is `ws-<name>`: the worker image running `node /app/server/index.js`, the PVC `ws-<name>` at `/data` (created with the labels OpenShell requires, or used as is if it exists), port 3141 exposed through the gateway, and a policy: `/app` and the system read-only, `/data` and `/tmp` read-write, and no network except the grant's `egress` and the rules below.

What it gets: the variables of `workerEnv` (paths, port, project; the same `HOME` and `PI_*` layout as a Deployment worker), `HOST=127.0.0.1`, `PI_WEB_SANDBOX=1` (a worker in a sandbox offers no role runner), the grant's `environment`, its `packages` as `PI_WEB_PACKAGES`, the model login (below), and the credentials of the grant's gateway `providers`, as placeholders the gateway swaps for real values on the way out. What it does not get: the `WORKSPACE_ENV_CONFIGMAP` ConfigMap and Secret (so no `PI_SYNC_TOKEN` or prestart command), grant Secrets, a ServiceAccount token, a GitHub login, a dotfiles profile, or any provider the grant does not name (`--no-auto-providers`).

```json
"agent": { "anyProject": true, "provider": "openshell",
  "egress": [{ "host": "github.com", "port": 443 },
             { "host": "loki.observability.svc.cluster.local", "port": 3100, "access": "read-only" }],
  "providers": ["agent-github"],
  "environment": { "TZ": "UTC" },
  "packages": ["npm:@gotgenes/pi-anthropic-auth@3.4.4"] }
```

The `labrat` grant in `deploy/k8s/workspaced/grants.json` is the production example: Claude through the gateway (the model login below); the cluster read through the `labrat-kube` relay (a `kubectl proxy` that only serves GET, reached by an egress rule and `KUBERNETES_MASTER`; the sandbox holds no cluster credential); Prometheus and Loki through `read-only` egress rules (`PROMETHEUS_URL`, `LOKI_URL`); the Seerr, ROMarr and Questarr APIs through the gateway providers `labrat-seerr`, `labrat-romarr` and `labrat-questarr`, whose keys the sandbox sees only as placeholders in `SEERR_API_KEY`, `ROMARR_API_KEY` and `QUESTARR_API_KEY` (URLs in `SEERR_URL`, `ROMARR_URL`, `QUESTARR_URL`); and read-only access to the private `bry-guy/infra` repository through the gateway provider `labrat-github`, whose read-only token the sandbox sees only as a placeholder in `GITHUB_TOKEN` (the repository is named in `INFRA_REPO`; the profile covers `api.github.com` read-only and clone/fetch from `github.com`). A service reached through a provider needs no egress rule: the provider's profile carries its endpoints. No GitHub write access, no other network.

| Field (OpenShell grants only; others refuse them) | Effect |
| --- | --- |
| `egress` | Each endpoint becomes a `rest`, `enforce` rule for `binaries` (default `/usr/local/bin/node`, which covers every process the worker starts). `allowEncodedSlash` is for npm scoped packages. `access` is the gateway's method preset: `read-only` (GET, HEAD, OPTIONS), `read-write` (adds POST, PUT, PATCH; no DELETE) or `full` (every method, the default); anything else is refused. The sandbox resolver has no search domains, so name cluster hosts in full |
| `providers` | Gateway provider names, each attached with `--provider`. You create them on the gateway first: workspaced does not check them, and creating a sandbox whose grant names a provider the gateway lacks fails. The model logins (`pi-web-anthropic`, `pi-web-google-ai-ultra`, `pi-web-openai-codex`, `pi-web-openrouter`, `pi-web-gemini`) are attached by workspaced and may not be listed |
| `environment` | Plain, non-secret variables (`--env`). Names starting with `OPENSHELL_` (the CLI's) and the ones workspaced sets are refused |
| `packages` | pi package sources the worker loads on top of its config (a sandbox worker has no dotfiles profile). Any `npm:` source adds a `registry.npmjs.org` rule |
| `middlewares` | Supervisor middleware registered on the gateway, each `{middleware, hosts, config?}`, run in list order on those hosts (`network_middlewares`). [openshell-oauth-middleware](https://github.com/bry-guy/openshell-oauth-middleware) is one |
| `role` | `<repo>/<role>`: this grant is that role's worker for `role_agent` (see [Role runs](web.md#role-runs)). Refused with `anyProject`; list each allowed caller in `repos` as `project:<calling project>-<grant name>` |

An OpenShell grant may not set `namespace`, `serviceAccount` or `env`. An unknown field in any grant logs one warning and is ignored.

### Model login

With `WORKSPACED_OWN_OAUTH=1`, `workspaced` owns OAuth token refresh directly (decoupling `prime-runner` and `tau`/`writ --remote` from `pi-web`). `PUT /v1/model-auth` (full replace) or `PATCH /v1/model-auth` (additive provider seed) stores the raw OAuth credentials in `<prefix>-model-auth-oauth` (home namespace only; `model-auth-oauth.json` `0600` in local mode), refreshes any OAuth credential with less than 30 minutes left every 5 minutes via Pi's `ModelRuntime`, persists rotated refresh tokens before publishing, and strips `refresh` tokens (`refreshed-by-workspaced`) before writing `<prefix>-model-auth` and feeding the OpenShell gateway provider `pi-web-anthropic`. `GET /v1/model-auth/status` returns metadata only (provider ids, types, expiry timestamps, `hasRefresh`, `dirtyPersist`, `lastRefreshAt`, `lastError`) — never token values. When `WORKSPACED_OWN_OAUTH` is unset, `workspaced` passes through whatever `PUT /v1/model-auth` receives (legacy mode while `pi-web` refreshes). On each published model login, workspaced takes the `anthropic` OAuth entry's access token (skipped, with a log line, when missing or expired) and stores it in the gateway provider `pi-web-anthropic`: the first time it imports the profile `workspaced/pi-web-anthropic.yaml` if the gateway lacks it and creates the provider, later it runs `provider update` in place. The token reaches the CLI only through its environment, never its arguments, logs or error text, and an unchanged token makes no call. This runs in the background: the request never waits on the CLI, and a failure is logged and never fails storing the login for Deployment workers.

A sandbox created while a login is stored (by this process, or by an earlier one: the provider is on the gateway) gets `--provider pi-web-anthropic`, a rule for `api.anthropic.com:443`, and `PI_ANTHROPIC_PLACEHOLDER_FILE=/data/pi-agent/openshell-placeholder` (under `WORKSPACED_AGENT_DIR`). With that variable the worker writes an `auth.json` whose Claude access token is the marker `sk-ant-oat01-openshell` (no real token in the sandbox) and loads `server/extensions/openshell-oauth.js`, which sends the gateway's placeholder in its place. Placeholders are versioned and a running process keeps the one it started with, so workspaced writes the current one to that file with one `sandbox exec` per running sandbox after each stored login, every 5 minutes, and right after it creates or wakes a sandbox; the extension reads the file on every request. Create and wake wait up to 20 seconds for that write before the worker is reported ready, since the file from before it slept may hold a placeholder that no longer resolves; after a workspaced restart they ask the gateway whether the provider exists rather than waiting for web's next login. A failed feed is retried after 5, 15 and 45 seconds, then every 5 minutes; while the last feed failed (or none has run since workspaced started), creating or waking a sandbox first feeds again and waits up to 20 seconds, joining the attempt already queued or running (one that starts early takes the place of the pending retry), and a sandbox that still has no current login is logged once and woken anyway. The 45-second wake budget for the worker to answer starts after these waits (at most 40 s). `provider update --wait` exits non-zero when an attached sandbox (a stopped one, say) does not confirm the update in time, after the gateway has stored it; workspaced counts that as stored and logs one line. Placeholder write failures are logged and retried on the next pass. A sandbox created before any login reached the gateway has no model; remove and re-add the project once web has shared one (web shares a login when it changes, so after a workspaced restart the first one may come at the next refresh).

The same applies to each login in `server/sandbox-models.js`: `anthropic`, `google-ai-ultra` and `openai-codex`. Each has its own gateway provider (`workspaced/pi-web-*.yaml`), marker and placeholder, and one that is missing, expired or used up does not affect the others. ChatGPT requests also carry the account ID (`PI_CODEX_ACCOUNT_ID`, an identifier) and use SSE, since the placeholder is only swapped into `fetch` requests. `antigravity` runs through the `agy` command with its own gateway sign-in (`agy-google` + `oauth` middleware).

**API keys** are the logins workspaced does not feed: you store them on the gateway yourself, and workspaced never holds them. Each is optional.

| Provider | Variable | A sandbox may call |
| --- | --- | --- |
| `pi-web-openrouter` | `OPENSHELL_OPENROUTER_PLACEHOLDER` | `openrouter.ai`, any model: give the key a credit limit |
| `pi-web-gemini` | `OPENSHELL_GEMINI_PLACEHOLDER` | `gemini-3.5-flash-lite` on the metered Gemini API, nothing else. Not the Google AI Ultra login, which has its own provider on the same host |

Create a provider with its profile from the image, passing the key in the CLI's environment (never as an argument):

```sh
# in the workspaced container, with OPENSHELL_OPENROUTER_PLACEHOLDER set to the key for these commands only
# (same pattern for pi-web-gemini with OPENSHELL_GEMINI_PLACEHOLDER)
openshell profile import -f /app/workspaced/pi-web-openrouter.yaml
openshell provider create --name pi-web-openrouter --type pi-web-openrouter --credential OPENSHELL_OPENROUTER_PLACEHOLDER
# rotate (omit --wait: it fails on stopped sandboxes after storing the key):
# openshell provider update pi-web-openrouter --credential OPENSHELL_OPENROUTER_PLACEHOLDER
```

workspaced looks for both at start, every 5 minutes, and before it creates a sandbox. Once one is there, every new sandbox gets it (with its network rule and placeholder, like the other logins), and existing ones count as outdated, so they are recreated on the same disk when idle or next woken. Without it nothing is attached and the tiers skip that model.

Workers also load a built-in `server/extensions/model-tiers.js` extension (unless a user's profile already loads its own `model-tiers`), registering `tier/main`, `tier/advisor`, `tier/subagent` and `tier/notary` so prime turns fail over across signed-in subscriptions and persist cooldowns under `PI_CODING_AGENT_DIR`. `tier/notary` (small background calls) runs `gemini-3.5-flash-lite` on the Gemini API first, then DeepSeek on OpenRouter (sent to the cheapest host first), Claude Haiku, `gpt-6-luna` and Claude Sonnet, all without thinking (`gemini-3.5-flash-lite` cannot turn it off and uses its lowest level, minimal).

Memory consolidation runs in its own one-shot sandbox, because workers mount canonical memory read-only. It calls models through pi's `ModelRuntime` with the same logins (and `agy-google` when the workspace's grant attaches it). It tries the asked-for model or `tier/*` first and then the notary tier, moving on when a model fails, and skips failed ones for a while afterwards.

Sleep is `sandbox stop` (the disk stays), wake is `sandbox start`, restart is both, reset also recreates the PVC, delete removes the sandbox and, when purged, the PVC. OpenShell also makes a `/sandbox` PVC (`workspace-default--ws-<name>`) for each sandbox and deletes it with the sandbox. A worker whose main process exits is restarted by OpenShell (`--restart-policy on-failure`, about 6 s on the same disk); one that keeps failing shows as failed, with the failing condition as its message, until restarted. Create returns once OpenShell accepts the sandbox (about 7 s); the worker answered 6 to 27 s after create in the tests. The first request or wake first waits for the model login (up to 20 s for the placeholder write, plus up to 20 s for a feed when the last one failed; see above), then up to 45 s for the worker to answer before answering 503. Such a worker keeps its grant (change it by removing and re-adding the project), has no score resources, and does not move to a new image on its own.

The deployer adds:

- The `openshell-client-tls` Secret (copied into workspaced's namespace) mounted at `$XDG_CONFIG_HOME/openshell/gateways/$OPENSHELL_GATEWAY/mtls/`, with `OPENSHELL_GATEWAY` and `XDG_CONFIG_HOME` set to match. Mount the Secret as a directory (not `subPath`), or rotations never reach the pod.
- RBAC for workspaced's ServiceAccount in `OPENSHELL_NAMESPACE`: get, create, delete on `persistentvolumeclaims`.
- NetworkPolicy: egress from workspaced to the gateway's port 8080, and ingress to the gateway from workspaced (the spike's policy admits only its own namespace).
- Gateway chart value `server.drivers.kubernetes.allowDriverConfig`, and the worker image pull secret in that namespace. (The plaintext spike also set `server.auth.allowUnauthenticatedUsers`; the mTLS gateway does not need it.)

Not done yet: a GitHub login and grant Secrets for sandbox workers (`setGitHubAuth` skips them), a test against the real mTLS gateway (the TLS path is tested against a local server only), pins that survive a workspaced restart, resource limits, and usage figures.

## Worker DMs

The [switchboard](https://github.com/bry-guy/switchboard) relay can send one-way messages from trusted sessions into running OpenShell workers. It uses its own port and token, which give it these two routes and nothing else:

- `GET /v1/dm/workers` → `{ workers: [{ workspace, provider, role, state }] }`, from what workspaced already knows. No worker is asked.
- `POST /v1/dm/workers/:name/send` with `{ from, text, messageId, sessionId? }` → `{ status }`: `accepted`, `not_running` (a DM never wakes a worker) or `unavailable` (not an OpenShell worker, or more than 30 DMs in a minute).

Without `sessionId`, the DM goes to the session that is working, else to the one used last. It arrives as a follow-up prompt that names its sender and says no reply is possible.

Workers are untrusted, so `accepted` is sent before the worker is contacted and only means that it was running. Whether the DM arrived is in workspaced's log, never in an answer; otherwise a worker could signal to trusted sessions through it.

## API

All routes need a caller bearer token (`WORKSPACED_CALLERS_DIR`, or the legacy `WORKSPACED_TOKEN`). `GET /v1/workspaces` (add `?detail=1` for `busy`, `lastUsed`, `usage` per workspace and `usageAvailable`; usage is `{cpuMillicores, memoryBytes}` from metrics-server, or from `ps` for the local provider, which reports one process and its CPU averaged over its life), `POST /v1/workspaces` (`{"repository": …, "grant"?: …}`, `{"project": "<name>"}` for a pi project's worker, or `{"chats": true}` for the repository-less `chats` worker), `DELETE /v1/workspaces/:name`, `POST …/:name/wake`, `POST …/:name/sleep` (409 `workspace_busy` for a busy worker unless `?force=1`), `PUT …/:name/pin`, `PUT …/:name/grant`,
`POST …/:name/restart` (new pods, same volume; the worker stays awake and re-runs `PI_WEB_PRESTART_COMMAND`), `POST …/:name/reset` (wipes the volume: scale to 0, drop the PVC, recreate it, scale up; body must be `{"confirm": "<name>"}` or `400`; the project must be added again afterwards), `POST …/:name/reload` (re-fetches the Pi profile and dotfiles resources and reloads Pi; never wakes a sleeping worker, `409 asleep`). Restart, reset and sleep refuse a busy worker with `409 workspace_busy` unless `?force=1`; reload's busy case is the worker's `409 pi_configuration_busy`. Restart and reset also refuse sleeping workers with `409 asleep`.
 `GET /v1/grants`, `GET /v1/model-auth/status`, `PUT /v1/model-auth`, `PATCH /v1/model-auth`, and `/w/:name/*`, which proxies to the worker. Requests to a sleeping worker wake it and wait about 45 s, or return `503 workspace_starting` with `Retry-After`. A worker that cannot start (crash loop, out of memory, no node can schedule it, a worker that has not started after 3 minutes) returns `503 workspace_failed` with a `problem` right away, and `GET /v1/workspaces` reports the same `problem` per worker. Wakes run one at a time so start-up memory spikes don't stack.

The web server exposes the same to the settings page, under `/api`: `GET /api/remote-workspaces` → `{ usageAvailable, workspaces: [{ name, repository, state, ready, keepAwake, busy, lastUsed, resources, usage, grant: { name, description, namespace, serviceAccount, egress, env } }] }` (`env` lists Secret names only); `POST /api/remote-workspaces/:name/restart|reset|reload|sleep` (add `?force=1` for a busy worker; reset takes `{"confirm": "<name>"}`), answering with workspaced's status and body; `DELETE /api/remote-workspaces/:name` (deletes the worker, keeping its volume unless `?purge=1`); and `POST /api/remote-workspaces/reload` → `{ results: [{ name, ok, status, error }] }` for every awake worker.
