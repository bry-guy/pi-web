# Architecture

pi-web puts [Pi](https://github.com/earendil-works/pi) behind a web UI. Each project gets a worker: a Pi process with its own disk, tools and credentials. This page shows how the parts fit together and the order to adopt them. The component pages have the details.

```text
             ┌──────────────── one image: ghcr.io/bry-guy/pi-web ────────────────┐
 browser ──▶ web :3141 ──token──▶ workspaced :3150 ──▶ worker "chats"
                │                       │          ├──▶ worker <project A>
                │                       │          └──▶ worker <project B> (Pod, or OpenShell sandbox)
                │                       └── creates, wakes, sleeps workers; hands out grants
                ├──▶ pi-syncd (optional): conversations shared with your laptop's Pi
                └──▶ prime-runner (optional): scheduled primes and workflows
```

## Components

| Component | Runs as | Keeps | Page |
| --- | --- | --- | --- |
| **web** | `node server/index.js` | `PI_WEB_HOME` (`config.json`, prime and role-run records, GitHub login), `PI_CODING_AGENT_DIR` (model logins) | [web](web.md) |
| **workspaced** | `node workspaced/index.js`, or inside web with `PI_WEB_WORKSPACED_URL=local` | Nothing of its own on Kubernetes (labels and annotations on each worker are the record); `workspaces.json` with the local provider | [workspaced](workspaced.md) |
| **worker** | the web server again, started by workspaced, one per project plus `chats` | Its volume: repositories, worktrees, Pi sessions, the project folder | [worker](worker.md) |
| pi-syncd | separate Go server from [pi-sync](https://github.com/bry-guy/pi-sync) | Synced conversations | [ecosystem](ecosystem.md) |
| prime-runner | separate service from [prime-runner](https://github.com/bry-guy/prime-runner) | Prime definitions, schedules, workflow runs | [ecosystem](ecosystem.md) |

web never runs a conversation itself. It serves the UI and settings, keeps the logins, and proxies every chat and project request through workspaced to the owning worker. workspaced is the only component that talks to Kubernetes or OpenShell.

## A request, end to end

1. The browser asks web for `/api/sessions/<id>/…`.
2. web finds the worker that owns the session and forwards the request to workspaced with its bearer token (`WORKSPACED_TOKEN`).
3. workspaced wakes the worker if it is asleep, waits for it to answer `/api/health`, and proxies the request to it. A sleeping worker keeps its volume.
4. The worker runs Pi in-process for that session and streams events back the same way. web fans them out to the browser over `/api/events`.

Logins flow the other way: you sign in once in web, and workspaced copies the GitHub and model logins into each worker read-only. See [logins reach workers](web.md#logins-reach-workers).

## Trust boundaries

- **web has no login.** Anyone who reaches it can run commands in every worker. Keep it private: see [deployment](deployment.md#keep-access-private).
- **A grant is a worker's authority.** The deployer defines grants (ServiceAccount, Secrets, egress label, namespace, or an OpenShell sandbox). A project only picks one, and a powerful grant can be locked to named repositories. See [grants](workspaced.md#grants).
- **Interactive and unattended work differ.** Interactive workers carry your dotfiles and granted secrets. Unattended agent runs (role runs, primes) belong in OpenShell sandboxes, where the gateway holds credentials and the sandbox sees only placeholders.

## Adopt it in steps

Each step works on its own; stop at the first one that fits.

| Step | You get | Start with |
| --- | --- | --- |
| 1. One container | web, workspaced and workers as processes in one Docker container. Separate state, shared trust | [README: Docker Compose](../README.md#try-it-with-docker-compose) |
| 2. Kubernetes | One pod and PVC per project, grants with their own ServiceAccount, Secrets and egress | [deploy/k8s starter base](../deploy/k8s/README.md) |
| 3. Your own tools | A derived image with the CLIs your projects need; dotfiles and setup through the worker environment | [deployment: custom tools](deployment.md#custom-tools-for-hooks), [`Dockerfile.personal`](../Dockerfile.personal) |
| 4. Laptop and web together | Conversations and pi projects shared with the Pi CLI on your other machines | pi-sync and pi-projects in [ecosystem](ecosystem.md) |
| 5. Sandboxed agents | Role runs and unattended agents in OpenShell sandboxes, with gateway-held credentials | [OpenShell sandboxes](workspaced.md#openshell-sandboxes), [role runs](web.md#role-runs) |
| 6. Primes | Long-lived agents with a conversation, scheduled runs, workflows and memory | [primes](web.md#primes), prime-runner and pi-canonical-memory in [ecosystem](ecosystem.md) |

## Where to look in the code

- `server/`: web and the worker (the same server; `PI_WEB_WORKSPACED_URL` decides which role it plays). `server/supervisor/real.js` runs Pi.
- `workspaced/`: the control plane and its providers (`local.js`, `kubernetes.js`, `openshell.js`).
- `public/`: the browser UI, vanilla ES modules and custom elements.
- [implementation](implementation.md) covers the server's internals and invariants.
