---
name: corevelos-automation
description: Automate recurring Corevelos sandbox allocation with UTC cron schedules (`create_schedule`, `update_schedule`) and signed event webhooks (`create_webhook`, HMAC-SHA256 verification, `list_webhook_deliveries`, `redeliver_webhook`, `rotate_webhook_secret`). Use for scheduled sandboxes, lifecycle event notifications, or delivery failures. Do not use for one-off background commands (`corevelos-runtime`).
---

# UTC Cron Schedules & Signed Event Webhooks

Use `corevelos` for shared contracts and cleanup. Tool names below carry the `corevelos_` prefix in MCP. Schedules and webhooks create standing billable/external effects — only target an intended receiver and requested recurrence.

## Key Mental Model
A schedule stores a `create_sandbox` specification and supports two modes:
- **Webhook-driven sandbox allocation (default, no `job`):** Each fire allocates a VM and emits `schedule.fired` (or `schedule.failed`); it does **not** run a guest command — an authorized webhook receiver must perform downstream work.
- **Scheduled command job (`job: { command, timeoutMs }`, `timeoutMs` 1,000–600,000 ms):** Runs one bounded shell command inside a restricted, finite-lifetime sandbox and releases the VM afterward before reporting outcome.

Both modes require a registered webhook endpoint (`webhook_required` otherwise) so failed runs never go unnoticed. Creating a schedule alone never proves the recurring workflow succeeds.

## 1. End-to-End Setup Workflow
Follow this order because schedules fail admission (`webhook_required`) without a matching webhook and secret destination:
1. **Pick a durable `secretSandboxId`:** Choose an authorized VM that supports `chmod` and will outlive the automation (identify by `sandboxId`, never hostname alone). Deleting the only copy of the secret breaks verification for active automation.
2. **Register the webhook (`create_webhook`):** Pass `url` (HTTPS in production; HTTP for local tests), `events`, `secretSandboxId`, and optional `description`/`projectId`. For schedules, subscribe to **both** `schedule.fired` and `schedule.failed`. The tool writes the secret directly to a private `0600` file and returns `secretPath` — the secret never enters tool output. Never print or echo `secretPath`.
3. **Build & verify the receiver:**
   - **Signature:** Verify `x-corevelos-signature` (`sha256=<hex>`) as HMAC-SHA256 over `${x-corevelos-timestamp}.${rawBody}` using the exact raw request bytes and constant-time comparison (or the SDK verifier).
   - **Freshness & idempotency:** `x-corevelos-timestamp` is whole Unix seconds — enforce a 5-minute window. Deduplicate by event ID (`x-corevelos-delivery` identifies a single delivery attempt, not the logical event).
   - **Fast ACK:** Return a `2xx` promptly within the sender's attempt deadline and enqueue heavier downstream work asynchronously. Arrival alone does not prove acknowledgement.
4. **Create the schedule (`create_schedule`):** Pass `cron`, `sandbox`, optional `job: { command, timeoutMs }`, `name`, and `enabled` (default `true`).
   - `cron` is **exactly 5 numeric UTC fields** (`minute hour day-of-month month day-of-week`) — no seconds, named months/days, `@macros`, or local timezones. Convert user timezones to UTC explicitly.
   - Keep `enabled: false` for setup-only requests or when recurrence is unclear; never invent an aggressive cadence just to see a fast fire.

## 2. Supported Event Names
`sandbox.created`, `sandbox.paused`, `sandbox.resumed`, `sandbox.killed`, `sandbox.timed_out`, `snapshot.created`, `schedule.fired`, `schedule.failed`.

Registration never retroactively delivers past events.

## 3. Bounded Observation, Updates, Rotation & Teardown
- **Inspecting schedules:** `list_schedules` / `get_schedule(scheduleId)` show `enabled`, stored spec (env values redacted), optional `job`, `nextRunAt`, last run, and failure state. `update_schedule(scheduleId, changes)` updates `name`/`cron`/`enabled`/`sandbox`/`job` (`changes.sandbox` replaces the entire spec; `job: null` returns to webhook-driven allocation). Re-enabling starts from now without backfill.
- **Bounded test fire:** Poll near `nextRunAt` in short intervals and set `enabled: false` immediately once the intended fire is observed (before validating the spawned VM or deliveries). Account for tool latency before the next cron tick; disabling cannot cancel an already-admitted fire, so reconcile spawned VMs afterward using unique `metadata`. Leave recurrence enabled only when ongoing execution was requested.
- **Webhook inspection & replay:**
  - `list_webhooks` / `get_webhook(webhookId)` inspect config; `list_webhook_deliveries(webhookId, limit?, cursor?, status?)` inspects `queued`/`delivered`/`failed` attempts and status codes.
  - `redeliver_webhook(webhookId, deliveryId)` queues a **new** delivery (not an exactly-once replay) — fix the receiver cause first.
  - `update_webhook(webhookId, changes)` updates URL/events/description; pending retries use the URL and signing secret active at attempt time.
- **Secret rotation:** `rotate_webhook_secret(webhookId, secretSandboxId)` immediately replaces the signing secret and returns a new `secretPath`. Reload the receiver promptly (rotation only signs future attempts; it cannot re-verify older payloads).
- **Safe teardown order:** Disable or `delete_schedule` **before** `delete_webhook`. Neither deletes previously spawned sandboxes — reclaim disposable VMs explicitly.

Report **configured**, **fired**, **delivered**, and **processed** as four separate verified stages.
