# T3 Code on Corevelos (`corevelos-t3code`)

This MicroVM runs the self-hosted [T3 Code](https://t3.codes) server (`t3 serve`,
v0.1.18) for up to fleets of independent agent workspaces. Nothing here is a
Corevelos-only fork of T3 Code: it is the upstream release bundle plus the agent
toolchain and a small guest helper, `corevelos-t3code`, for starting the server,
wiring Corevelos Managed AI into OpenCode, and minting pairing links.

## What is baked in

| Component | Version | Path |
| --- | --- | --- |
| T3 Code server + bundled web client | 0.1.18 | `/root/.t3/runtime/versions/0.1.18` (`t3` on `PATH`) |
| OpenCode (T3 provider) | 1.19.6 | `/root/.opencode/bin/opencode` (`opencode` on `PATH`) |
| Codex CLI (T3 provider) | 0.175.0 | `/usr/local/bin/codex` |
| Node.js + pnpm | 24.20.0 / 10.28.0 | `/usr/local/bin/node`, `pnpm` |
| Toolchain | git, OpenSSH client/server, ripgrep, fd, jq, tmux, build-essential, Python 3, sqlite3, bwrap | on `PATH` |
| Direct SSH overlay | sshd on `127.0.0.1:22` + websocat on `0.0.0.0:8081` | managed by the Corevelos control plane |

T3 Code state lives under `/root/.t3` (`userdata/statev2.sqlite`,
`userdata/settings.json`). The default workspace is `/workspace`; the T3 server
auto-bootstraps it as a project on first start.

## Quick start

The sandbox needs a **root-origin URL** to reach the T3 server. T3 clients
require a root origin (`https://host[:port]/`); Corevelos path-prefixed preview
URLs (`/api/v1/preview/<id>/<port>/`) are not valid T3 base URLs.

1. Create a sandbox from this template with public exposure so port `3773` is
   reachable through CubeProxy:

   ```http
   POST /api/v1/sandboxes
   { "template": "corevelos-t3code", "exposure": "public" }
   ```

   Your root origin is `https://3773-<sandbox-id>.<sandbox-domain>`.

2. Start T3 Code in the sandbox, passing your Corevelos Managed AI key (the key
   stays in the process environment and is never written to disk):

   ```bash
   COREVELOS_AI_API_KEY=cv_... \
   COREVELOS_AI_BASE_URL=https://api.corevelos.com/api/v1/ai/v1 \
   corevelos-t3code start
   ```

   `start` is idempotent. With a key it lists the models available to that key
   and configures the OpenCode provider, so every catalog model appears in T3
   Code's model picker. Without a key T3 Code still starts; authenticate other
   providers yourself (for example `opencode auth login`).

3. Mint a single-use pairing link:

   ```bash
   corevelos-t3code pair --base-url https://3773-<sandbox-id>.<sandbox-domain>
   ```

   It prints the web pairing URL (`<origin>/pair#token=…`) and the T3 app link
   (`t3code://pair?pairingUrl=…`). Open the pairing URL in a browser on that
   origin (you land in the T3 Code web UI) or paste it into the T3 Code desktop
   or mobile app under **Settings → Environments → Add environment**. Each link
   is single-use and expires (default 10 minutes; `--ttl` / `--label` adjust it).

## Restricted sandboxes (no public port)

Keep the default `restricted` exposure and connect outbound with T3 Connect
(the flow documented by T3 Code and Upstash Box):

```bash
corevelos-t3code start
t3 connect --for you@example.com     # then approve the machine in the T3 app
TUNNEL_TRANSPORT_PROTOCOL=http2 corevelos-t3code stop
# restart through T3's tunnel-friendly serve flags (see T3 docs) or run:
TUNNEL_TRANSPORT_PROTOCOL=http2 t3 serve --host 0.0.0.0 --port 3773 --base-dir /root/.t3 --no-browser /workspace
```

Approving the host in the T3 Code account menu (**T3 Connect**) adds it to your
T3 environments. Pairing codes, provider logins, and agent runs then flow over
the outbound tunnel.

## Corevelos Managed AI

`corevelos-t3code start` builds an OpenCode configuration in memory and passes
it to the T3 server through `OPENCODE_CONFIG_CONTENT`. The configuration adds a
custom OpenAI-compatible provider named `corevelos` whose base URL is
`COREVELOS_AI_BASE_URL` and whose API key is `{env:COREVELOS_AI_API_KEY}`
(OpenCode resolves the placeholder from the inherited environment). Model IDs
and limits come from `GET <base>/models` with your key at start time.

| Environment variable | Meaning |
| --- | --- |
| `COREVELOS_AI_API_KEY` | Model-enabled Corevelos API key (`cv_…` with AI access) |
| `COREVELOS_AI_BASE_URL` | Gateway base ending in `/api/v1/ai/v1` (default: Corevelos Cloud) |
| `COREVELOS_AI_MODEL` | Optional preferred default model ID (`corevelos/<id>` also accepted) |
| `OPENCODE_CONFIG_CONTENT` | Supply your own OpenCode config; skips the managed-AI builder |
| `T3CODE_PORT` / `T3CODE_WORKSPACE` | Override `3773` / `/workspace` at `start` |

Using your own provider (Claude, Codex, OpenCode sign-in, OpenRouter, etc.) is
unaffected: configure it inside T3 Code or its provider CLI as usual. For
environment-variable-only providers, start with `OPENCODE_CONFIG_CONTENT` set
or edit T3 settings in the app.

## Helper reference

```text
corevelos-t3code start    [--port N] [--workspace DIR] [--no-ai]
corevelos-t3code pair     --base-url URL [--ttl 10m] [--label NAME] [--json]
corevelos-t3code status   [--json]
corevelos-t3code stop
corevelos-t3code logs     [-n 80] [-f]
corevelos-t3code version
```

The helper's `logs` output and error tails mask pairing tokens and API keys. The
T3 server's own startup log (`/var/log/t3code/server.log`) contains the initial
one-time pairing credential T3 prints on boot; treat that file as sensitive.

## Operating notes

- **State & lifecycle.** T3 stores durable state in `/root/.t3/userdata`. That
  is part of the sandbox filesystem, so pause/resume and snapshots preserve
  projects, threads, and settings. Forking a sandbox clones the state too; mint
  a fresh pairing link for the fork.
- **Fleet.** Create as many sandboxes as you need from `corevelos-t3code`; each
  is an independent T3 backend. Add each pairing URL as an environment in the
  T3 desktop app to use T3's multi-environment sidebar, load balancing, and
  thread moves. Drive them from CI with `t3 thread start <cwd> "…" --wait --json`
  after pairing, or over ssh/exec.
- **Built-in browser.** The T3 embedded browser downloads its own Chromium on
  first use. T3 refuses to run Chrome as root; this template runs as root, so
  the helper sets `T3CODE_SERVER_BROWSER_SANDBOX=0` and the embedded browser
  stays disabled/unsupported here. Use the sandbox's own ports for web apps.
- **Subscriptions / git credentials.** Sign in to providers with accounts you
  own (`gh auth login`, provider OAuth in T3). Do not bake secrets into images;
  export them at runtime.
- **Rebuild coupling.** T3 Code, OpenCode, Codex, Node, and pnpm versions are
  pinned in the template build recipe; rebuild the template after CubeSandbox
  fabric upgrades (see the operator runbook).
