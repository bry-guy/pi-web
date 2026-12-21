# Ecosystem

pi-web runs on its own. These companion projects add features when you configure them; without them, the matching parts of the UI stay hidden or show as unconfigured.

## In the image

| Project | What it adds | Turn it on |
| --- | --- | --- |
| [pi-sync](https://github.com/bry-guy/pi-sync) (client) | Conversations shared with the Pi CLI on your other machines; synced projects in the sidebar; watch a turn running on another device | Run `pi-syncd` and set `PI_SYNC_SERVER_URL`. See [optional integrations](configuration.md#optional-integrations) |
| [pi-canonical-memory](https://github.com/bry-guy/pi-canonical-memory) | Curated per-project memory for primes: workers append notes, a consolidator folds them into canonical files, the prime panel shows them | An OpenShell grant with `memory: true` (sets `PI_CANONICAL_MEMORY_DIR` on its workers) |

Both are installed at a pinned commit by `npm run pretest` and the image build (`scripts/install-pi-sync.sh`, `scripts/install-pi-canonical-memory.sh`).

## Pi packages

Pi packages load from your Pi profile (`pi.profile` and `pi.packages` in [`config.json`](configuration.md#optional-config-file)) or a grant's `packages`. pi-web shows what these write:

| Package | What pi-web shows |
| --- | --- |
| [pi-projects](https://github.com/bry-guy/pi-projects) | pi projects (a folder of repositories, memory and sessions) as one sidebar entry with its own worker; `role_agent` calls run as [role runs](web.md#role-runs). Workers clone their project from `PI_PROJECTS_STATE_REMOTE` |
| [pi-summarize](https://github.com/bry-guy/pi-summarize) | The one-line live activity under a busy turn, and its summaries of grouped steps |
| [pi-antigravity-bridge](https://www.npmjs.com/package/@estebanforge/pi-antigravity-bridge) | Gemini models through the Antigravity CLI (`agy`), with its steps as tool cards. See [Antigravity](configuration.md#antigravity-through-the-agy-cli) |

## Services

| Service | What it adds | Turn it on |
| --- | --- | --- |
| [pi-syncd](https://github.com/bry-guy/pi-sync) | The sync server for the pi-sync client above | Deploy it from the pi-sync repository |
| [prime-runner](https://github.com/bry-guy/prime-runner) | Scheduled prime briefs, YAML workflows and memory consolidation; the prime panel's Workflows tab | Deploy it, point it at workspaced, and set `PI_WEB_PRIME_RUNNER_URL` on web |
| [OpenShell](https://github.com/NVIDIA/OpenShell) | Sandboxed workers for grants with `provider: "openshell"`, with credentials held by the gateway | Set the `OPENSHELL_*` variables on workspaced. See [OpenShell sandboxes](workspaced.md#openshell-sandboxes) |
| [openshell-oauth-middleware](https://github.com/bry-guy/openshell-oauth-middleware) | OAuth CLIs (gcloud, `agy`) inside a sandbox without their real tokens on its disk | Register it on the OpenShell gateway and list it in a grant's `middlewares` |

## Laptop only

These Pi extensions are for the Pi CLI on your own machine. pi-web does not use them, and workers skip any listed in `PI_WEB_SKIP_PACKAGES`.

| Project | Purpose |
| --- | --- |
| [pi-background](https://github.com/bry-guy/pi-background) | Run Pi sessions in the background and resume them later |
| [pi-keepalive](https://github.com/bry-guy/pi-keepalive) | Keep the machine awake while the agent works |
| [pi-mounts](https://github.com/bry-guy/pi-mounts) | Run Pi's tools in a micro-VM for sandboxed pi-projects sessions |
| [pi-secret-broker](https://github.com/bry-guy/pi-secret-broker) | Resolve role secrets on the host, never shown to the agent |
| [pi-redaction](https://github.com/bry-guy/pi-redaction) | Redact secret values in tool output before the model sees them |
| [pi-worktree-include](https://github.com/bry-guy/pi-worktree-include) | Copy selected Git-ignored files into new worktrees |
