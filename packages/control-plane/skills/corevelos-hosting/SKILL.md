---
name: corevelos-hosting
description: Deploy and operate durable Corevelos App Hosting services (`https`, `private`, `tcp`, `worker`) from GitHub repositories (BuildKit + Railpack/Dockerfile), pinned OCI image digests, or templates using `corevelos hosting`, the TypeScript `Hosting` SDK, or the Hosting REST API. Covers releases, build/runtime logs, encrypted `.env` revisions, zero-downtime rollbacks, retry-runtime, custom domains, and wildcard DNS. Use for deploying or debugging persistent apps/workers. Do not use for disposable sandbox preview URLs (`corevelos-networking`) or building VM base templates (`corevelos-templates`).
license: Apache-2.0
metadata:
  author: corevelos
  version: "1.0.0"
---

# App Hosting, Source Builds, Encrypted Env & Rollbacks

Use `corevelos` for auth checks and idempotency discipline. Distinguish **App Hosting** (durable services with release history, encrypted environment revisions, wildcard/custom domains, and zero-downtime cutovers) from temporary **sandbox previews** (`corevelos-networking`). Read [references/hosting-cli-and-api.md](references/hosting-cli-and-api.md) for the full CLI flag reference, release states, and REST endpoints, and [references/github-deploy-workflow.md](references/github-deploy-workflow.md) for the complete Deploy from GitHub runbook (public vs private repos, pre-build stack/monorepo detection, push auto-deploy, PR previews, and what stays out of CLI/MCP).

## 1. Choose Surface & Inspect First

- **CLI (`corevelos hosting ...`):** Full lifecycle for services (`create`/`get`/`list`/`delete`/`stop`/`resize`), VM binding & private clients (`bind`/`client-create`/`client-revoke`), custom domains (`domains`/`domain-add`/`domain-check`/`domain-dns-connect`/`domain-delete`), deploys (`deploy`/`redeploy`/`watch`/`retry-runtime`/`rollback`/`cancel`), PR previews (`previews`), GitHub sources & discovery (`source`/`source-set`/`source-delete`/`github-*`), private registries (`registries`/`registry-set`/`registry-delete`), OCI digest resolution (`image-resolve`), 1-click catalog (`catalog`/`deploy-catalog`), logs, build logs (`--raw`), and encrypted `.env` revision management (`env`/`env-set`/`env-unset`/`env-import`/`env-revisions`/`env-revoke`/`env-revoke-older`). CI/CD automation and secret deploy hooks are first-class too: `source-set`/`deploy` accept `--wait-for-ci`, `--cancel-in-progress`, repeatable `--build-path`/`--ignore-path` and `--clear-build-paths`/`--clear-ignore-paths`; `deploy-hook` reads status, `deploy-hook-rotate` creates/rotates and prints the URL once, `deploy-hook-delete` revokes, and `deploy-hook-trigger <url-or-token>` queues a release (optionally `--ref`, `--image`, `--request-id`).
- **TypeScript & Python SDKs (`new Hosting(client)` / `Hosting(client)`):** Mirror every CLI operation including `previews(...)` and fixed `suggestGitHubPort` / `suggest_github_port`.
- **MCP (`hosting` group):** Both self-hosted OSS `/mcp` and Cloud MCP expose the full `hosting` tool family (`list_hosted_services`, `get_hosted_service`, `create_hosted_service`, `delete_hosted_service`, `stop_hosted_service`, `resize_hosted_service`, `deploy_hosted_service`, `redeploy_hosted_service`, `list_hosted_previews`, `bind_hosted_service`, `unbind_hosted_service`, `rotate_hosted_client_config`, `revoke_hosted_client_config`, `list_hosted_domains`, `add_hosted_domain`, `check_hosted_domain`, `dns_connect_hosted_domain`, `delete_hosted_domain`, `get_hosted_environment`, `patch_hosted_environment`, `import_hosted_environment`, `list_hosted_registries`, `put_hosted_registry`, `delete_hosted_registry`, `set_hosted_service_source`, `delete_hosted_service_source`, `get_hosted_deploy_hook`, `rotate_hosted_deploy_hook`, `delete_hosted_deploy_hook`, `trigger_hosted_deploy_hook`, `list_github_*`, `suggest_github_port`, `resolve_hosted_image`, `list_hosted_catalog`, `deploy_hosted_catalog_app`). `set_hosted_service_source` and `deploy_hosted_service` also accept `waitForCi`, `cancelInProgress`, `buildPaths` and `ignoredPaths`. MCP keeps deploys async (queue + poll, never long-blocking) and never returns private client/manual connector tokens (pass `secretSandboxId` to write a `0600` file directly into an authorized VM). Deploy-hook rotation/revocation requires an interactive project manager; API-key MCP sessions receive `403` (OSS `/mcp` is bearer-only, so use REST/Console with a session there; Cloud MCP sessions authenticated as an interactive user can rotate/revoke).

Always inspect existing services first:
```bash
corevelos hosting list --project <projectId>
```

## 2. Create a Service & Stage Encrypted Environment Variables

1. **Create the service:**
   ```bash
   corevelos hosting create my-api --project <projectId> --mode https --port 8080 [--cpu 2000 --memory 4096 --rootfs-size 20Gi]
   ```
   Supported modes: `https` (HTTP/S public ingress), `private` (internal-only), `tcp` (raw TCP), `worker` (background process without ingress). Optional `--cpu` (millicores), `--memory` (MiB), and `--rootfs-size` (scale-up-only `512Mi` multiple such as `"10Gi"` or `"20Gi"`) can be set on create, per release (`hosting deploy`), or adjusted later via `corevelos hosting resize <serviceId>`.
2. **Inspect & stage environment revisions (secrets stay encrypted at rest):**
   - `corevelos hosting env <serviceId>` reads the current draft with `secret` values withheld.
   - `corevelos hosting env-set <serviceId> <name> [<value> | --stdin] [--visible]` and `corevelos hosting env-unset <serviceId> <name>` edit or remove single keys cleanly using optimistic concurrency (requires an interactive project admin/owner session; API keys receive `403 forbidden`).
   - `corevelos hosting env-import <serviceId> ./.env` stages keys as encrypted **`secret`** entries by default (pass `--visible` only for non-secret `variable` entries). Input file limit: 64 KiB UTF-8.
   - BuildKit passes staged variables as BuildKit secrets during source builds (never baked into image layers or history; `secret` values are redacted from build logs, including base64 form). Note: client-side framework variables (`NEXT_PUBLIC_*`, `VITE_*`) are inlined into bundles by those frameworks by design.

## 3. Deploy a Release (GitHub, Pinned OCI Digest, or Template)

Pass a unique `--request-id <uuid>` (auto-generated by CLI if omitted; save and reuse **only** on exact retries) and pick **exactly one** source:

```bash
# 1. GitHub repository (public or private with --installation-id; Railpack auto-detect or Dockerfile)
#    Inspect first: corevelos hosting github-port-suggestion --repo owner/repo --ref main [--installation-id <n>]
corevelos hosting deploy <serviceId> \
  --github owner/repo [--installation-id <n>] --ref main --builder auto \
  --health-path /health --target-port auto --readiness-timeout-seconds 90 \
  [--auto-deploy true] [--pr-previews true] [--wait]

# 2. Pinned OCI image digest (resolve a tag to digest first with `hosting image-resolve` if needed)
corevelos hosting image-resolve ghcr.io/org/app:latest --project <projectId>
corevelos hosting deploy <serviceId> \
  --image ghcr.io/org/app@sha256:... --health-path /health --target-port 8080 [--rootfs-size 20Gi] [--wait]

# 3. Existing Corevelos template
corevelos hosting deploy <serviceId> --template <templateId> --command '["node","server.js"]' [--wait]
```

## 4. Monitor, Debug, Retry & Roll Back

1. **Watch or poll release state:** Use `corevelos hosting watch <serviceId> [<releaseId>] [--wait-timeout-seconds <n>] [--quiet]` (or `--wait` on `deploy`/`redeploy`/`rollback`/`retry-runtime`) to stream build phases, Railpack packages, incremental build logs, live endpoint URL, and failure tails on `stderr` while keeping `stdout` pure JSON. For discrete polling, use `corevelos hosting status <serviceId> <releaseId>`, `corevelos hosting releases <serviceId> [--before <releaseId>]`, and `corevelos hosting previews <serviceId>`.
2. **Diagnose failures cleanly by phase:**
   - **Source build failure:** Read `corevelos hosting build-logs <serviceId> <releaseId> [--raw]` (bounded last 64 KiB tail + build phase). Common causes: missing lockfile/Dockerfile, symlink escaping checkout, or build-time env missing.
   - **Runtime / readiness failure:** Read `corevelos hosting logs <serviceId> <releaseId>` (bounded runtime log tail). If the image built and published cleanly and only runtime config/port failed, relaunch without rebuilding via:
     ```bash
     corevelos hosting retry-runtime <serviceId> <releaseId> --target-port 8080 [--wait]
     ```
   - **Cancel a stuck pending release:** `corevelos hosting cancel <serviceId> <releaseId>`.
3. **Zero-downtime rollback:** Queue a new release pointing to a previously active release ID:
   ```bash
   corevelos hosting rollback <serviceId> <previousReleaseId> [--use-current-environment] [--wait]
   ```
   By default rollback restores the target release's environment revision; pass `--use-current-environment` only when intentionally keeping rotated secrets.
4. **Revoke compromised/obsolete env revisions:**
   - Inspect revisions with `corevelos hosting env-revisions <serviceId>`.
   - Revoke one revision (and cancel pending deploys referencing it): `corevelos hosting env-revoke <serviceId> <revisionId>`.
   - After rotating secrets and verifying a new live release, revoke superseded revisions: `corevelos hosting env-revoke-older <serviceId> <keepRevision>`.

## 5. Custom Domains, Existing VM Binding & Registries

- **Custom domains (`https` services):**
  ```bash
  corevelos hosting domain-add <serviceId> api.example.com
  corevelos hosting domains <serviceId>
  corevelos hosting domain-check <serviceId> api.example.com
  corevelos hosting domain-dns-connect <serviceId> api.example.com
  corevelos hosting domain-delete <serviceId> api.example.com
  ```
  MCP equivalents: `add_hosted_domain`, `list_hosted_domains`, `check_hosted_domain`, `dns_connect_hosted_domain`, `delete_hosted_domain`. Remove custom domains before deleting a service.
- **Bind an existing running VM directly to a service URL:**
  ```bash
  corevelos hosting bind <serviceId> <sandboxId> [--manual] [--initial] [--show-token]
  ```
  Automatic setup installs the connector inside the VM (Python 3.11+ required) with no token printed. Pass `--show-token` only when explicitly configuring a manual connector. Use `corevelos hosting client-create <serviceId> [--show-token]` / `client-revoke <serviceId>` for private-mode client keys.
- **Private registries:** `corevelos hosting registries <serviceId>`, `corevelos hosting registry-set <serviceId> ghcr.io --username <user> --password-stdin`, `corevelos hosting registry-delete <serviceId> ghcr.io`.

## 6. Verification Before Reporting Done

- Confirm release state is live/active via `corevelos hosting status`, verify bounded runtime logs show clean startup without crash loops, and run a real HTTP health/API request against the service URL (never perform browser testing; never expose secrets in logs or replies).
