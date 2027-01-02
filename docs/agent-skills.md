# Corevelos Agent Skills

Corevelos ships production [Agent Skills](https://agentskills.io) from a single canonical source of truth in [`skills/`](../skills/). Every distribution channel — standalone repo install, CLI packaging, MCP (`SEP-2640`), Velos Agent guest injection, and optional SDK bundles — is derived automatically from `skills/` with zero manual duplication.

## Skill Catalog

| Skill | Scope |
| --- | --- |
| [`corevelos`](../skills/corevelos/SKILL.md) | Entry router across MCP, CLI, SDKs, and REST; auth checks, authority boundaries, idempotency, untrusted-output isolation, and error recovery |
| [`corevelos-runtime`](../skills/corevelos-runtime/SKILL.md) | Provision/size MicroVMs, foreground commands, stateful code kernels, background processes/stdin, guest files/images |
| [`corevelos-ssh`](../skills/corevelos-ssh/SKILL.md) | Direct SSH over CubeProxy WebSocket: ephemeral sessions, key/token grants and revocation, per-sandbox host-key pinning, non-root `corevelos` vs OSS `root`, audit/alerting, SSH-ready templates |
| [`corevelos-state`](../skills/corevelos-state/SKILL.md) | Pause/resume, idle auto-pause/wake & TTLs, `full`/`fs-only` snapshots, in-place rollback, forks, persistent volumes |
| [`corevelos-networking`](../skills/corevelos-networking/SKILL.md) | Restricted/public previews, signed preview URLs, scoped browser tokens (`cvs_...`), exposed TCP ports, outbound L7 egress policies & header injection |
| [`corevelos-templates`](../skills/corevelos-templates/SKILL.md) | Engineering, capturing, importing OCI, verifying, and aliasing reusable sandbox templates (plus detached `scripts/run-step.sh`) |
| [`corevelos-hosting`](../skills/corevelos-hosting/SKILL.md) | App Hosting (`https`/`private`/`tcp`/`worker`), GitHub/OCI/template deploys, build/runtime logs, encrypted `.env` revisions, rollbacks |
| [`corevelos-automation`](../skills/corevelos-automation/SKILL.md) | 5-field UTC cron schedules, signed HMAC-SHA256 webhooks, delivery inspection, replay, and secret rotation |
| [`corevelos-evals-and-sdks`](../skills/corevelos-evals-and-sdks/SKILL.md) | 10–250+ parallel sandboxes (`AsyncSandbox`, `Sandbox.bulkKill`), multi-tenant SaaS (`Tenants`, `files.watch`), E2B facade, headless agent backends |
| [`corevelos-agents`](../skills/corevelos-agents/SKILL.md) | Coding agents in sandboxes (Claude Code, Codex, OpenCode), parallel agent swarms with git patch integration/verify/preview, API-key & subscription credential profiles and guided sign-in relay |
| [`corevelos-account`](../skills/corevelos-account/SKILL.md) | Identity, workspaces/projects, `get_limits`, structured `429`/`402`/`quota_exceeded` blockers, VM metrics/logs/cost, billing reads |
| [`corevelos-self-hosting`](../skills/corevelos-self-hosting/SKILL.md) | Deploying and operating self-hosted Corevelos Control Plane + Runtime, Caddy HTTPS, Redis, auth modes, `/mcp`, and BYOC Velos |

## Install & Consumption Channels

### 1. Standalone / Cross-Agent (`skills.sh`)
Install directly into `.agents/skills/` (pinned via `skills-lock.json`) for Claude Code, Codex, Cursor, Windsurf, OpenCode, and other `agentskills.io` hosts:

```bash
npx skills add Corevelos/Corevelos
# Or, when the dedicated lightweight mirror repo is configured:
npx skills add Corevelos/skills
```

### 2. Corevelos CLI
Install or update canonical bundled skills offline with zero credentials:

```bash
corevelos skills list --json
corevelos skills install                  # Project-local .agents/skills/
corevelos skills install --global         # User-global ~/.agents/skills/
corevelos skills install --agent claude --agent cursor --dry-run --json
```

### 3. Hosted & Local MCP (`SEP-2640` / `io.modelcontextprotocol/skills`)
Both the self-hosted `/mcp` endpoint and local `corevelos mcp start` advertise `capabilities.extensions["io.modelcontextprotocol/skills"]` alongside `resources`:
- `skills/list` returns complete skill manifests (verbatim `frontmatter` + complete `resources` list with exact raw UTF-8 `size` and lowercase `sha256:{hex}` digests).
- `skills/get` returns one skill manifest by `skill://<name>/SKILL.md` URI (returning `-32602` Invalid params for unknown URIs).
- `resources/read` serves `SKILL.md` and every supporting file over `skill://<name>/<path>` matching exact manifest bytes and digests.
- **Fallback for pre-SEP-2640 hosts:** Read-only MCP tools `list_skills` and `get_skill` (plus direct `skill://` resources) expose the exact same canonical content.

### 4. SDK Packages (Optional Version-Pinned Extractors)
Most coding agents do not scan `node_modules` or `site-packages`. Prefer `npx skills add`, `corevelos skills install`, or MCP above. Published SDK packages optionally bundle `skills/` for version-pinned extractors (`skills-npm`, `npm-skills`, `skillpm`).

## Authoring & Validation

Edit canonical skills **only** under `skills/<skill-name>/`, then sync and verify:

```bash
pnpm run sync:skills
pnpm run check:skills
pnpm run check:boundary
```

`check:skills` validates `agentskills.io` frontmatter rules, name/folder parity, LF line endings, relative link targets, zero orphaned supporting files, script syntax/`--help` exit codes, SEP-2640 size/count caps, and byte-identical sync with `packages/control-plane/skills/`.
