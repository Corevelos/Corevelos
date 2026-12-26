# App Hosting & Wildcard DNS

Corevelos includes built-in application hosting for web services, TCP services, private internal services, and background workers — with zero cloud DNS provider lock-in.

## Wildcard DNS Setup (Default)

Self-hosted deployments default to `HOSTING_DNS_MODE=wildcard`:

```env
HOSTING_ENABLED=true
HOSTING_DNS_MODE=wildcard
HOSTING_DOMAIN=apps.yourdomain.com
HOSTING_CONNECT_HOST=connect.apps.yourdomain.com
HOSTING_CONNECT_PORT=8787
HOSTING_EDGE_TOKEN=<43+ character base64url secret>
HOSTING_CUSTOM_DOMAINS=true
```

Point a wildcard DNS `A` / `AAAA` record (`*.apps.yourdomain.com`) to your reverse proxy (for local testing, `127.0.0.1.nip.io` works without DNS edits).

## Features

- **Managed Releases & Rollbacks:** Deploy OCI images, Dockerfiles, or Railpack-detected source repositories with zero-downtime release cutovers and one-click rollbacks.
- **Encrypted Environment Variables:** Versioned draft/published environment revisions encrypted at rest and injected into the guest via the static `hosted-env-exec` launcher.
- **Custom Domains:** Claim custom hostnames per service (`PUT /api/v1/hosting/services/:id/domains/:hostname`) and route them through your own reverse proxy / ACME setup.
- **Optional GitHub App Integration:** Configure `HOSTING_GITHUB_APP_*` environment variables to enable push-to-deploy and automatic pull-request preview environments.
- **CI/CD Workflows:** Secret deploy-hook URLs for any external CI, monorepo build path filters, `[skip corevelos]` markers, wait-for-GitHub-checks gating, cancel-in-progress push deployments, and signed deployment webhook events. See [CI/CD workflows](#cicd-workflows).

## Source Builds (GitHub → Railpack / Dockerfile)

Each GitHub source build runs in its own disposable MicroVM, created from the builder template in
[`hosted-builder.Dockerfile`](../packages/control-plane/deploy/hosted-builder.Dockerfile). That template pins
**BuildKit v0.35.2** and **Railpack v0.46.1** by SHA-256. Pin the matching Railpack BuildKit frontend by its
multi-arch index digest:

```env
HOSTING_BUILD_TEMPLATE=tpl-...
HOSTING_BUILD_REGISTRY_NAMESPACE=us-central1-docker.pkg.dev/<project>/<repository>
HOSTING_BUILD_RAILPACK_FRONTEND=ghcr.io/railwayapp/railpack-frontend@sha256:b496b103f716c43992c61bb525411f505942136811c336b30329421a038a59ef
```

> When you bump the Railpack CLI, rebuild the builder template and update `HOSTING_BUILD_RAILPACK_FRONTEND` together. The frontend should match the CLI version that wrote the build plan.

- **Build-time environment:** The release's environment revision is passed to the build as BuildKit secrets.
  Railpack receives the variable names through `railpack prepare --env` and exposes them to build steps, and
  `RAILPACK_*` variables configure Railpack itself. Dockerfile builds can read them with
  `RUN --mount=type=secret,id=NAME` (or `,env=NAME`). Values are never written to image layers, image history,
  or the build plan. Values of `secret`-kind variables are also redacted from build logs, including their
  base64 form; plain `variable` values stay readable. Names that would
  override the builder toolchain (`PATH`, `HOME`, `GIT_*`, `LD_*`, `BUILDKIT_*`, `DOCKER_*` and similar) are
  skipped. Pull requests from forks never build. Variables that your framework inlines into client bundles,
  such as `NEXT_PUBLIC_*` or `VITE_*`, still end up in the bundle by design.
- **Stable runtimes:** Rebuilds pass `--previous name@version` for the packages that Railpack resolved in the
  service's last live release. This keeps Railpack default bumps from silently upgrading Node, Python or Go.
- **Process isolation before publish:** The build worker is a child subreaper. Before the image is published,
  a quiesce phase kills every process spawned during the build outside the worker's tree, and the existing
  descendant tree is killed first. Registry credentials are uploaded only after that.
- **Short-lived registry credentials:** If the platform registry credentials are a Google service-account key
  (`HOSTING_BUILD_REGISTRY_USERNAME=_json_key` or `_json_key_base64`) and the registry is Artifact Registry
  (`*-docker.pkg.dev`) or `gcr.io`, the control plane exchanges the key for an OAuth2 access token that lasts
  at most one hour. Builders and runners receive only that token, as `oauth2accesstoken`.
- **Logs and checkout hardening:** The last 64 KiB of each build log is kept (256 KiB in the builder).
  Clones are shallow, never run hooks, refuse `file://` transports and LFS smudge, and skip submodules.
  A build fails if the repository contains a symlink that resolves outside the checkout.

Run `scripts/test-hosted-build-local.sh` to check the pipeline end to end on a workstation with Docker. It
builds sample Node, Vite, FastAPI and Dockerfile apps and verifies that build secrets are available during the
build but missing from the exported images.

## CI/CD workflows

### Optional source automation settings

GitHub-backed sources (`PUT /api/v1/hosting/services/:id/source`, and an initial `POST .../releases`) accept
these optional automation settings. Omitting a setting on a later update preserves its stored value.

| Field | Default | Effect |
| --- | --- | --- |
| `autoDeploy` | `true` | Push to the tracked branch deploys the pushed commit. |
| `prPreviews` | `false` | Pull requests targeting the tracked branch get a preview deployment. |
| `waitForCi` | `false` | Hold push and pull-request deployments until GitHub checks on the head commit complete (see [Wait for GitHub checks](#wait-for-github-checks-waitforci)). |
| `cancelInProgress` | `false` | A newer push/pull-request commit also cancels an in-flight deployment (see [Overlapping deployments](#overlapping-deployments-cancelinprogress)). |
| `buildPaths` | `[]` | Repository-relative globs: when non-empty, a changed file must match one to deploy. Up to 50 patterns. |
| `ignoredPaths` | `[]` | Repository-relative globs: a changed file matching one never triggers a deployment. Up to 50 patterns. |

The Console exposes `autoDeploy`, `prPreviews`, `waitForCi`, `cancelInProgress` and both path filter lists in
**Machines → application → Deployments** and, for GitHub sources, in the initial **Deploy application** dialog
under **Advanced → Git automation**. Path patterns are comma-separated in the Console and validated
server-side: forward slashes only, relative to the repository root, non-empty segments, no `.` or `..`
segments, and no leading `/`. Supported glob syntax:

- `?` — one character within a path segment.
- `*` — zero or more characters within a single path segment (never `/`).
- `**` — a complete path segment that matches zero or more path segments. `apps/**` matches every file
  under `apps/`, and `**/*.md` matches `README.md` at the root as well as nested markdown files.
- `[abc]`, `[!abc]`, `[^abc]`, `[a-z]` — one character from a class (optionally negated).
- Matching is case-sensitive, with paths and patterns using `/`. Writing `**` inside a larger segment
  (such as `a**b`) is rejected; use `a*b` for single-segment wildcards.

**Filter semantics:** when both lists are empty every push deploys. When any filter is configured, a push or
pull request deploys only if at least one changed file matches an included pattern (if any are given) and no
ignored pattern; ignored paths always win. A push with no file changes does not deploy while filters are
active.

**Unknown file lists fail open.** Push file changes come from the webhook's `commits[].added/modified/removed`
arrays; if the payload omits them or GitHub truncated the commit list (`size` exceeds `commits.length`) the
filters are skipped and the push deploys. Pull-request previews list files through GitHub's pull-request files
API; both sides of a rename count, and a failed listing (or more than 3,000 files) also fails open. When a
filtered push or PR commit is skipped, no release is queued and any existing preview deployment keeps serving
its previous commit.

**Skip markers:** a push whose head-commit first-line message contains `[skip corevelos]`
(case-insensitive) skips deployment for that event. A pull request whose title contains `[skip corevelos]`
skips preview creation/update for that event. Skipped events record no release, leave existing previews
untouched, and do not cancel or supersede any pending deployment. To deploy a skipped change deliberately use
a new push, a manual **Redeploy**, or a deploy hook.

### Deploy hooks (secret URLs for any CI)

Every hosted service can hold one secret deploy-hook URL so GitHub Actions, GitLab CI, Jenkins, a headless CMS
or a cron job can trigger a deployment without a Corevelos API key. Only the SHA-256 digest of the 32-byte
token is stored; the URL is returned exactly once and is never readable again.

| Operation | Endpoint | Notes |
| --- | --- | --- |
| Inspect | `GET /api/v1/hosting/services/:id/deploy-hook` | Returns `{ hook: { serviceId, createdAt, rotatedAt, lastUsedAt } \| null }` — never the URL or token. |
| Create / rotate | `PUT /api/v1/hosting/services/:id/deploy-hook` | Interactive project owner/admin only (API keys are rejected). Returns `{ serviceId, createdAt, rotatedAt, lastUsedAt, url }`. Replaces the previous token immediately. |
| Revoke | `DELETE /api/v1/hosting/services/:id/deploy-hook` | 204; the old URL stops working immediately. |
| Trigger | `POST` or `GET /api/v1/hosting/deploy-hooks/:token` | Unauthenticated by design — the token is the credential. Rate limited to 60 requests per minute per client. |

The returned URL uses `PUBLIC_API_URL` when configured, otherwise the request origin. Trigger parameters
(`ref`, `image`, `requestId`) can be sent in a JSON body or query string; `POST ?ref=<branch-or-sha>` works
too. A successful trigger answers `202 { serviceId, releaseId, status }`. Unknown, revoked and
deleted-service tokens all answer the same `404`.

```sh
# Deploy the tracked branch head (GitHub-backed) or redeploy the latest release (image-backed)
curl -fsS -X POST "https://api.example.com/api/v1/hosting/deploy-hooks/<token>"

# Deploy a Git branch or full commit SHA (GitHub-backed services)
curl -fsS -X POST "https://api.example.com/api/v1/hosting/deploy-hooks/<token>" \
  -H 'content-type: application/json' -d '{"ref":"main"}'

# Deploy a new digest-pinned image (image-backed services)
curl -fsS -X POST "https://api.example.com/api/v1/hosting/deploy-hooks/<token>" \
  -H 'content-type: application/json' \
  -d '{"image":"registry.example.com/apps/app@sha256:0000000000000000000000000000000000000000000000000000000000000000"}'

# Idempotent retry: reuse requestId and the same request returns the same release
curl -fsS -X POST "https://api.example.com/api/v1/hosting/deploy-hooks/<token>" \
  -H 'content-type: application/json' -d '{"requestId":"e7f77428-902e-4078-b786-26f1315c63a6"}'
```

Semantics:

- The trigger runs under the identity of the owner/admin who last rotated the hook, so project access, build
  quotas, billing and audit policies still apply. Releases record `trigger: "deploy_hook"`.
- A Git branch name is resolved through the GitHub API to its current head commit (recording the commit
  message and author); a 40-character SHA is used as-is. `ref` is only accepted on GitHub-backed services.
- `image` must be a digest-pinned OCI reference (`repo@sha256:…`). It is only accepted on image-backed
  services and is rejected on catalog apps, which keep their reviewed image (call the hook without a body to
  redeploy them). Sending both `ref` and `image` is a validation error.
- With no body, a GitHub-backed service deploys its tracked branch head and an image-backed service redeploys
  its latest release.
- If the source has `cancelInProgress` enabled, a trigger cancels queued and in-flight deployments before
  enqueueing its release. Otherwise an already pending deployment answers `409 conflict` — the trigger does
  not silently supersede an in-flight deployment.
- Deploy-hook triggers bypass `waitForCi` (they do not wait for GitHub checks). Push events supersede a
  queued release regardless of settings; a later push with `cancelInProgress` can also cancel an in-flight
  deployment.
- Every rotate, revoke and successful trigger is recorded in the audit log as `hosting.deploy_hook.*` without
  the token or URL.
- Rotating or revoking the hook requires a browser session with project-manager standing. A signed-in
  manager can create, rotate and revoke it from **Deployments → CI/CD deploy hook** (or the initial deploy
  dialog's automation settings), which reveals the URL once with a copy button.

### CLI, SDK and MCP

The same CI/CD controls are available in the shipped clients, all built on the shared contract:

- **CLI** — `corevelos hosting source-set` and `corevelos hosting deploy` (GitHub sources) accept
  `--wait-for-ci true|false`, `--cancel-in-progress true|false`, repeatable `--build-path <glob>` and
  `--ignore-path <glob>`, plus `--clear-build-paths` / `--clear-ignore-paths` on `source-set`. Hook management:
  `hosting deploy-hook <serviceId>`, `hosting deploy-hook-rotate <serviceId>` (session login required; prints
  the URL once), `hosting deploy-hook-delete <serviceId>`, and
  `hosting deploy-hook-trigger <deployHookUrlOrToken> [--ref <branch-or-sha>] [--image <digest>] [--request-id <uuid>]`.
- **TypeScript SDK** — `hosting.setSource` and `hosting.deploy` accept the new source/release fields through
  the contract types; hook lifecycle: `hosting.deployHook(id)`, `hosting.rotateDeployHook(id)`,
  `hosting.deleteDeployHook(id)`, `hosting.triggerDeployHook(urlOrToken, { ref, image, requestId })`. The
  trigger helper parses a URL only for its token and sends that token to the client's configured `apiBaseUrl`,
  never to the URL's host. `Webhooks.create`/`update` accept the four `hosting.release.*` event types.
- **Python SDK** — `deploy(..., wait_for_ci=, cancel_in_progress=, build_paths=, ignored_paths=)`,
  `set_source({...})`, `deploy_hook(id)`, `rotate_deploy_hook(id)`, `delete_deploy_hook(id)`, and
  `trigger_deploy_hook(url_or_token, ref=, image=, request_id=)`; `WEBHOOK_EVENT_TYPES` lists the release
  lifecycle events.
- **MCP** — both the OSS `/mcp` server and Cloud MCP register `get_hosted_deploy_hook`,
  `rotate_hosted_deploy_hook`, `delete_hosted_deploy_hook` and `trigger_hosted_deploy_hook`, and extend
  `set_hosted_service_source` / `deploy_hosted_service` with the same optional fields. The trigger tool accepts
  a full hook URL or token, extracts the token, and calls the configured API endpoint. Hook rotation and
  revocation still require an interactive project manager, so API-key-authenticated MCP sessions receive
  `403`; use the Console, REST API, CLI/SDK session login, or a Cloud MCP session authenticated as an
  interactive user. The OSS `/mcp` endpoint is bearer-only and does not accept browser cookies.

Deploy-hook URL generation uses the configured public API origin when present and falls back to the request
origin, so the printed URL is always absolute even when `PUBLIC_API_URL` is unset.

### Wait for GitHub checks (`waitForCi`)

With `waitForCi: true` on a GitHub source, push- and pull-request-triggered releases are enqueued in `queued`
state behind a durable CI gate. The release is not claimable by the deployment runner until the gate passes.
The GitHub App needs repository permission **Checks: Read-only** (used to read check runs and to make the check
events available) and subscriptions to `check_run`, `check_suite` and `status` webhook events so gates advance as
soon as checks finish; adding that permission requires existing installation owners to approve the updated
permissions. The deployment runner also re-evaluates gates whose last check is more than 10 seconds old as a
fallback for missed webhooks. Without those event subscriptions, gates still resolve through the poller within
roughly 10 seconds of GitHub reporting a result. Without `Checks: Read-only`, the check-runs API call is rejected
and gates remain pending until their deadline.

Verdict rules (evaluated by reading every check run and commit status on the head commit from the GitHub API —
the webhook conclusion itself is not trusted as the complete picture):

- Any completed check run with conclusion `failure`, `timed_out`, `action_required` or `startup_failure`, or
  any failing commit status, fails the gate and fails the release with `GitHub checks failed: <names>.` The
  active deployment, if any, is untouched; roll back or push a fix to restore a healthy release.
- Check runs not yet `completed`, pending commit statuses, incomplete check listings (GitHub returned more
  than the 1,000 rows read), and completed runs with an unrecognised conclusion keep the gate waiting.
- A `cancelled` check fails the gate only when no other check run or commit status on the commit succeeded;
  `success`, `neutral`, `skipped` and `stale` never block.
- The control plane's own commit statuses (contexts starting `corevelos / `) are deployment state, not CI,
  and are ignored.
- If no check runs or commit statuses appear, the gate waits through a grace window (default 60 seconds,
  `HOSTING_CI_WAIT_GRACE_SECONDS`, 0–3600) for CI to start, then passes with "No GitHub checks are configured
  for this commit."
- A gate that is still waiting at its deadline fails the release with `Timed out waiting for GitHub checks to
  complete.` (or `…to start.` when no checks ever appeared). The default deadline is 2 hours
  (`HOSTING_CI_WAIT_TIMEOUT_SECONDS`, 1–86400). If the GitHub API cannot be read the gate keeps waiting until
  this deadline.

A passing gate is deleted and the release becomes claimable on the next runner tick; the queued release then
builds, starts, passes readiness and activates exactly like any other release. Gating applies only to
push/PR-triggered source releases: manual API releases, **Redeploy**, rollbacks, resizes, catalog redeploys
and deploy-hook triggers bypass it. A pull request preview uses the parent source's `waitForCi` setting and
waits on the PR head commit. Gate rows are removed when their release is cancelled, superseded, failed or
retired.

### Overlapping deployments (`cancelInProgress`)

Every push webhook cancels still-queued releases for the same service and enqueues its commit (`Superseded by
a newer commit.`). With `cancelInProgress: true`, the push (and PR `synchronize` for previews, and deploy-hook
triggers) also cancels `deploying` releases of that service before enqueueing the replacement. The in-flight
release's builder sandbox, if any, remains tracked by the existing builder-cleanup reconciliation; its
candidate binding is cleared immediately and its CI gate is removed.

Without `cancelInProgress`, a push arriving while a release is `queued` still supersedes it, but a push
arriving while a release is `deploying` cannot replace it: the webhook answers `triggered: 0` and leaves the
in-flight release alone. A deploy hook in that situation answers `409 conflict`. The API `POST .../releases`
route has always answered `409` when a replacement is already pending.

### Deployment lifecycle webhooks

Customer webhook endpoints can subscribe to four new event types, listed in the Console webhook event picker:

| Event | Emitted when |
| --- | --- |
| `hosting.release.queued` | A release is enqueued (manual, push, pull request, rollback, recovery, resize or deploy hook). |
| `hosting.release.succeeded` | A release became `active` after passing readiness and taking traffic. |
| `hosting.release.failed` | A release failed while building, starting or waiting for CI. |
| `hosting.release.cancelled` | A queued/deploying release was cancelled or superseded before taking traffic. |

`data` carries identifiers only: `serviceId`, `releaseId`, `trigger` (one of `manual`, `push`,
`pull_request`, `rollback`, `recovery`, `resize`, `deploy_hook`), `prNumber` for pull-request previews, and a
bounded `failure` message on failures. No secrets, image references, URLs or environment values are included.
Events follow the normal webhook envelope (`id`, `type`, `createdAt`, `subjectId`, `data`) and the existing
HMAC-SHA256 signing, retry and redelivery semantics. Each observed release status is published once per
release: a dedupe row in `hosting_release_webhook_events` (primary key `release_id, status`) makes repeated transition hooks, duplicate webhook
deliveries and API restarts idempotent. Intermediate `deploying`/`retired` transitions do not emit events.

The event publisher is wired by the OSS API shell (`apps/api/src/app.ts` passes the webhook service into
`HostingService` as `events`). Deployments embedding `HostingService` directly can pass an `events`
implementation; the default is a no-op publisher.

## Competitive baseline and delivery plan

The CI/CD feature set above was chosen by comparing the existing Corevelos source-deploy pipeline (GitHub App
push auto-deploy, PR previews, snapshots and teardown, commit/deployment statuses plus PR comments, build
cache, release history, retry, rollback, cancellation, encrypted environment revisions, custom domains) with
the workflows app-hosting platforms and sandbox providers are most often praised for:

| Reference workflow | How it is usually described | Corevelos status |
| --- | --- | --- |
| Vercel / Render / Netlify **deploy hooks** | A secret URL calls a deployment from any CI or headless CMS; a `ref` pins a commit; hooks can be regenerated. | **Implemented:** per-service hook URL, rotation/revocation, one-time reveal, `ref`/`image`/`requestId`, audit, rate limit. |
| Render / Railway / Vercel **monorepo build filters** | Include/ignore path globs and root directories control which pushes and previews deploy. | **Implemented:** `buildPaths`/`ignoredPaths` globs for push and PR previews, ignore-wins precedence, fail-open on unknown file lists. |
| Render / Vercel **skip markers** | A marker in a commit message or PR title skips a deployment/preview. | **Implemented:** `[skip corevelos]` in the pushed head commit subject or the PR title. |
| Railway **Wait for CI** | A push deployment waits until GitHub checks on the commit succeed; failing checks skip it; a timeout bounds it. | **Implemented:** durable CI gate (`waitForCi`), GitHub checks/statuses evaluation, check webhooks plus a poller, 2-hour default timeout with a start grace window, visible failure message. |
| Railway / Vercel **cancel overlapping deployments** | A newer commit can cancel the previous in-flight deployment instead of queueing behind it. | **Implemented:** `cancelInProgress` cancels queued and deploying releases on push, PR sync and opted-in deploy hooks; queued releases are always superseded by pushes. |
| Render / Railway / Vercel **deployment webhooks** | Signed events for deployment queued / succeeded / failed / cancelled. | **Implemented:** `hosting.release.*` events on the existing signed webhook channel with identifiers-only payloads and per-release dedupe. |
| Fly.io **deploy tokens** / API-driven releases | Prebuilt images and explicit commits can be deployed from CI without a Git push. | **Partially covered:** image releases and hooks with pinned image digests cover image-backed apps; a scoped CI token that can only create releases is not a separate credential type yet. |
| Render / Railway **preview environment policies** | Manual/automatic previews, skip labels, expiry and per-preview compute overrides. | **Partially covered:** automatic PR previews, PR title skip marker and 72-hour stale-preview cleanup exist; configurable expiry, manual-only previews and per-preview compute overrides remain open. |
| Vercel **GitHub Checks API** annotations | Rich check-run output with annotations and inline links. | **Not implemented:** commit statuses, GitHub Deployments and PR comments already report state; richer check runs are a possible follow-up. |
| CLI / SDK / MCP parity for CI/CD controls | Scripted hook rotation, filter editing and status inspection from clients. | **Implemented:** Console (initial deploy dialog + Deployments tab), REST API, CLI (`source-set`, `deploy`, `deploy-hook*`), TypeScript and Python SDKs, and OSS/Cloud MCP tools all expose the new controls; interactive-manager guards apply to hook rotation/revocation on every surface. |

Phased delivery that produced this tree:

1. **Inventory and invariants first.** Read the hosting service, release state machine, GitHub App client,
   webhook publisher/contract, migrations, Console pages, and tests; confirm the existing pipeline already
   covers build cache, rollback, retry, status reporting and preview teardown.
2. **Contract and schema.** Extend the shared Zod contract (source flags and path patterns, deploy-hook
   schemas, `deploy_hook` trigger, `hosting.release.*` webhook event types), and add one
   forward-only migration for the new tables, columns and trigger-kind constraint.
3. **Release gate primitives.** Add the durable CI gate table and polling/claim transitions, the deploy-hook
   credential store (digest only), and the linear-time path-filter matcher; both have pure unit tests before
   any route is wired.
4. **Control-plane integration.** Wire deploy hooks into `HostingService`/routes (permission, audit, rate limit,
   image/GitHub/image-backed trigger semantics), path filters and skip markers into the push/PR webhook
   handlers, supersede-in-progress into enqueue, CI-gate evaluation into check webhooks and the runner poller,
   and lifecycle event publishing into the transition hook with `hosting_release_webhook_events` dedupe.
5. **Console UI.** Add the deploy-hook panel, the source toggles (`waitForCi`, `cancelInProgress`) and the
   build/ignore path filter editor; surface the same automation settings in the initial Deploy application
   dialog and its generated cURL/JSON snippets; add event labels/descriptions and the `Deploy hook trigger` label.
6. **Client parity and verification.** Extend the CLI (`source-set`, `deploy`, `deploy-hook*`), TypeScript and
   Python SDKs, and both OSS and Cloud MCP tool registries (plus the generated hosting skill references).
   Pure unit tests cover glob/verdict/token/config logic; real PostgreSQL + HTTP integration tests with a
   fake GitHub API cover signed webhook deliveries, rotation, idempotency, fail-open paths, gate outcomes,
   polling fallback, timeout, preview teardown, cancellation, customer webhook delivery, MCP tools and
   CLI/SDK/MCP hook triggers; Console SSR tests cover the panels, dialog summary and deploy snippets; repo
   boundary/license/skills/typecheck/build/test gates run on both the public core and the Cloud overlay.
7. **Operations docs.** This section, the CI/CD workflow details above, README feature bullets, and the
   `HOSTING_CI_WAIT_*` tuning notes. GitHub App event subscriptions (`check_suite`, `check_run`, `status`)
   reduce gate latency; the poller keeps gates correct without them.
