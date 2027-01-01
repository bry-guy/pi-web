# pi-ez-web

A self-hosted web UI for [Pi](https://github.com/earendil-works/pi), the coding agent: chat with an agent about your repositories from desktop or mobile, with the same extensions and tools as the Pi CLI.

![pi-ez-web desktop screenshot](design/screenshots/pi-ez-web-desktop.png)

<details>
<summary>Mobile screenshot</summary>

<img src="design/screenshots/pi-ez-web-mobile.png" width="280" alt="pi-ez-web on mobile">

</details>

> [!WARNING]
> pi-ez-web has no login. Anyone who can reach it can run shell commands as its user. Keep it on `127.0.0.1`, an SSH tunnel, or behind an authenticating reverse proxy on a private network.

## What you host

Everything comes from one image, `ghcr.io/bry-guy/pi-ez-web`, run with different commands:

```text
 browser ──▶ web ──HTTP + token──▶ workspaced ──▶ worker (project A)
            :3141                    :3150     └──▶ worker (project B) …
```

| Component | Command | Required | Role |
| --- | --- | --- | --- |
| [**web**](docs/web.md) | `node server/index.js` (default) | yes | The site: sidebar, settings, provider and GitHub sign-in; routes every conversation to a worker |
| [**workspaced**](docs/workspaced.md) | `node workspaced/index.js` | for separate or isolated workers | Starts, sleeps and wakes one worker per project and one for chats; hands out grants |
| [**worker**](docs/worker.md) | started by workspaced | — | Runs Pi for one project, with its repositories, tools and secrets |
| [pi-sync](https://github.com/bry-guy/pi-sync) | separate server (`pi-syncd`) | no | Syncs conversations and lists synced projects with the Pi CLI on your other machines |

Every chat and project runs in a worker. web alone is still a complete app: with `PI_WEB_WORKSPACED_URL=local` (the default for `npm start` and `compose.yaml`) it runs workspaced inside itself and starts workers as child processes. Run workspaced separately when workers should have their own container, or, with Kubernetes, their own pod, volume, tools and secrets.

## What to configure

**web**: a persistent volume for `PI_WEB_HOME`, `PI_CODING_AGENT_DIR` and `HOME`. `PI_WEB_WORKSPACED_URL` is `local` (built-in workspaced) or the URL of a separate workspaced plus its `WORKSPACED_TOKEN`. Models, GitHub and the default repository source are set in **Settings**. → [web](docs/web.md), [Configuration](docs/configuration.md)

**providers**: sign in to a provider under **Settings → Providers**, or add an API key. Sign in once, in web. Workers get a copy of that login. → [Models and providers](docs/configuration.md#models-and-providers), [Logins](docs/web.md#logins-reach-workers)

**pi-sync (optional)**: set `PI_SYNC_SERVER_URL` (or `sync.serverUrl` in `config.json`) to a pi-syncd server. web then lists the projects your other devices synced, with their conversations. With `PI_SYNC_REMOTE_TOKEN` set too, a Pi session outside a pi project can opt in to remote control with `/remote on` on its device, and web lists it; and a synced conversation whose turn runs on another device shows that turn's text as it is written (watch-only: nothing can be sent to that device from web). → [Optional integrations](docs/configuration.md#optional-integrations)

In a live remote session, run `/login` and choose **ChatGPT Codex** to sign in on that device. Open the OpenAI link and approve the displayed code. Pi on the device stores the login and refreshes its model list; **Settings → Providers** still manages pi-web and its workers, not the remote device. This needs a pi-sync extension with remote provider login support on the target device. Antigravity sign-in is still available under **Machines → Sign-ins**.

**workspaced**: the same `WORKSPACED_TOKEN` and a provider. With `WORKSPACED_PROVIDER=local`, workers are child processes. With `kubernetes`, each worker is a pod with its own PVC, and you also set `WORKSPACE_IMAGE` and RBAC. Optional: `WORKSPACED_GRANTS` (what each project's worker may hold) and `WORKSPACED_MAX_AWAKE` (default 3; Compose sets 2. The least recently used idle worker sleeps to make room). → [workspaced](docs/workspaced.md)

**workers**: nothing to deploy. Each project brings its own tools (`mise.toml`, `script/bootstrap`, …) installed by its **setup** hook. Secrets and cluster access come from the grant you pick when adding the repository. For OS packages, build a derived image (`FROM ghcr.io/bry-guy/pi-ez-web`) and set `WORKSPACE_IMAGE`. → [worker](docs/worker.md)

web's environment variables are in [Environment variables](docs/configuration.md#environment-variables). workspaced's are in [workspaced](docs/workspaced.md#configure).

## Try it with Docker Compose

You need Docker with the Compose plugin.

One container; each chat and project runs in a worker process inside it.

```sh
git clone https://github.com/bry-guy/pi-web.git && cd pi-web
docker compose up --build -d
```

Open <http://127.0.0.1:3141>. In **Settings**, sign in to a model provider, then use **Projects → Git URL** to clone a public repository and start a chat.

Workers in Compose run as processes in the same container and user, so this separates state, not trust. For real isolation (own pod, volume, ServiceAccount, egress policy), run workspaced with `WORKSPACED_PROVIDER=kubernetes`; see [workspaced](docs/workspaced.md#grants).

State lives in the `pi-ez-web-data` volume. Compose prefixes its name with the folder name. `docker compose down` keeps it; `down --volumes` deletes it.

## Access from another device

Compose binds to `127.0.0.1:3141`. Set `PI_WEB_PORT` or `PI_WEB_BIND_ADDRESS` in `.env` to change that (see `.env.example`). From another machine, tunnel:

```sh
ssh -L 3141:127.0.0.1:3141 user@your-server
```

For shared access, put web behind a TLS reverse proxy that authenticates users and passes the `/api/events` stream unbuffered. Never expose workspaced or workers; only web talks to them.

## Upgrade and back up

```sh
git pull && docker compose up --build -d   # add the same -f flags you started with
```

Back up the volumes first. [Deployment](docs/deployment.md) has backup, restore and rollback steps.

## Docs

[web](docs/web.md) · [workspaced](docs/workspaced.md) · [worker](docs/worker.md) · [Configuration](docs/configuration.md) · [Dependencies](docs/dependencies.md) · [Deployment](docs/deployment.md) · [Implementation](docs/implementation.md) · [Roadmap](docs/roadmap.md)

Development: run `mise run bootstrap` once (`npm ci` plus the pinned pi-sync). `mise run dev` (or `PORT=3141 npm run dev`) starts a mock server with no model access. `npm test` runs the suite. `npm run browser -- --device="iPhone 13" http://localhost:3141` opens it in a mobile browser.

## License

MIT
