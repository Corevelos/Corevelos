# Coding Agents, Swarms & Credential Profiles

Corevelos runs coding-agent CLIs inside MicroVM sandboxes, fans work across many sandboxes in parallel, and manages the credentials those agents need — API keys **and** vendor subscription logins.

- **Agent Runtime** — `corevelos-agent`, an in-sandbox control server driving `claude` (Claude Code), `codex` (Codex CLI), `opencode` (OpenCode) and `pi` (Pi coding agent). Installed and started on demand; the control plane exposes it behind normal API authentication.
- **Agent Swarms** — one request fans out 1–64 tasks across worker sandboxes (fresh from a template or forked from a prepared source sandbox), persists normalized events in PostgreSQL, optionally collects git patches, merges them into an integration sandbox, runs a verification command, and exposes a preview port.
- **Agent Credentials** — account-level credential profiles with multiple accounts per provider (one active), covering API keys, OAuth/setup tokens, `/login` auth files, Bedrock, and guided browser/device sign-in relay.

All three are available over REST, the built-in `/mcp` server (MCP tools listed below), the official SDKs/CLI, and the console:
- **Agents** (`/agents`) prompts and follows conversations inside a machine, with live normalized events, steering and interruption.
- **Agent swarms** (`/swarms`) creates template or fork swarms, filters and inspects tasks, follows the live event log, steers or interrupts tasks, views task patches, and shows integration verification and preview results.
- **Agent credentials** (`/credentials`) manages credential profiles and accounts, tests accounts, and runs guided subscription sign-in with a live relay status panel.

## Agent Runtime (per sandbox)

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/v1/sandboxes/{sandboxId}/agent` | Ensure runtime is installed/running; returns capabilities and harness availability |
| `GET` | `/api/v1/sandboxes/{sandboxId}/agent/conversations` | List persistent conversations |
| `GET` | `/api/v1/sandboxes/{sandboxId}/agent/conversations/{conversationId}` | One conversation |
| `POST` | `/api/v1/sandboxes/{sandboxId}/agent/prompts` | Submit a prompt (202 queued) |
| `GET` | `/api/v1/sandboxes/{sandboxId}/agent/prompts/{promptId}` | Prompt turn status, summary, exit code, error |
| `GET` | `/api/v1/sandboxes/{sandboxId}/agent/events` | Cursor-paged normalized events (`waitMs` long-poll) |
| `POST` | `/api/v1/sandboxes/{sandboxId}/agent/steer` | Interrupt the current turn and queue a new prompt in the same conversation |
| `POST` | `/api/v1/sandboxes/{sandboxId}/agent/interrupt` | Stop the active turn (optionally one conversation) |

**How it works.** The first agent call on a sandbox writes the runtime to `/opt/corevelos/agent/runtime.py` (through the files API) and starts it as a background process on port 8671 with a Bearer key derived as `HMAC-SHA256(API_KEY_PEPPER, "corevelos-agent-runtime:v1:<sandboxId>")`. Nothing secret is stored in PostgreSQL, and a forked child derives its own key — a copied runtime process from the parent is terminated on first use and a fresh one is installed. Templates only need `python3` plus the relevant harness CLI (`claude`, `codex`, `opencode` or `pi`).

**Conversations.** Conversation and prompt state (and the harness's own session id for resume) is stored on disk inside the sandbox and survives pause/resume, `full` snapshots and forks. Events are also persisted in the sandbox and served with monotonic cursors; the API proxies them. Event types: `prompt`, `session`, `text`, `tool_start`, `tool_result`, `error`, `turn_end`.

**Prompt controls.** `prompt` accepts `harness`, `model`, `cwd`, `conversationId` (continue) or `newConversation`, `timeoutSeconds`, `title`, write-only `env`, `credentialProfile`, and an `idempotencyKey` (retry-safe replay). `steer` interrupts the in-flight turn and enqueues the new prompt on the same conversation so session history is preserved. A non-default `cwd` that does not exist in the sandbox fails the prompt with a clear `cwd does not exist in sandbox` error instead of silently falling back.

**Harness adapters.**

- **Claude** — `claude -p --output-format stream-json --verbose --dangerously-skip-permissions`, resuming with `--resume <sessionId>`. Automatically maps DeepSeek fallbacks when only `DEEPSEEK_API_KEY` is present.
- **Codex** — `codex exec --json` with repository-check/sandbox flags detected from the CLI; resumes via `resume` (same session id). Supplies `CODEX_API_KEY` (falling back to `OPENAI_API_KEY`) and translates `OPENAI_BASE_URL` (or `COREVELOS_AI_BASE_URL`) into Codex's `openai_base_url` config override, so API keys, compatible endpoints and `corevelos-ai-key` work headlessly on current Codex CLI versions. Transient retry `error` events are cleared by a successful `turn.completed`.
- **OpenCode** — `opencode run --format json`, `--session` resume, normalizes `step_start`/`text`/`tool_use`/`step_finish` events (including nested error messages), and automatically configures the Corevelos gateway provider when `COREVELOS_AI_*` variables are supplied. Headless harnesses run with `stdin` closed (`/dev/null`) so CLIs never block waiting on inherited input.
- **Pi** — `pi --print --mode json --approve`, resuming with `--session-id`, and an isolated `PI_CODING_AGENT_DIR` whose `models.json` merges the sandbox's existing providers with a `corevelos` provider built from `COREVELOS_AI_BASE_URL` / `COREVELOS_AI_API_KEY` (falling back to `OPENAI_BASE_URL` / `OPENAI_API_KEY`). Environment credentials (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `MISTRAL_API_KEY`, `XAI_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`/`GOOGLE_API_KEY`, `DEEPSEEK_API_KEY`, `MOONSHOT_API_KEY` → `moonshotai`, `KIMI_API_KEY` → `kimi-coding`) map to Pi provider names. Normalizes `session`, `message_update` (text/tool-call deltas), `tool_execution_end` and `message_end` events, including `stopReason: "error"` failures.

## Agent Swarms (parallel fan-out)

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/v1/swarms` | Create a swarm (201; 200 on idempotent replay) |
| `GET` | `/api/v1/swarms` | List swarms (cursor paging, status filter) |
| `GET` | `/api/v1/swarms/{swarmId}` | Swarm summary + tasks |
| `DELETE` | `/api/v1/swarms/{swarmId}` | Cancel workers and delete the swarm |
| `GET` | `/api/v1/swarms/{swarmId}/events` | Durable cursor-paged event log (`taskId`, `types`, `waitMs`) |
| `POST` | `/api/v1/swarms/{swarmId}/collect` | Collect patches and run integration |
| `POST` | `/api/v1/swarms/{swarmId}/cancel` | Cancel; kills worker sandboxes by default |
| `GET` | `/api/v1/swarms/{swarmId}/tasks/{taskId}` | One task |
| `GET` | `/api/v1/swarms/{swarmId}/tasks/{taskId}/patch` | Collected git diff + shortstat |
| `POST` | `/api/v1/swarms/{swarmId}/tasks/{taskId}/steer` | Steer a running task |
| `POST` | `/api/v1/swarms/{swarmId}/tasks/{taskId}/interrupt` | Interrupt a running task |

**Provisioning modes.**

- **Template mode** — each task gets a fresh sandbox from `template` (or the deployment default). Use `setupCommand` for per-worker preparation.
- **Fork mode** (`sourceSandboxId`) — each task gets a forked copy of a running source sandbox (full memory snapshot + CoW child). This is the "prepare once, fork N copies" recipe: clone and install dependencies once, then fan out N copies. Workers inherit the prepared filesystem and conversations; agent runtimes are reprovisioned per worker. A paused source is resumed automatically. Each fork creates a transient snapshot returned as `forkedFrom.snapshotId`; the orchestrator deletes it when the worker sandbox is killed (including on `cancel` and `autoCleanup`).

**Execution.** A single-flight runner ticks once per second. Queued tasks start up to `concurrency` at a time (`concurrency` 1–64, default 4); each task provisions a sandbox, runs `setupCommand` if set, submits the prompt (with `promptPrefix`, swarm/task `env`, and `credentialProfile`), then polls the runtime's normalized events into `agent_swarm_events` on every pass. Swarm events have types `swarm`, `task`, `agent`, `integration`, and `error`. Each sandbox is labelled with `agent_swarm_id`, `agent_swarm_task` and `agent_swarm_task_index` metadata.

**Patch collection and integration.** For completed tasks (unless `integration.collectPatches` is `false`) the runner runs `git add -A && git diff --cached --binary` in the task's `cwd`, capturing shortstat plus the unified diff (truncated and flagged when over the byte cap). With `integration.enabled` (default when `integration` is supplied) and all tasks terminal, the runner merges into a base sandbox:

1. `integration.baseSandboxId` if given (resumed if paused);
2. otherwise the swarm's `sourceSandboxId` in fork mode;
3. otherwise a fresh sandbox from `integration.template` / swarm `template`.

Each non-empty, non-truncated patch is written to `/tmp` and applied with `git apply --3way --whitespace=nowarn` (an already-applied patch from a crashed-then-retried integration is detected with `git apply --reverse --check` and treated as applied). `verifyCommand` then runs in the integration sandbox; `previewPort` yields `integrationResult.previewPath` (`/api/v1/preview/{sandboxId}/{port}/`). An automatically created integration sandbox is kept for inspection (`keepBase: true` default); `keepBase: false` kills it after the step.

Swarm status: `queued → provisioning → running → integrating → completed | failed`, plus `cancelled`. A swarm completes when at least one task completed and integration (if enabled) succeeded; otherwise it fails. Per-task outcomes (`completed`, `failed`, `interrupted`, `cancelled`) and per-patch results (`applied`, `skipped`) are always preserved.

**Durability.** Swarm state lives in PostgreSQL (`agent_swarms`, `agent_swarm_tasks`, `agent_swarm_events`), with write-only env maps sealed via AES-256-GCM. On restart: `provisioning` tasks are re-queued (their half-built sandbox is killed first), `running` tasks continue polling their existing sandbox/conversation, and an interrupted `integrating` step re-runs idempotently. `autoCleanup: true` kills a worker sandbox and deletes its fork snapshot as soon as the task settles; leave it false to inspect workers or collect patches manually.

## Agent Credentials & Authentication

Agents need more than API keys: Claude Pro/Max and ChatGPT Plus/Pro are subscription logins that vendor CLIs read from OAuth env vars or auth files. Corevelos models both as account-level credential profiles.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/v1/agent-credentials/providers` | Provider catalogue (fields, harness mapping, relay support) |
| `GET`/`POST` | `/api/v1/agent-credentials/profiles` | List / create profiles (`copyFrom` copies API-key accounts only) |
| `GET`/`PATCH`/`DELETE` | `/api/v1/agent-credentials/profiles/{profileId}` | Read (id or name), rename, delete non-default |
| `POST` | `/api/v1/agent-credentials/profiles/{profileId}/default` | Make profile the caller's default |
| `GET` | `/api/v1/agent-credentials/profiles/{profileId}/accounts` | Accounts in a profile (secrets never returned) |
| `POST` | `/api/v1/agent-credentials/accounts` | Add an account (`profile` optional; defaults to default profile) |
| `DELETE` | `/api/v1/agent-credentials/accounts/{accountId}` | Delete account (auto-promotes oldest remaining if active) |
| `POST` | `/api/v1/agent-credentials/accounts/{accountId}/activate` | Switch the active account for that credential |
| `POST` | `/api/v1/agent-credentials/accounts/{accountId}/test` | Decrypt and report env-var names / login-file paths mapped (no values) |
| `POST` | `/api/v1/agent-credentials/login-sessions` | Start guided subscription sign-in (`claude-subscription`, `chatgpt-subscription`) |
| `GET` | `/api/v1/agent-credentials/login-sessions/{sessionId}` | Poll status, authorization URL, device code |
| `POST` | `/api/v1/agent-credentials/login-sessions/{sessionId}/submit` | Forward pasted verification code/input to the CLI |
| `DELETE` | `/api/v1/agent-credentials/login-sessions/{sessionId}` | Cancel and destroy the sign-in sandbox |

### Profiles and accounts

- Credentials are scoped to the workspace subject (`organizationId ?? sub`) and stored in `agent_credential_profiles` / `agent_credential_accounts`.
- A `default` profile is created lazily. `prompt_agent` / `steer_agent` / `create_swarm` take `credentialProfile` (id or name); omitted selects the default; `"none"` disables profile injection (useful with explicit per-turn `env`).
- Each credential provider holds multiple accounts with **exactly one active** (partial unique index plus advisory-locked transactions). The first account is active automatically; adding another with `activate: true` or calling `activate` switches. Deleting the active account promotes the oldest remaining account for the same credential.
- Secrets are sealed with AES-256-GCM using a deploy-key derived via SHA-256 (`corevelos-agent-credential:v1:...` from `VELOS_ENCRYPTION_KEY`) and never appear in responses, events, swarm records, or logs. A non-secret `summary` (masked tail, email extracted from `auth.json`/`.credentials.json` when present, AWS region) is returned for display.
- `copyFrom` copies API-key/cloud/token accounts; subscription and login-file accounts are never copied.

### Supported providers and harness mapping

| Provider | Input | Mapping |
| --- | --- | --- |
| `claude-subscription` | `claude setup-token` token (`loginFile` non-JSON / `secret.oauthToken`) or `~/.claude/.credentials.json` (`loginFile` JSON / `secret.content`) | `CLAUDE_CODE_OAUTH_TOKEN` and/or login file `~/.claude/.credentials.json` (0600) for `claude` |
| `anthropic-api-key` | `apiKey` | `ANTHROPIC_API_KEY` for `claude`, `opencode`, `pi` |
| `chatgpt-subscription` | `~/.codex/auth.json` contents | login file `~/.codex/auth.json` for `codex` |
| `openai-api-key` | `apiKey` | `codex`: `CODEX_API_KEY` + `OPENAI_API_KEY`; `opencode`: `OPENAI_API_KEY`; `pi`: `OPENAI_API_KEY` |
| `opencode-login` | `~/.local/share/opencode/auth.json` contents | login file for `opencode` |
| `openrouter-api-key` | `apiKey` (+ model at prompt time) | `claude`: `ANTHROPIC_BASE_URL=https://openrouter.ai/api` + `ANTHROPIC_AUTH_TOKEN`; `opencode`: `OPENROUTER_API_KEY`; `pi`: `OPENROUTER_API_KEY` |
| `deepseek-api-key` | `apiKey`, optional `metadata.model` | `claude`: `https://api.deepseek.com/anthropic` + auth token + model (`deepseek-chat` default); `codex`: `OPENAI_BASE_URL=https://api.deepseek.com/v1` + `CODEX_API_KEY` + `OPENAI_API_KEY`; `opencode`: `DEEPSEEK_API_KEY`; `pi`: `DEEPSEEK_API_KEY` |
| `xai-api-key` | `apiKey` (+ Grok model) | `codex`: `OPENAI_BASE_URL=https://api.x.ai/v1` + `CODEX_API_KEY` + `OPENAI_API_KEY`; `opencode`: `XAI_API_KEY`; `pi`: `XAI_API_KEY` |
| `gemini-api-key` | `apiKey` | `GEMINI_API_KEY` + `GOOGLE_GENERATIVE_AI_API_KEY` for `opencode`, `pi` |
| `mistral-api-key` | `apiKey` | `MISTRAL_API_KEY` for `opencode`, `pi` |
| `moonshot-api-key` | `apiKey` (+ Kimi model) | `claude`: `https://api.moonshot.ai/anthropic` + auth token; `opencode`: `MOONSHOT_API_KEY`; `pi`: `MOONSHOT_API_KEY` (Moonshot AI provider) |
| `aws-bedrock` | `secret.accessKeyId` + `secret.secretAccessKey` (+ `sessionToken`) or `secret.bearerToken`; `metadata.region` required | `CLAUDE_CODE_USE_BEDROCK=1` (claude only), `AWS_REGION`, AWS credentials or `AWS_BEARER_TOKEN_BEDROCK` for `claude`, `opencode` |
| `corevelos-ai-key` | `apiKey` (`cv_…`) + `metadata.baseUrl` (+ optional `metadata.model`) | `COREVELOS_AI_BASE_URL`, `COREVELOS_AI_API_KEY`, optional `COREVELOS_AI_MODEL` for `codex`, `opencode`, `pi` |
| `custom-api-key` | `apiKey` + `metadata.baseUrl` | `claude`: `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`; `codex`: `OPENAI_BASE_URL` + `CODEX_API_KEY` + `OPENAI_API_KEY`; `pi`: `OPENAI_BASE_URL` + `OPENAI_API_KEY` |
| `github-token` | `apiKey` | `GH_TOKEN` + `GITHUB_TOKEN` for every harness (auxiliary; injected alongside the model credential) |

Composition rules:

1. **Per-harness priority.** Iterating the priority order, the first active primary provider that produces an injection supplies model access and lower-priority primaries are skipped: `claude` — claude-subscription, anthropic, aws-bedrock, openrouter, deepseek, moonshot, custom; `codex` — chatgpt-subscription, openai, deepseek, xai, corevelos-ai, custom; `opencode` — opencode-login, anthropic, openai, openrouter, deepseek, gemini, mistral, xai, moonshot, aws-bedrock, corevelos-ai; `pi` — anthropic, openai, openrouter, deepseek, gemini, mistral, xai, moonshot, corevelos-ai, custom. `github-token` is auxiliary and applied on top.
2. **Least privilege.** Only the harness's own variables/files are produced — a Claude turn never receives `OPENAI_API_KEY`.
3. **Explicit overrides.** Per-turn `env` is merged over profile-derived env (and is write-only); login files from the profile are still written unless `credentialProfile: "none"` disables profile injection.
4. **Direct delivery.** Credentials are delivered into the worker's harness environment and as `0600` login files inside the sandbox at turn start. Events, prompts, swarm records and API responses never include secret values. Because the real credential exists inside the worker sandbox, use dedicated profiles/accounts for agent workloads, scope tokens tightly, and dispose of sandboxes/swarms when done. (Unlike a placeholder credential proxy, the egress proxy currently adds static headers rather than substituting placeholders; see the API reference for egress header injection.)

### Guided subscription sign-in relay

Browser-based subscriptions can be connected without extracting tokens by hand. Configure a sandbox template that ships the vendor CLI via `AGENT_LOGIN_TEMPLATE_CLAUDE` / `AGENT_LOGIN_TEMPLATE_CODEX` (or pass `template` on the session):

1. `POST /api/v1/agent-credentials/login-sessions` with `{ credentialId, profile?, label?, template? }` creates a short-lived sandbox (15-minute session TTL, sandbox timeout 900s) and runs the vendor CLI under a pseudo-terminal (`script -qec` when available):
   - **Claude** — `claude setup-token`. The session exposes the `https://claude.ai/oauth/authorize…` URL. After the user authorizes in the browser, `POST …/submit` with the pasted code forwards it to the CLI's stdin. When the CLI prints the `sk-ant-oat…` token, the session stores it as a `claude-subscription` account (token) and destroys the sandbox.
   - **Codex** — `codex login --device-auth`. The session exposes the verification `url` and device `code`; it polls `~/.codex/auth.json` in the sandbox and stores the file contents as a `chatgpt-subscription` account automatically once authorized.
2. Poll `GET …/login-sessions/{sessionId}` for `status`, `url`, `code`, and the created `account`. Raw CLI output is never persisted or returned; errors are reduced to static messages and exit codes.

Session statuses: `starting`, `pending`, `completed`, `failed`, `expired`, `cancelled`. Sessions are held in memory and are scoped to the caller's subject.

Manual alternatives: add `claude-subscription` with a setup token produced by `claude setup-token` on your own machine, or paste `~/.claude/.credentials.json`, `~/.codex/auth.json`, or `~/.local/share/opencode/auth.json` via `loginFile` when adding an account.

**Limitations.** Subscription OAuth tokens expire eventually; because login files are delivered per turn, refreshed tokens obtained inside a sandbox are not written back to the stored account — re-run the sign-in relay or paste fresh credentials when a session expires. The relay requires the vendor CLI inside the chosen template.

## MCP tools

The built-in `/mcp` server exposes:

- Agent runtime: `get_agent_capabilities`, `list_agent_conversations`, `get_agent_conversation`, `prompt_agent`, `get_agent_prompt`, `agent_events`, `steer_agent`, `interrupt_agent`.
- Swarms: `create_swarm`, `list_swarms`, `get_swarm`, `swarm_events`, `get_swarm_task`, `get_swarm_task_patch`, `steer_swarm_task`, `interrupt_swarm_task`, `collect_swarm`, `cancel_swarm`, `delete_swarm`.
- Credentials: `list_agent_credential_providers`, `list_agent_credential_profiles`, `get_agent_credential_profile`, `create_agent_credential_profile`, `delete_agent_credential_profile`, `list_agent_credential_accounts`, `add_agent_credential_account`, `activate_agent_credential_account`, `test_agent_credential_account`, `delete_agent_credential_account`, `start_agent_login`, `get_agent_login_session`, `submit_agent_login`, `cancel_agent_login`.

The `corevelos-agents` skill (`skills/corevelos-agents/SKILL.md`) documents the same workflows as a playbook for agents using the platform.

## Configuration

| Variable | Purpose |
| --- | --- |
| `VELOS_ENCRYPTION_KEY` | Master key (already used for Velos BYOC). Domain-separated with SHA-256 to derive the swarm env sealer and agent credential cipher |
| `API_KEY_PEPPER` | Existing deployment pepper; derives per-sandbox agent runtime keys |
| `AGENT_LOGIN_TEMPLATE_CLAUDE` | Default sandbox template for Claude subscription sign-in relay (must include `claude`) |
| `AGENT_LOGIN_TEMPLATE_CODEX` | Default sandbox template for Codex device sign-in relay (must include `codex`) |

Migrations: `20270102000000_core_agents_swarms.sql` adds `agent_swarms`, `agent_swarm_tasks`, `agent_swarm_events`, `agent_credential_profiles`, and `agent_credential_accounts`.

## Related

- [Parallel Evals](./parallel-evals.md) — concurrency limits and bulk operations for large sandbox fleets
- [Previews & Lifecycle](./previews-and-lifecycle.md) — preview URLs and auto-pause/resume
- [MCP & API Keys](./mcp-and-api-keys.md) — `cv_...` API keys and MCP setup
- [Agent Skills](./agent-skills.md) — the bundled skills index
