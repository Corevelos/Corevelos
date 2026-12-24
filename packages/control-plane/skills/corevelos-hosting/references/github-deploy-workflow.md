# Deploy from GitHub — End-to-End Runbook

This runbook covers the exact Corevelos workflow across **CLI (`corevelos hosting`)**, **MCP (`hosting` group)**, and **TypeScript/Python SDKs (`Hosting`)** for deploying persistent applications (`https`, `private`, `tcp`, `worker`) from public or private GitHub repositories.

## 1. Public vs Private Repositories & Auth Requirements

| Step | Public repo | Private repo / auto-deploy / PR previews | Auth accepted |
| --- | --- | --- | --- |
| Inspect repo metadata | `hosting github-public-repo` / `inspect_public_github_repo` | `hosting github-installations` → `github-repos` → `github-branches` | API key or session |
| Connect GitHub App | Not required | `hosting github-connect` / `start_github_connect` (prints URL for **human** browser approval) | **Interactive workspace owner/admin session only** (`403` on API keys) |
| Disconnect GitHub App | Not applicable | `hosting github-disconnect` / `disconnect_github_installation` | **Interactive workspace owner/admin session only** (`403` on API keys) |
| Pre-build port & stack detection | `hosting github-port-suggestion --repo owner/repo` | Add `--installation-id <n>` | API key or session |
| Initial deploy & source link | `hosting deploy <svc> --github owner/repo` | Add `--installation-id <n> [--auto-deploy true] [--pr-previews true]` | API key or session |
| Edit/clear linked source config | Not linked (redeploy rebuilds branch head) | `hosting source`, `hosting source-set`, `hosting source-delete` | API key or session |
| Stage `.env` secrets/vars | `hosting env-set` / `env-unset` / `env-import` | Same | **Interactive project admin/owner session only** (`403` on API keys; OSS `/mcp` is bearer-only) |

> **Important:** Saving a `sourceConfig` (push auto-deploy and PR previews) requires an `installationId` and a **branch** ref (not a pinned 40-char commit SHA). Passing `--installation-id` on `hosting deploy --github` with a branch ref links `sourceConfig` automatically.

## 2. Inspect Before Deploying (Port, Framework, Monorepo & Env Keys)

Always inspect the repository before creating or deploying a service so you pick the right port, builder, monorepo directory, and required environment variable names:

```bash
# Public repo metadata (normalizes owner/name and returns defaultBranch)
corevelos hosting github-public-repo owner/repo --project <projectId>

# Private repos: discover installation, repos, and branches
corevelos hosting github-installations
corevelos hosting github-repos <installationId> --query api
corevelos hosting github-branches <installationId> owner/repo

# Pre-build port + stack inspection (returns port suggestion AND detection)
corevelos hosting github-port-suggestion \
  --project <projectId> \
  --repo owner/repo \
  --ref main \
  --directory apps/api \
  [--installation-id <installationId>] \
  [--builder auto|dockerfile|railpack] \
  [--dockerfile apps/api/Dockerfile] \
  [--command '["node","dist/server.js"]']
```

`detection` (when present) reports real evidence read directly from repository files:
- `builder`: `'dockerfile'` or `'railpack'` (what `auto` selects)
- `railpackConfig`: whether `railpack.json` exists in the build directory
- `language`, `framework` (`{ id, name }`), `packageManager`
- `buildCommand`, `startCommand`
- `envFile`, `envKeys` (declared variable **names** only — never values)
- `workspaces`: candidate app directories in a monorepo

MCP equivalent: `suggest_github_port` with `{ projectId, source: { kind: 'github', repository, ref, directory?, builder?, dockerfile?, installationId? }, command? }`.

## 3. Deploy, Stream Logs, and Watch Builds

### CLI (streams phases + build logs + endpoint)
```bash
# Create service (or reuse an existing one)
corevelos hosting create my-api --project <projectId> --mode https --port 8080

# Deploy from a private repo, link source, enable push auto-deploy & PR previews, and wait
corevelos hosting deploy <serviceId> \
  --github owner/repo \
  --installation-id <installationId> \
  --ref main \
  --directory apps/api \
  --builder auto \
  --health-path /health \
  --target-port auto \
  --readiness-timeout-seconds 90 \
  --auto-deploy true \
  --pr-previews true \
  [--wait-for-ci true] [--cancel-in-progress true] \
  [--build-path 'apps/api/**']... [--ignore-path 'docs/**']... \
  --wait

# Attach to an already-running push/PR/CI release (omit <releaseId> for latestDeployment)
corevelos hosting watch <serviceId> [<releaseId>] [--wait-timeout-seconds 600] [--quiet]
```

What `--wait` / `hosting watch` prints on `stderr` (keeping `stdout` pure release JSON):
- Release status transitions (`queued` → `deploying` → `active` / `failed` / `cancelled` / `retired`)
- Build phase transitions (`checkout` → `build` → `publish` → `complete` / `failed`)
- Detected Railpack providers and pinned package versions once resolved
- Incremental build log output (omit with `--quiet`)
- On `active`: the live service `endpoint` URL
- On `failed`: bounded tail of build logs (if build failed) or runtime logs (if `builtImage` exists) plus the exact recovery command (`retry-runtime`, `build-logs`, or `rollback`)

`--wait`, `--wait-timeout-seconds`, and `--quiet` also work on `hosting redeploy`, `hosting rollback`, and `hosting retry-runtime`.

### MCP (async queue + bounded poll — never long-blocking)
1. Call `deploy_hosted_service` with a typed `spec` (`{ source: { kind: 'github', installationId?, repository, ref, directory?, builder, dockerfile? }, targetPort?, readinessPath?, readinessTimeoutSeconds?, cpu?, memory?, rootfsSize?, command? }`) plus optional `autoDeploy`, `prPreviews`, `waitForCi`, `cancelInProgress`, `buildPaths`, `ignoredPaths`.
2. Poll `get_hosted_release` until terminal state (`active`, `failed`, `cancelled`, `retired`).
3. On failure, call `get_hosted_build_logs` (when `buildPhase === 'failed'` or no `builtImage`) or `get_hosted_release_logs` (when `builtImage` exists).
4. If `builtImage` is already published and only runtime config/port failed, call `retry_hosted_runtime` instead of rebuilding from source.

## 4. Manage Linked Source & PR Preview Environments

```bash
# View linked GitHub source configuration (or null)
corevelos hosting source <serviceId>

# Update source config or clear nullable fields back to defaults
corevelos hosting source-set <serviceId> \
  --installation-id <installationId> \
  --repo owner/repo \
  --branch main \
  --auto-deploy true \
  --pr-previews true \
  [--wait-for-ci true] [--cancel-in-progress true] \
  [--build-path 'apps/api/**']... [--ignore-path 'docs/**']... \
  [--clear-build-paths] [--clear-ignore-paths] \
  [--clear-directory] [--clear-dockerfile] [--clear-command] \
  [--clear-target-port] [--clear-compute] [--clear-rootfs-size]

# Unlink source (keeps service running)
corevelos hosting source-delete <serviceId>

# List active PR preview services created for this parent service
corevelos hosting previews <serviceId>
```

MCP equivalents: `set_hosted_service_source` (same automation/filter fields; omit to preserve), `delete_hosted_service_source`, `list_hosted_previews`.

### CI/CD hooks, wait-for-CI, filters and cancel-in-progress

- **`[skip corevelos]`** in the pushed head commit subject or PR title skips the push deploy / preview.
- **`waitForCi`** holds push and PR preview releases in `queued` until GitHub check runs and statuses on the head SHA pass (own `corevelos / ` statuses ignored). Checks that fail fail the release with the check names; no checks pass after a grace period; the default deadline is 2 hours (`HOSTING_CI_WAIT_TIMEOUT_SECONDS`, grace `HOSTING_CI_WAIT_GRACE_SECONDS`). Manual deploy/redeploy/rollback/retry/resize and deploy hooks bypass the gate.
- **`cancelInProgress`** lets a newer push cancel both queued and deploying releases (deploy hooks and PR synchronize respect it too); pushes always supersede queued releases.
- **`buildPaths` / `ignoredPaths`** are repository-relative globs for push and PR previews; ignored paths win; unknown/truncated changed-file lists fail open.
- **Deploy hooks:** `hosting deploy-hook <id>`, `hosting deploy-hook-rotate <id>` (session login; prints the URL once; invalidates the old URL), `hosting deploy-hook-delete <id>`, and `hosting deploy-hook-trigger <url-or-token> [--ref ...] [--image ...] [--request-id ...]`. SDKs: `deployHook`, `rotateDeployHook`, `deleteDeployHook`, `triggerDeployHook` (TypeScript) and `deploy_hook`, `rotate_deploy_hook`, `delete_deploy_hook`, `trigger_deploy_hook` (Python). MCP: `get_hosted_deploy_hook`, `rotate_hosted_deploy_hook`, `delete_hosted_deploy_hook`, `trigger_hosted_deploy_hook`.
- Deploy-hook triggers queue releases with `trigger: deploy_hook`, honor the source's `cancelInProgress`, and use the hook creator as actor. Rotation/revocation requires an interactive project manager (API keys get `403`); trigger helpers extract only the token from a full URL and send it to the configured API endpoint.

Automatic GitHub App webhook behavior (server-side, HMAC-verified):
- **Push to linked branch** (`autoDeploy: true`): queues a build pinned to the exact commit SHA, supersedes stale queued commits, posts GitHub Commit Status + GitHub Deployment status.
- **Pull request opened / synchronized / reopened** (`prPreviews: true`): creates/reuses an isolated preview service (`previewOfServiceId`, `pullRequestNumber`) on the smallest baseline VM size, upserts a PR comment with the live preview URL and commit SHA.
- **Pull request closed**: deactivates GitHub deployments, deletes the preview service & DNS record, and updates the PR comment.
- **Fork pull requests are never built** (security boundary).

## 5. What Is Intentionally NOT in CLI / MCP

| Capability | Where it lives | Why |
| --- | --- | --- |
| GitHub OAuth callback code exchange (`POST /hosting/github/callback`) | Web Console redirect | Keeps user OAuth `code` and `state` out of shell history and LLM context |
| Inbound GitHub webhook receiver & HMAC secret | Control-plane server | Platform-managed infrastructure (`/api/v1/integrations/github/webhook`) |
| GitHub App private key / installation tokens | Control-plane server | Scoped ephemeral `contents: read` tokens never leave the server |
| Long-blocking 10-minute MCP `wait_for_release` tool | CLI (`--wait` / `watch`) only | Protects MCP request deadlines and concurrency lanes |
| Building fork PRs | Disabled | Prevents untrusted code from accessing project build/runtime resources |
| Managing GitHub installations or `.env` values with API keys | Interactive admin session | Server rejects `viaApiKey` with `403 forbidden` |
