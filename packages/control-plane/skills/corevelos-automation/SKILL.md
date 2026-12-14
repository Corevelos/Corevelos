---
name: corevelos-automation
description: Automate recurring Corevelos sandbox allocation with 5-field UTC cron schedules (`create_schedule`, `update_schedule`, `Schedules` SDK) and signed event webhooks (`create_webhook`, HMAC-SHA256 verification, `list_webhook_deliveries`, `redeliver_webhook`, `rotate_webhook_secret`). Use for scheduled sandboxes, lifecycle event notifications, or webhook delivery failures. Do not use for one-off background commands (`corevelos-runtime`).
license: Apache-2.0
metadata:
  author: corevelos
  version: "1.0.0"
---

# UTC Cron Schedules & Signed Event Webhooks

Use `corevelos` for auth checks, idempotency, and cleanup. Schedules and webhooks create standing billable/external effects — only target an intended receiver and requested recurrence. Read [references/webhook-verification.md](references/webhook-verification.md) for exact headers and TypeScript/Python HMAC verification snippets.

## Key Mental Model
A schedule stores a `create_sandbox` specification and supports two modes:
- **Webhook-driven sandbox allocation (default, no `job`):** Each fire allocates a VM and emits `schedule.fired` (or `schedule.failed`); it does **not** run a guest command — an authorized webhook receiver performs downstream work.
- **Scheduled command job (`job: { command, timeoutMs }`, `timeoutMs` 1,000–600,000 ms):** Runs one bounded shell command inside a restricted, finite-lifetime sandbox and releases the VM afterward before reporting outcome.

Both modes require a registered webhook endpoint subscribed to `schedule.fired` and `schedule.failed` (`webhook_required` otherwise) so failed runs never go unnoticed.

## 1. End-to-End Setup Workflow

Follow this order (webhooks first, then schedules):
1. **Pick a durable secret destination (MCP):** In MCP, `create_webhook` requires `secretSandboxId` — an authorized VM that supports `chmod` and will outlive the automation (identify by `sandboxId`, never hostname alone). Deleting the only copy of the secret breaks verification. (In SDK/REST, `POST /api/v1/webhooks` returns the signing secret once at creation — store it in your secret manager.)
2. **Register the webhook (`create_webhook` / `Webhooks.create`):** Pass `url` (HTTPS in production; HTTP for local loopback tests), `events`, `secretSandboxId` (MCP), and optional `description`/`projectId`. For schedules, subscribe to **both** `schedule.fired` and `schedule.failed`. In MCP, the secret is written directly to a private `0600` file and never enters tool output — **never print or echo `secretPath`**.
3. **Build & verify the receiver:**
   - **Signature:** Verify `x-corevelos-signature` (`sha256=<hex>`) as HMAC-SHA256 over `${x-corevelos-timestamp}.${rawBody}` using exact raw UTF-8 request bytes and constant-time comparison (`verifyWebhookSignature` in TS / `verify_webhook_signature` in Python).
   - **Freshness & idempotency:** `x-corevelos-timestamp` is whole Unix seconds — enforce a 5-minute (`300s`) window. Deduplicate by logical event ID (`x-corevelos-delivery` identifies one delivery attempt, not the logical event).
   - **Fast ACK:** Return `2xx` promptly and enqueue heavier downstream work asynchronously.
4. **Create the schedule (`create_schedule` / `Schedules.create`):** Pass `cron`, `sandbox`, optional `job: { command, timeoutMs }`, `name`, and `enabled` (default `true`).
   - `cron` is **exactly 5 numeric UTC fields** (`minute hour day-of-month month day-of-week`) — no seconds, named months/days, `@macros`, or local timezones. Convert user timezones to UTC explicitly.
   - Keep `enabled: false` for setup-only requests or when recurrence is unclear; never invent an aggressive cadence just to force a fast test fire.

## 2. Supported Webhook Event Types
`sandbox.created`, `sandbox.paused`, `sandbox.resumed`, `sandbox.killed`, `sandbox.timed_out`, `snapshot.created`, `schedule.fired`, `schedule.failed`, `database.created`, `database.paused`, `database.resumed`, `database.archived`, `database.branched`, `database.backup_completed`, `database.deleted`.

Registration never retroactively delivers past events.

## 3. Observation, Replay, Rotation & Safe Teardown

- **Inspect & update schedules:** `list_schedules` / `get_schedule(scheduleId)` show `enabled`, stored spec (env values redacted), optional `job`, `nextRunAt`, last run, and failure state. `update_schedule(scheduleId, changes)` updates `name`/`cron`/`enabled`/`sandbox`/`job` (`changes.sandbox` replaces the entire spec; `job: null` returns to webhook-driven allocation). Re-enabling starts from now without backfill.
- **Bounded test fire:** Poll near `nextRunAt` and set `enabled: false` immediately once the intended fire is observed. Disabling cannot cancel an already-admitted fire — reconcile spawned VMs afterward using unique `metadata`.
- **Webhook inspection & replay:** Use `list_webhooks`, `get_webhook`, and `list_webhook_deliveries(webhookId, limit?, cursor?, status?)`. `redeliver_webhook(webhookId, deliveryId)` queues a **new** delivery attempt (not exactly-once) — fix the receiver defect first.
- **Secret rotation:** `rotate_webhook_secret(webhookId, secretSandboxId)` (or `Webhooks.rotate`) immediately replaces the signing secret; reload the receiver promptly (rotation signs only future attempts).
- **Safe teardown order:** Disable or `delete_schedule` **before** `delete_webhook`. Neither deletes previously spawned sandboxes — reclaim disposable VMs explicitly.

Report **configured**, **fired**, **delivered**, and **processed** as four separate verified stages.
