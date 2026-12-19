# Kubernetes deployment

## Starter base

`base/` runs pi-web on any cluster: web, workspaced, one worker per project, all in one namespace.

| Resource | What it is |
|---|---|
| `pi-web` Deployment, Service, PVC `pi-web-state` | The web UI and API on port 3141, with its state on a 10Gi volume |
| `pi-workspaced` Deployment, Service, ServiceAccount, Role | The control plane on port 3150; the Role lets it manage worker Deployments, Services, PVCs and the two auth Secrets in the namespace |
| `pi-web-workspace-env` ConfigMap | Environment for every worker (empty) |
| `pi-workspaced-grants` ConfigMap | Grants from `grants.json`: one `default` grant any project may use |
| NetworkPolicies | Only web reaches workspaced, and only workspaced reaches workers |

The cluster needs a default StorageClass (or set `WORKSPACE_STORAGE_CLASS` on workspaced and a `storageClassName` on the PVC). Workers get 20Gi each. metrics-server is optional; without it the sidebar shows no CPU or memory.

pi-web has no login. Do not expose the `pi-web` Service directly: reach it with `kubectl port-forward`, over a VPN, or behind an authenticating reverse proxy that passes `/api/events` through without buffering. See [deployment](../../docs/deployment.md).

```sh
kubectl create namespace pi-web
kubectl -n pi-web create secret generic pi-workspaced-token --from-literal=token="$(openssl rand -hex 32)"
kubectl apply -k 'github.com/bry-guy/pi-web//deploy/k8s/base?ref=main'
kubectl -n pi-web port-forward svc/pi-web 3141:3141
```

Then open <http://127.0.0.1:3141>, sign in to a model provider in Settings, and add a project.

### Customize with an overlay

Keep your changes in your own kustomization and pin a release:

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
namespace: pi-web
resources:
  - github.com/bry-guy/pi-web//deploy/k8s/base?ref=<commit>
images:
  - name: ghcr.io/bry-guy/pi-web
    newName: ghcr.io/you/pi-web-custom
    digest: sha256:...
configMapGenerator:
  - name: pi-workspaced-grants
    behavior: replace
    files:
      - grants.json
patches:
  - target: { kind: ConfigMap, name: pi-web-workspace-env }
    patch: |
      - op: add
        path: /data
        value:
          GIT_AUTHOR_NAME: Your Name
          GIT_AUTHOR_EMAIL: you@example.com
          GIT_COMMITTER_NAME: Your Name
          GIT_COMMITTER_EMAIL: you@example.com
```

- **Image:** the base image has Node, git, gh, kubectl and the OpenShell CLI. For other tools, build `FROM ghcr.io/bry-guy/pi-web` and set it under `images`; workspaced starts workers from the same image it runs. [`Dockerfile.personal`](../../Dockerfile.personal) is a full example.
- **Worker environment:** every key in `pi-web-workspace-env` reaches each worker. `PI_WEB_PRESTART_COMMAND` there runs before a worker starts, for example to clone dotfiles.
- **Grants:** [workspaced](../../docs/workspaced.md#grants) describes grant shapes. A grant with its own `namespace` needs the same Role, bound to `pi-workspaced`, in that namespace.
- **OpenShell sandboxes:** set the OpenShell variables from [workspaced](../../docs/workspaced.md) on `pi-workspaced`.

## bry-guy's deployment

`web/`, `workspaced/` and `preview/` are bry-guy's production overlays, synced by Argo CD from `main`. They keep the names the running cluster was created with (`pi-ez-*` labels, Secrets and paths) and pin `WORKSPACED_*` naming to match.

| Directory | Argo CD app | Serves |
|---|---|---|
| `web/` | `pi-ez-web` | `pi.bry-guy.net` |
| `workspaced/` | `pi-workspaced` | workspace gateway in `pi-workspaced` |
| `preview/` | `pi-ez-web-preview` | `pi.preview.bry-guy.net` (UI only; Caddy sends `/api` to production) |

Namespaces, storage, RBAC, network policy, and routing for these are platform-owned in `bry-guy/infra`.

`publish-image.yml` deploys on push via `scripts/deploy.sh`:

- `feature/**`: pin the built digest in `preview/`, wait for the preview to serve the commit.
- `main`: preview first, then `web/` and `workspaced/` in one commit, wait for production.

Rollback: `git revert` the `deploy(production): …` commit on `main`.
