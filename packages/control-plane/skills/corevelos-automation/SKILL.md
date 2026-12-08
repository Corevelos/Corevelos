---
name: corevelos-automation
description: Automate Corevelos sandbox allocation with UTC cron schedules and signed event webhooks. Use for recurring sandboxes, event notifications, receivers or delivery failures; a single background command uses corevelos-runtime.
---

# Schedules and signed webhooks

Use `corevelos` for shared contracts. Tool names below have the `corevelos_` prefix. These are standing, billable/external effects: use an intended receiver and the user's requested recurrence, not an arbitrary destination.

## What scheduling actually does

A schedule stores a sandbox create specification. Each fire allocates a VM and emits `schedule.fired` (or `schedule.failed`); it does **not** execute a shell command inside it. An authorized receiver/worker must do downstream work. Creating a schedule alone cannot prove a recurring application job works.

`list_schedules` / `get_schedule(scheduleId)` show enabled state, stored sandbox specification (env values redacted), next/last run and failure state. `create_schedule` requires `cron`, `sandbox`, optional `name`, `enabled` (default true). Cron is exactly five numeric UTC fields: minute, hour, day-of-month, month, day-of-week; no seconds, named months/days, macros or local timezone. Convert the user's intended timezone deliberately.

`update_schedule(scheduleId, changes)` updates name/cron/enabled/sandbox; `changes.sandbox` replaces the whole specification. `enabled:false` stops future fires; re-enabling starts from now, without backfill. `delete_schedule` does not kill already-created VMs. For setup-only requests keep disabled unless activation is requested. Resolve an unclear recurrence before activation; do not invent an aggressive cadence to get a quick result.

For a requested bounded run, observe near `nextRunAt` with short polls and disable as soon as the intended fire is observed, before validating its VM or inspecting deliveries. Account for tool/model latency before the next boundary; avoid long blind sleeps while recurrence remains enabled. Recurring allocation is not a one-shot job. Dispatch can lag cron time, and disabling cannot recall an admitted fire; reconcile VMs by unique metadata afterward. Leave ongoing recurrence active only when it is part of the requested outcome.

Schedules require a webhook subscribed to both `schedule.fired` and `schedule.failed` for the relevant project. Resource creation uses the bound project; don't use workspace-wide discovery as a prerequisite.

## Receiver setup and evidence

`list_webhooks` / `get_webhook(webhookId)` inspect endpoint configuration. `create_webhook` takes `url`, `events`, optional `description`/`projectId`, plus required `secretSandboxId`. It returns endpoint metadata and a private guest `secretPath`, never the signing secret. An existing authorized VM is a valid destination; establish identity by resource ID/provenance, not hostname alone. Choose the credential destination before activating automation: it must survive producer/receiver replacement and the intended automation lifetime. Do not delete its only secret copy while retaining active automation. Rotation enables future attempts; it does not verify an earlier payload signed with the previous secret. Workload credentials constrain project scope even when `projectId` is omitted.

Event names: `sandbox.created`, `sandbox.paused`, `sandbox.resumed`, `sandbox.killed`, `sandbox.timed_out`, `snapshot.created`, `schedule.fired`, `schedule.failed`. Registration does not retroactively deliver old events. Production receiver URLs are HTTPS; HTTP is for local testing.

Verify before trusting payloads: `x-corevelos-signature` is `sha256=<hex>` HMAC-SHA256 using the secret over `<x-corevelos-timestamp>.<rawBody>`. Timestamp is whole Unix seconds; enforce a five-minute freshness window and constant-time comparison, preserve exact request bytes. Track event identity for idempotent processing; `x-corevelos-delivery` identifies a delivery attempt record. Never print the secret file. Use the SDK verifier if available.

Receivers must acknowledge with a prompt 2xx within the sender’s attempt deadline; enqueue longer processing instead of delaying the response. Arrival alone does not prove acknowledgement.

`list_webhook_deliveries(webhookId, limit?, cursor?, status?)` reports queued/delivered/failed outcomes; inspect attempts, response status/error and actual receiver evidence. `redeliver_webhook(webhookId, deliveryId)` queues a **new** delivery, not an exactly-once replay. Repair the cause before redelivery.

`update_webhook(webhookId, changes)` changes URL/events/description; pending deliveries and retries use the endpoint URL and signing secret current at attempt time. `rotate_webhook_secret(webhookId, secretSandboxId)` immediately replaces the signing secret and returns a new private path; coordinate receiver reload. `delete_webhook` removes endpoint/history, not dependent schedules or VMs: disable/delete schedules first. Report configured, fired, delivered and processed as separate verified stages.
