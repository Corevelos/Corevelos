---
name: corevelos-evals-and-sdks
description: Build high-concurrency Corevelos applications with the TypeScript (`@corevelos/sdk`) and Python (`corevelos` `AsyncSandbox`) SDKs — 10–250+ parallel agent evals and RLVR rollouts, bounded semaphores, `metadata` tagging, `bulk_kill` / `Sandbox.bulkKill`, multi-tenant sandbox-per-user SaaS (`Tenants.upsertQuota`, `files.watch`, signed previews, scoped browser tokens), E2B migration facade (`@corevelos/sdk/e2b`, `corevelos.e2b`), and headless agent templates (`claude-code`, `openhands`, `hermes-agent`). Use when writing SDK code, running parallel benchmarks, or building multi-tenant sandbox apps. Do not use for interactive 1–2 VM MCP workflows (`corevelos-runtime`).
license: Apache-2.0
metadata:
  author: corevelos
  version: "1.0.0"
---

# Parallel Agent Evals, Multi-Tenant SaaS & Corevelos SDKs

Use `corevelos` for auth setup (`COREVELOS_API_KEY` + optional `COREVELOS_API_URL`) and error handling. Read [references/sdk-patterns.md](references/sdk-patterns.md) for complete copy-ready TypeScript, Python async, multi-tenant SaaS, and E2B migration recipes.

## 1. Parallel Evals & RL Rollouts (10–250+ Concurrent MicroVMs)

Never loop sequentially over MCP tools for batch sweeps — use `@corevelos/sdk` (TypeScript) or `corevelos` (`AsyncSandbox` in Python):

1. **Share one pooled client:** Instantiate one `CorevelosClient({ maxRetries: 5 })` (TS) or `async with AsyncCorevelosClient(max_connections=300, max_retries=5) as client:` (Python). Both honor `429`/`503` `Retry-After` headers with jittered backoff and automatically attach an `Idempotency-Key` on `create`.
2. **Bound concurrency explicitly:** Gate boot + run tasks behind an `asyncio.Semaphore(N)` or JS worker pool sized to your deployment/tier concurrency ceiling (check `Sandbox.getQuotaSummary()` or `GET /api/v1/sandboxes/summary`).
3. **Tag every VM with `metadata`:** Always pass `{ run_id: runId, task_id: taskId }` and set `autoPause: false` + a finite `timeoutSeconds` (e.g., `300`) so failed eval VMs never linger as billable paused snapshots.
4. **Always clean up in `try...finally` + `bulkKill` safety net:**
   - Kill each sandbox in its task's `finally` block (or `async with await AsyncSandbox.create(...) as sb:` in Python).
   - Call `Sandbox.bulkKill({ client, metadata: { run_id: runId } })` (TS) or `await AsyncSandbox.bulk_kill(client=client, metadata={"run_id": run_id})` (Python) in the outer `finally` block.
   - From shell / CI, preview then reap leaked runs non-interactively:
     ```bash
     corevelos sandbox kill --metadata run_id=eval-42 --dry-run --format json
     corevelos sandbox kill --metadata run_id=eval-42 --format json
     ```
5. **Pass explicit `timeoutMs` on guest commands:** Never rely on unbounded waits in grading scripts (`sb.commands.run("pytest -q", timeout_ms=120_000)`).

## 2. Multi-Tenant "Sandbox-per-User" SaaS Pattern

When building an AI IDE, workspace product, or user-facing coding environment on Corevelos:
1. **Isolate quotas per end-user (`Tenants`):** Call `Tenants(client).upsertQuota(projectId, tenantId, { maxRunningSandboxes, maxPausedSandboxes, spendCapMicros })` (when tenant quotas are enabled) and tag every VM with `metadata: { tenant_id: tenantId }`.
2. **Enable idle auto-pause + transparent wake:** Create workspaces with `autoPause: true`, `autoResume: true`, `idleTimeoutSeconds: 300`, `pausedTtlSeconds: 7 * 86_400`, and `exposure: "restricted"`.
3. **Never expose `COREVELOS_API_KEY` to browsers:**
   - Mint signed per-port preview URLs with `sb.getPreviewUrl(3000, { signed: true, ttlSeconds: 900 })` (supports HTTP + WebSocket/HMR and single-flight wake).
   - Mint single-sandbox scoped browser tokens (`cvs_...`) with `sb.createScopedToken({ scopes: ['files', 'pty', 'ports'], allowedPorts: [3000], ttlSeconds: 900 })`.
4. **Stream live filesystem changes:** Use `sb.files.watch('/workspace', { recursive: true })` (SSE) instead of polling `files.list()`.

## 3. E2B Facade & Headless Agent Templates

- **Migrating from E2B:** Import from `@corevelos/sdk/e2b` (TS) or `corevelos.e2b` (Python) for `CodeInterpreter`, `betaPause`/`beta_pause`, and `close()`. Note: the third-party `e2b` package cannot point directly at Corevelos's control-plane API; use Corevelos's official facade so auth, quotas, and metering remain enforced.
- **Headless agent templates (TypeScript SDK subpaths):** `@corevelos/sdk/claude-code` (`ClaudeBackend`), `@corevelos/sdk/openhands` (`OpenHandsBackend`), and `@corevelos/sdk/hermes-agent` (`HermesBackend`) manage restricted-ingress agent VMs with independent generated credentials (`generate*Credentials()`) and persisted task UUIDs for idempotent reconciliation. Always persist the create `idempotencyKey` and generated credentials before calling `.create()`.

## 4. SDK Surface Differences to Know

- **Python `AsyncSandbox`** is optimized for high-concurrency evals/RL and omits `pty`, `fork`, `rollback`, `get_metrics`, `get_logs`, `stream_code`, and `get/set_network_policy` (all available on sync `Sandbox`).
- **TypeScript `@corevelos/sdk`** additionally includes `Hosting`, `Projects`, `Organizations`, `Auth`, `getLimits`, and headless agent subpaths.
- Both SDKs raise `CorevelosApiError` (`status`, `code`, `details`) on HTTP errors and `CorevelosContractError` on response schema drift.
