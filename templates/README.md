# Corevelos MicroVM Templates

Official open-source OCI definitions for Corevelos MicroVM templates, automatically built, verified against the CubeSandbox runtime checklist, and published to GitHub Container Registry (`ghcr.io/corevelos/templates/<slug>`) by [.github/workflows/templates.yml](../.github/workflows/templates.yml).

## Published Templates

| Slug | GHCR Image | Default Alias | Disk | Exposed Ports |
| --- | --- | --- | --- | --- |
| `codex-cli` | `ghcr.io/corevelos/templates/codex-cli:v1` | `corevelos-codex-cli` | `4G` | `49983` |
| `desktop-cua` | `ghcr.io/corevelos/templates/desktop-cua:v1` | `corevelos-desktop-cua` | `10G` | `49983, 5900, 6080, 9222` |
| `docker` | `ghcr.io/corevelos/templates/docker:v1` | `corevelos-docker` | `6G` | `49983` |
| `hosted-builder` | `ghcr.io/corevelos/templates/hosted-builder:v1` | `corevelos-hosted-builder` | `10G` | `49983` |
| `opencode` | `ghcr.io/corevelos/templates/opencode:v1` | `corevelos-opencode` | `4G` | `3000, 4096, 4173, 5000, 5173, 8000, 8080, 8888, 49983` |
| `postgres-17` | `ghcr.io/corevelos/templates/postgres-17:v1` | `corevelos-postgres-17` | `4G` | `49983, 5432, 6432` |
| `rlvr-code` | `ghcr.io/corevelos/templates/rlvr-code:v1` | `corevelos-rlvr-code` | `2G` | `49983, 8080` |
| `ssh` | `ghcr.io/corevelos/templates/ssh:v2` | `corevelos-ssh` | `2G` | `49983, 8081` |
| `swe-bench` | `ghcr.io/corevelos/templates/swe-bench:v1` | `corevelos-swe-bench` | `6G` | `49983` |

The `ssh` template is the first-party SSH-ready image (`corevelos-ssh`): OpenSSH on loopback `:22` behind a WebSocket-to-TCP bridge (`websocat`) on `:8081`, with key-only authentication plus the unchanged envd `:49983` entrypoint. Clients connect directly through CubeProxy at `wss://8081-<sandboxId>.<domain>`; the control plane provisions customer public keys into `/root/.ssh/authorized_keys`. No public port 22 and no runtime host-port lookup (`CUBE_API_ALLOW_GET_HOST_PORT`) are required. Other images can copy its `guest/` files (sshd drop-in, entrypoint wrapper, verify script) as described in [`ssh/README.md`](ssh/README.md); see [SSH Access](../docs/ssh.md) for the control-plane API/CLI flow.

## Registering a Published GHCR Template on CubeSandbox

All templates ship with `envd` (`2026.16`) on port `49983` and work cleanly with Corevelos v0.9 dynamic CPU/RAM hotplug bounds (`S` 1 vCPU / 2 GiB up to `XXL` 16 vCPU / 32 GiB):

```bash
cubemastercli tpl create-from-image \
  --image ghcr.io/corevelos/templates/rlvr-code:v1 \
  --cpu 1000 --memory 2048 \
  --max-cpu 16000 --max-memory 32768 \
  --writable-layer-size 2G \
  --expose-port 49983 --expose-port 8080 \
  --probe 49983 --probe-path /health
```

## Adding a New Template

1. Create `templates/<slug>/Dockerfile`, `templates/<slug>/template.json`, and any guest helper scripts under `templates/<slug>/guest/`.
2. Ensure `/usr/bin/envd` (`ghcr.io/tencentcloud/cubesandbox-base:2026.16`) listens on port `49983` with `-isnotfc` and returns HTTP `204` on `GET /health`.
3. Push to `main` (or trigger the **Build & Publish Template Images (GHCR)** workflow manually via `workflow_dispatch`). CI auto-discovers `templates/<slug>/template.json`, runs `scripts/verify-template-image.sh` (plus `--network=none` air-gap checks when `airgapVerifyCmd` is set), and publishes to `ghcr.io/corevelos/templates/<slug>` only after verification passes.
