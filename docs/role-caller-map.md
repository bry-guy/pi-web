# Role caller map and handle-migration plan (B4.1a)

Read-only survey of every client that starts, follows up, reads, proxies or cleans up
role sandboxes, the project-based lookups that collide today, the prime storage that must
stay persistent, and the tests each client needs before it uses a returned run handle
instead of searching by project (contract: `infra/docs/plans/role-run-isolation.md`).

Paths are relative to: `pi-web` = this repo, `prime-runner` =
`pi-web-ecosystem/repos/prime-runner`, `pi-projects` = `pi-web-ecosystem/repos/pi-projects`.

## 1. Caller inventory

### pi-web server (caller `pi-web`, token `WORKSPACED_TOKEN`)

| Operation | Path | workspaced endpoint | Ref |
|---|---|---|---|
| start role run | `POST /api/roles/runs` → `roleRuns.begin` | `POST /v1/workspaces` (if missing) | `server/role-runs.js:167`, `:129-131`, `:60-66` |
| wake worker | `ensure()` → `start()` | `POST /v1/workspaces/:name/wake` | `server/role-runs.js:74` |
| create session | `createSession` | `POST /v1/workspaces/:name/api/projects/pp-<project>/sessions` | `server/role-runs.js:98` |
| model + prompt | `run` | `POST .../api/sessions/:id/model`, `/message` | `server/role-runs.js:116-118` |
| status/read | `GET /api/roles/runs/:id` | in-process `runs` Map only (TTL 10 min) | `server/role-runs.js:169-172`, `:6`, `:124` |
| models | `GET /api/roles/models` | `GET /v1/grants` + `GET /v1/workspaces`; `.../api/models` | `server/role-runs.js:166`, `:48`, `:152` |
| proxy (all worker API) | `/remote-workspaces*` | `/v1/workspaces/:name/api/*` via `workerPath` | `server/remote-workspaces.js:187`, `:183-186`, `:804` |
| wake | `POST /api/remote-workspaces/:name/wake` | `POST /v1/workspaces/:name/wake` | `server/remote-workspaces.js:800`, `:438` |
| reload | `POST /api/remote-workspaces/reload` | `POST /v1/workspaces/:name/reload` | `server/remote-workspaces.js:802`, `:417`, `:390` |
| liveness/cleanup | internal sweep | `POST .../sleep`, `.../restart`, `GET /v1/workspaces?detail=1` | `server/remote-workspaces.js:390`, `:389-391` |
| delete/purge | `DELETE /api/remote-workspaces/:name` | `DELETE /v1/workspaces/:name[?purge=1]` | `server/remote-workspaces.js:767`, `:425` |
| pin/grant | `PUT /api/remote-workspaces/:name/{pin,grant}` | `PUT /v1/workspaces/:name/{pin,grant}` | `server/remote-workspaces.js:384`, `:474` |
| follow-ups | forbidden on web side | — | `server/remote-workspaces.js:774-775` |

### prime-runner (caller `prime-runner`, `x-pi-prime` header)

| Operation | Method | workspaced endpoint | Ref |
|---|---|---|---|
| list workers | `listWorkspaces` | `GET /v1/workspaces` | `prime-runner/src/workspaced.js:56-60` |
| list grants | `listGrants` | `GET /v1/grants` | `prime-runner/src/workspaced.js:62-66` |
| start/ensure role or prime worker | `ensureWorker` | `POST /v1/workspaces`, `POST .../wake`, `GET .../api/health` | `prime-runner/src/workspaced.js:79-94`, `:68-77` |
| create session | `createSession` | `POST .../api/projects/pp-<project>/sessions` | `prime-runner/src/workspaced.js:96-112` |
| conversation resumed by name | `ensureConversation` | `GET .../api/sessions/:id/transcript`, `GET .../api/state` | `prime-runner/src/workspaced.js:114-137` |
| follow-up note/message | `postConversationNote`, `sendConversationMessage` | `POST .../api/sessions/:id/{note,message,model}`, `GET .../transcript` | `prime-runner/src/workspaced.js:139-222` |
| role turn | `runRoleTurn` → `runAgentTurn` | same create/session/message/transcript path | `prime-runner/src/workspaced.js:253-267`, `:224-251` |
| shell check | `runCommand` | `POST .../api/sessions/:id/bang` | `prime-runner/src/workspaced.js:269-282` |
| memory/consolidate | `consolidateMemory`, `getMemory`, `getMemoryTopic` | `POST .../consolidate`, `GET .../api/memory[/topics/:slug]` | `prime-runner/src/workspaced.js:284-299` |
| follow-ups drain/ack | `getFollowUps`, `ackFollowUps` | `GET .../api/follow-ups`, `POST .../api/follow-ups/ack` | `prime-runner/src/workspaced.js:301-312`; callers `src/follow-ups.js:40`, `:135`; `src/workflow.js:121`, `:163`, `:180`, `:208`, `:294`, `:303`, `:326`; `src/index.js:94` |

### Ordinary Mac/tau clients (caller `mac` / `tau`, via `writ` → pi-projects runner)

| Operation | Method | workspaced endpoint | Ref |
|---|---|---|---|
| CLI entry | `writ run/stop/reset ... --remote` | — | `~/script/writ:128-130`, `:229-259` |
| grants | `listGrants` | `GET /v1/grants` | `pi-projects/src/workspaced-runner.ts:204` |
| list | `listWorkspaces` | `GET /v1/workspaces[?detail=1]` | `pi-projects/src/workspaced-runner.ts:211` |
| start role worker | `ensureRoleWorkspace` | `POST /v1/workspaces` | `pi-projects/src/workspaced-runner.ts:344-347` |
| wake | `wakeWorkspace` | `POST /v1/workspaces/:name/wake` | `pi-projects/src/workspaced-runner.ts:264` |
| session/turn | `createSession` + proxy | `POST .../api/projects/pp-<project>/sessions`, `/message`, `/transcript` | `pi-projects/src/workspaced-runner.ts:404-500` (:726) |
| stop | `stopRoleWorkspace` | `POST /v1/workspaces/:name/sleep` | `pi-projects/src/workspaced-runner.ts:362-371`, `:291-297` |
| reset | `resetRoleWorkspace` | `POST .../reset` | `pi-projects/src/workspaced-runner.ts:375-380` |
| delete | `deleteWorkspace` | `DELETE /v1/workspaces/:name[?purge=1]` | `pi-projects/src/workspaced-runner.ts:301-307` |

### workspaced surface (server side)

Auth/caller policy `workspaced/callers.js:31-39`; route classification and per-caller gate
`workspaced/index.js:64-173`; handlers `:176-455`.

## 2. Project-based lookups and workspace-name reuse (collision paths)

Every role worker is named after its project (`name = project` for create,
`workspaced/index.js:114`, `:224`, `:238`), the PVC is `ws-<name>`
(`workspaced/manifests.js:79`, `:157`; `workspaced/openshell.js:238`, `:356`) and the
OpenShell sandbox name is a deterministic hash of that name
(`workspaced/openshell.js:133-138`). A role worker is therefore one shared sandbox and
volume per `<project>-<grant>`, not per run:

- `server/role-runs.js:56` — `workspaceProject` = `${project}-${grant.name}` (derived name).
- `server/role-runs.js:18-21` — finds the worker by `w.repository === grantRepoRef`
  (parses the `project:<project>-<grant>` string; ambiguous when a prime name itself
  contains `-<grant>`).
- `server/role-runs.js:85` — `ensuring` map keyed by `workspaceProject`, so concurrent
  starts of the same role share one worker/PVC.
- `server/role-runs.js:92-95` — falls back to `entry.workspaceProject` when the create
  response has no name; loses the returned identity.
- `server/role-runs.js:105` (`pp-${entry.workspaceProject}`) — project id reused across runs.
- `server/role-runs.js:129-131` — creates `{ project, grant }` and ignores the returned
  run/sandbox UID; nothing binds owner, run ID or session to a handle.
- `server/remote-workspaces.js:675` — `projectWorker(name)` finds a worker by
  `w.repository === \`project:${name}\``; `:688` reuses it in `createProject`.
- `server/remote-workspaces.js:307` — `piProjects` mapped from `repository` prefix.
- `prime-runner/src/workspaced.js:81` (`ensureWorker`) — finds worker by `repository`;
  `:89-91` creates by project name and falls back to the name; `:114-115`, `:224-225`,
  `:269-270` all re-derive the workspace from `project`; `:124-125` finds an existing
  conversation session by `name`/`title` (name reuse instead of run handle);
  `:255` locates the role grant by `repos.includes(\`project:${prime}-${g.name}\`)`;
  `:258` derives `project: ${prime}-${grant.name}` — the same sandbox pi-web's
  `role-runs.js` uses for the same prime/role, so a web run and a prime-runner run
  collide on one PVC.
- `prime-runner/src/workflow.js:163`, `:180`, `:208`, `:294`, `:303` — each turn
  re-lists grants and re-resolves the worker by project name.
- `pi-projects/src/workspaced-runner.ts:252-253` — `workspaceName = workspaceProject`
  (`${project}-${grant.name}`); `:321`, `:365-366`, `:378-379` find workers by
  `repository === project:<workspaceProject>` or `name === workspaceName`; `:333-343`
  reuses/recreates an existing workspace instead of adopting a returned handle.
- `pi-projects/src/workspaced-runner.ts:125-131` — parses the project out of the repo ref
  (same suffix ambiguity as `role-runs.js`).
- workspaced ownership checks are name/project based, not run based:
  `workspaced/index.js:129-135` (`primeRoleAllowed` compares `project` /
  `workspace.repository` strings), `:139-146` (resolves workspace by `w.name`), `:164-167`,
  `:397-401` (`consolidate` finds grant by `w.name`).
- Proxy routing resolves purely by name: `workspaced/index.js:376-455`; pi-web
  `server/remote-workspaces.js:187`, `:425`, `:438`, `:474`; and the proxy owner map
  `server/remote-workspaces.js:465-470` is rebuilt from session/workspace names and lost
  on restart.
- Run identity in pi-web is in-process only: `server/role-runs.js:41-43` (`runs` Map),
  `:124` (deleted after `RUN_TTL_MS`), `:169-172` (no owner check on `GET /roles/runs/:id`).
  The web UI already tracks a handle (`public/js/new-panel.js:165`,
  `public/js/api.js:91`) — only the server side discards it.

## 3. Prime continuity (paths that must keep persistent per-prime storage)

A prime's workspace name equals its grant name (`workspaced/primes.js:103-105`,
`workspaced/index.js:134`), PVC `ws-<prime>` (`manifests.js:157`,
`openshell.js:238`), and repository `project:<prime>` (`primes.js:104`). Pin these:

- Prime conversation resume by stored session id: `prime-runner/src/index.js:93-100`
  (`store.getConversation(prime.name)` → `sendConversationMessage`),
  `prime-runner/src/workspaced.js:117-122`, `:125` (session found by agent/title — prime
  only; role runs must not share this).
- Prime memory and consolidation: `prime-runner/src/workspaced.js:284-299`; callers
  `src/server.js:78`, `:85`, `:94`; `src/workflow.js:40`, `:326`.
- Prime follow-ups: `prime-runner/src/follow-ups.js:40`, `:135`
  (`workspace` = prime workspace name); web worker-side endpoints
  `server/routes/sessions.js:123-124`, `server/follow-ups.js:1-20`.
- Prime workspace creation/clearance: `workspaced/index.js:133-134` (name must equal
  grant name), `prime-runner/src/workspaced.js:79` (`prime = project`), and
  `workspaced/callers.js:21-30` (`ROLE_ONLY` allows `purge`/`delete` for roles only) vs
  `:32-38` (`PRIME_OR_ROLE` has no `purge`, so prime storage cannot be purged by
  prime-runner).
- Guardrails to preserve: role runs must never target, reuse or purge `ws-<prime>`
  (`workspaced/index.js:44-61` rejects non-role grants for role callers); `mac`/`tau`
  policy is `ROLE_ONLY` (`callers.js:35-36`), so they cannot touch prime sandboxes.

## 4. Migration test plan (handle-based, owner-bound)

Goal: every start returns a handle `{ runId, sandboxUid, volumeUid, workspaceName, projectId,
sessionId, owner, prime?, grant, role }`; resume/follow-up/read/proxy/cleanup take that
handle (or runId) and workspaced re-checks owner + current grant. Extend the existing
suites: `test/role-runs.test.js`, `test/workspaced-callers.test.js`,
`test/workspaced-role-limits.test.js`, `test/workspaced.test.js`, `prime-runner/test/*`,
`pi-projects/test/workspaced-runner.test.ts`.

### workspaced / control plane (shared)

1. Parallel `POST /v1/workspaces` for the same `(project, grant)` returns two distinct
   sandbox names and volume UIDs; neither adopts the other's PVC (no `ws-` name reuse).
2. Retried start with same caller-scoped idempotency key + matching fingerprint returns
   the same handle; a different fingerprint/task returns 409, never another run.
3. `POST /v1/workspaces` with a conflicting name or a pre-existing PVC fails rather than
   adopting it (simulate 409 from kubernetes/openshell provider).
4. Cross-owner denial: pi-web handle presented by `prime-runner` (and vice versa) → 403
   on read/wake/proxy/follow-up/cleanup; caller-supplied `owner` field ignored.
5. Changed grant: drop role from prime's `roles` (or remove grant) mid-run → next read,
   wake, proxy, follow-up and cleanup rejected; unknown grant rejected.
6. Handle bound to sandbox/volume UID: after `DELETE` + recreate of the same name, the old
   handle's proxy/cleanup fails (UID mismatch), and the replacement is untouched.
7. Expired run: follow-up after expiry returns expired, does not allocate a new run.
8. Cleanup: only fenced controller deletes exact UIDs; repeated cleanup is idempotent;
   prime sandbox UID is never targeted (`ROLE_ONLY` callers cannot purge a prime).

### pi-web (`server/role-runs.js`, `server/remote-workspaces.js`)

9. `roleRuns.begin` returns the handle; two concurrent starts of one role produce two
   handles/run ids and separate workers (no `ensuring` key by `workspaceProject`).
10. `GET /api/roles/runs/:id` after a web restart still resolves from the durable record,
    and rejects a run owned by another caller.
11. `ensure`/`start` use `created.body.name` and bind UIDs; when the response omits a name
    the run fails (no `entry.workspaceProject` fallback).
12. Follow-up from web uses the handle's session/run; stale-project lookup (same project
    name, new run) rejected.
13. Proxy `/remote-workspaces/:name/...` resolves the owner from the control-plane record,
    not `owners` maps or project-name search (`remote-workspaces.js:465-470`, `:675`).

### prime-runner (`src/workspaced.js`, `src/follow-ups.js`)

14. `runRoleTurn` starts from the grant with the `x-pi-prime` header and keeps the returned
    handle for the whole turn (message/transcript/bang); it never re-lists workers by
    `project:<prime>-<grant>`.
15. Two role turns for the same prime/role run in distinct sandboxes; a pi-web role run
    for the same prime/role does not collide with prime-runner's.
16. `ensureConversation` (prime) still resumes by `existingSessionId` and keeps persistent
    prime storage unchanged (regression: memory, consolidate, follow-up drain/ack on
    `ws-<prime>`).
17. `drainWorkerFollowUps` targets the handle's workspace and fails if the prime's grant no
    longer includes the role; a stale workspace name from before a replacement is refused.
18. `runAgentTurn`/`runCommand` reject a handle whose owner != `prime-runner` or whose
    current grant differs from the handle's grant.

### Mac/tau (`pi-projects/src/workspaced-runner.ts`, `~/script/writ`)

19. `ensureRoleWorkspace` creates via `POST /v1/workspaces` and returns the handle; a second
    invocation while the first is in flight does not reuse the name/workspace.
20. `stopRoleWorkspace`/`resetRoleWorkspace`/`deleteWorkspace` operate on the handle's UID;
    if a different sandbox now holds the old name, the call fails with a conflict and does
    not touch the replacement.
21. `mac`/`tau` cannot start, wake, proxy or delete a prime (policy check, existing
    `ROLE_ONLY`), and cannot adopt a `prime-runner` run handle.
22. Retried `writ run` with the same idempotency key returns the same run, not a new one;
    a different prompt returns a conflict.
23. Rollback path: with new starts disabled, existing records and handles still read, and
    resume/follow-up paths fail closed without deleting storage.
