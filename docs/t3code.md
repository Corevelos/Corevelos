# T3 Code (`corevelos-t3code`)

The `corevelos-t3code` template runs the self-hosted [T3 Code](https://t3.codes) server (`t3 serve`, v0.1.18) inside an isolated MicroVM, together with the agent toolchain, an OpenSSH overlay, and a small guest helper (`corevelos-t3code`). It is the upstream release bundle, not a fork or a Corevelos-specific backend: you drive T3 Code through its own web UI, desktop/mobile app, CLI, and API, and run it on ordinary Corevelos sandboxes.

T3 Code is a control plane for coding agents: it owns projects, threads, worktrees, terminals, git state, and a durable SQLite store, and serves its bundled web client on the same origin (port **3773**).

## What is baked in

| Component | Version | Path |
| --- | --- | --- |
| T3 Code server + bundled web client | 0.1.18 | `/root/.t3/runtime/versions/0.1.18` (`t3` on `PATH`) |
| OpenCode (T3 provider) | 1.19.6 | `/root/.opencode/bin/opencode` (`opencode` on `PATH`) |
| Codex CLI (T3 provider) | 0.175.0 | `/usr/local/bin/codex` |
| Node.js + pnpm | 24.20.0 / 10.28.0 | `/usr/local/bin/node`, `pnpm` |
| Toolchain | git, OpenSSH client/server, ripgrep, fd, jq, tmux, build-essential, Python 3, sqlite3, bwrap | on `PATH` |
| Direct SSH overlay | sshd on `127.0.0.1:22` + websocat on `0.0.0.0:8081` | managed by the Corevelos control plane |

- Default profile: 2 vCPU / 4 GiB RAM (hotpluggable up to 16 vCPU / 32 GiB), 8 GiB disk.
- Exposed ports: `3000, 3773, 4096, 4173, 5000, 5173, 8000, 8080, 8888, 49983, 8081`.
- State: `/root/.t3` (`userdata/statev2.sqlite`, `userdata/settings.json`). Workspace: `/workspace`.
- The image is credential-free: no pairing tokens, provider logins, or API keys are baked in.

## 1. Create a sandbox

T3 clients require a **root-origin URL** (`https://host[:port]/`). Corevelos path-prefixed preview URLs (`/api/v1/preview/<id>/<port>/`) are not valid T3 base URLs, so use public exposure for port `3773`:

```bash
curl -X POST https://api.corevelos.com/api/v1/sandboxes \
  -H "Authorization: Bearer $COREVELOS_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{ "template": "corevelos-t3code", "exposure": "public" }'
```

Your root origin is `https://3773-<sandbox-id>.<sandbox-domain>`. In the Console, choose **T3 Code** in the template picker; the template guide shows the same start and pairing commands.

Self-hosted: use your own API base URL and sandbox domain, and the same template alias `corevelos-t3code` once the template is published on your instance.

## 2. Start T3 Code with Corevelos Managed AI

Run inside the sandbox (Console terminal, SSH, or `POST /api/v1/sandboxes/:id/commands`):

```bash
COREVELOS_AI_API_KEY=cv_... \
COREVELOS_AI_BASE_URL=https://api.corevelos.com/api/v1/ai/v1 \
corevelos-t3code start
```

`start` is idempotent. When `COREVELOS_AI_API_KEY` is set, it lists the models available to that key (`GET <base>/models`) and configures the OpenCode provider so every catalog model appears in T3 Code's model picker. The key stays in the T3 process environment: the generated OpenCode configuration references `{env:COREVELOS_AI_API_KEY}` and no key is written to disk. A non-secret summary (base URL, model IDs, default model) is saved to `/root/.t3/corevelos-ai.json`.

| Environment variable | Meaning |
| --- | --- |
| `COREVELOS_AI_API_KEY` | Model-enabled Corevelos API key (`cv_…` with AI access) |
| `COREVELOS_AI_BASE_URL` | Gateway base ending in `/api/v1/ai/v1` (default: `https://api.corevelos.com/api/v1/ai/v1`) |
| `COREVELOS_AI_MODEL` | Optional preferred default model ID (`corevelos/<id>` also accepted) |
| `OPENCODE_CONFIG_CONTENT` | Supply your own OpenCode config; skips the managed-AI builder |
| `T3CODE_PORT` / `T3CODE_WORKSPACE` | Override `3773` / `/workspace` at `start` |

Without a key, T3 Code still starts; authenticate other providers inside T3 Code or via their CLIs (for example `opencode auth login`, `codex login`, or T3's provider settings). For self-hosted Corevelos without a managed gateway, point `COREVELOS_AI_BASE_URL` at any OpenAI-compatible endpoint that implements `/models` and `/chat/completions`, or leave the key unset and configure providers yourself.

After start, `/workspace` is registered as a T3 project so threads can be created immediately. Startup takes roughly 10–15 seconds in a warm sandbox.

## 3. Pair a T3 client

```bash
corevelos-t3code pair --base-url https://3773-<sandbox-id>.<sandbox-domain>
```

The helper validates the root origin, mints a single-use pairing credential with T3 Code, and prints:

- **Web pairing URL** — `<origin>/pair#token=…`. Open it in a browser; you land in the T3 Code web UI authenticated.
- **T3 app link** — `t3code://pair?pairingUrl=…`. Paste the pairing URL or open the app link in the T3 Code desktop/mobile app under **Settings → Environments → Add environment**.

Pairing links are single-use (reusing one returns 401) and expire after 10 minutes by default (`--ttl`, `--label`, `--json` adjust behavior). Every machine pairs independently, so a fleet is simply several sandboxes added as several T3 environments.

The T3 server's own startup log (`/var/log/t3code/server.log`, mode `0600`) contains the initial one-time pairing credential T3 prints on boot; treat it as sensitive. The helper's `logs` output masks tokens and API keys.

## Restricted sandboxes: T3 Connect

If you do not want a public port, keep the default `restricted` exposure and connect outbound with T3 Connect:

```bash
corevelos-t3code start
t3 connect --for you@example.com     # then approve the machine in the T3 Code app
TUNNEL_TRANSPORT_PROTOCOL=http2 corevelos-t3code stop
# restart with T3's tunnel-friendly serve flags, or run:
TUNNEL_TRANSPORT_PROTOCOL=http2 t3 serve --host 0.0.0.0 --port 3773 --base-dir /root/.t3 --no-browser /workspace
```

Approving the host in the T3 Code account menu (**T3 Connect**) adds it to your environments; pairing codes, provider logins, and agent runs then flow over the outbound tunnel. This path requires a human approval in the T3 Code app and is not exercised by the template's automated verification.

## 4. Work with threads, fleets, and CI

- **Fleet.** Create as many sandboxes from `corevelos-t3code` as you need; each is an independent T3 backend with its own state. Add each pairing URL as an environment in the T3 desktop app to use T3's multi-environment sidebar, load balancing, and thread moves. Sandbox CPU/RAM can be resized live through the standard Corevelos API.
- **CLI/CI.** After pairing the CLI machine, drive T3 Code non-interactively:

  ```bash
  t3 project add /workspace
  t3 thread start /workspace "Fix the failing tests" \
    --provider opencode --model corevelos/<model-id> --wait --json
  t3 thread list --project /workspace --json
  ```

  Run these in the sandbox through Corevelos commands/SSH, or from any paired machine pointing at the sandbox origin.
- **Corevelos primitives.** Pause/resume keeps the T3 process and state intact; snapshots fork the filesystem including `/root/.t3`, so mint a fresh pairing link for a fork. Ports opened by your own dev servers are reachable through the usual sandbox URLs.

## Lifecycle and operating notes

- **State & lifecycle.** `/root/.t3/userdata` is part of the sandbox filesystem, so pause/resume and snapshots preserve projects, threads, and settings. The T3 server is not auto-started when a sandbox boots from the template; run `corevelos-t3code start` after a fresh create or cold restore (pause/resume preserves the running process; `start` is idempotent and reuses state).
- **Helper reference.**

  ```text
  corevelos-t3code start    [--port N] [--workspace DIR] [--no-ai]
  corevelos-t3code pair     --base-url URL [--ttl 10m] [--label NAME] [--json]
  corevelos-t3code status   [--json]
  corevelos-t3code stop
  corevelos-t3code logs     [-n 80] [-f]
  corevelos-t3code version
  ```

- **Built-in browser.** The T3 embedded browser downloads Chromium on first use and refuses to run Chrome as root; this template runs as root, so the helper sets `T3CODE_SERVER_BROWSER_SANDBOX=0` and the embedded browser is unsupported here. Use the sandbox's own exposed ports for web apps.
- **Git and provider logins.** Sign in with accounts you own (`gh auth login`, provider OAuth in T3 or OpenCode); never bake credentials into images or templates.
- **Harmless log noise.** `systemd-inhibit` warnings (keep-awake fallback) and the Claude Agent CLI health check warning (Claude Code is not preinstalled) do not affect operation.
- **Documentation in the sandbox.** The same short guide is at `/root/T3CODE.md`, with the helper source at `/opt/corevelos/t3code/`.
- **Rebuild coupling.** T3 Code, OpenCode, Codex CLI, Node, pnpm, and websocat versions are pinned (with SHA-256 checks) in `templates/t3code/`. Rebuild and republish the template after CubeSandbox fabric upgrades that require templates to be re-imported.

## Sources and upstream

- T3 Code: <https://github.com/pingdotgg/t3code>
- Template definition: [`templates/t3code/`](../templates/t3code/)
- Direct SSH in sandboxes: [SSH Access](./ssh.md)
- Previews and lifecycle: [Previews & Lifecycle](./previews-and-lifecycle.md)
