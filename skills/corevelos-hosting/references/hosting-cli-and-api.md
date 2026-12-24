# App Hosting CLI, MCP, SDK & REST API Reference

## 1. CLI Command Matrix (`corevelos hosting`)

| Command | Usage | Output |
| --- | --- | --- |
| `hosting list` | `corevelos hosting list [--project <id>]` | JSON service list |
| `hosting get` | `corevelos hosting get <serviceId>` | JSON service detail |
| `hosting create` | `corevelos hosting create <name> [--project <id>] --mode <https\|private\|tcp\|worker> [--port <port>] [--cpu <millicores>] [--memory <MiB>] [--rootfs-size <size>] [--require-new]` | JSON service record |
| `hosting deploy` | `corevelos hosting deploy <serviceId> (--github <owner/repo> \| --image <digest-ref> \| --template <id>) [--installation-id <n>] [--ref <branch-or-sha>] [--directory <path>] [--builder <auto\|dockerfile\|railpack>] [--dockerfile <path>] [--health-path <path>] [--target-port <auto\|port>] [--readiness-timeout-seconds <n>] [--auto-deploy true\|false] [--pr-previews true\|false] [--wait-for-ci true\|false] [--cancel-in-progress true\|false] [--build-path <glob>]... [--ignore-path <glob>]... [--cpu <millicores>] [--memory <MiB>] [--rootfs-size <size>] [--command <json-array>] [--request-id <uuid>] [--wait] [--wait-timeout-seconds <n>] [--quiet]` | JSON release record (progress & logs on `stderr` when `--wait`) |
| `hosting watch` | `corevelos hosting watch <serviceId> [<releaseId>] [--wait-timeout-seconds <n>] [--quiet]` | Streams phases/Railpack/build logs/endpoint on `stderr`, JSON release on `stdout` |
| `hosting previews` | `corevelos hosting previews <serviceId>` | JSON `{ parentServiceId, previews }` |
| `hosting resize` | `corevelos hosting resize <serviceId> (--cpu <millicores> --memory <MiB> \| --default-compute) [--rootfs-size <size\|default>] [--request-id <uuid>]` | JSON resize + optional release |
| `hosting redeploy` | `corevelos hosting redeploy <serviceId> [--request-id <uuid>] [--wait] [--wait-timeout-seconds <n>] [--quiet]` | JSON new release |
| `hosting stop` | `corevelos hosting stop <serviceId>` | Empty stdout (exit 0) |
| `hosting delete` | `corevelos hosting delete <serviceId>` | Empty stdout (exit 0) |
| `hosting bind` | `corevelos hosting bind <serviceId> <sandboxId> [--manual] [--initial] [--show-token]` | JSON binding summary (token withheld unless `--show-token`) |
| `hosting client-create` | `corevelos hosting client-create <serviceId> [--show-token]` | JSON private client config (token withheld unless `--show-token`) |
| `hosting client-revoke` | `corevelos hosting client-revoke <serviceId>` | Empty stdout (exit 0) |
| `hosting domains` | `corevelos hosting domains <serviceId>` | JSON custom domain list |
| `hosting domain-add` | `corevelos hosting domain-add <serviceId> <hostname>` | JSON domain + DNS records |
| `hosting domain-check` | `corevelos hosting domain-check <serviceId> <hostname>` | JSON refreshed domain status |
| `hosting domain-dns-connect` | `corevelos hosting domain-dns-connect <serviceId> <hostname>` | JSON `{ url }` authorization link (or `null`) |
| `hosting domain-delete` | `corevelos hosting domain-delete <serviceId> <hostname>` | Empty stdout (exit 0) |
| `hosting source` | `corevelos hosting source <serviceId>` | JSON linked GitHub source config (or `null`) |
| `hosting source-set` | `corevelos hosting source-set <serviceId> --installation-id <n> --repo <owner/repo> [--branch <ref>] [--directory <path> \| --clear-directory] [--builder <auto\|dockerfile\|railpack>] [--dockerfile <path> \| --clear-dockerfile] [--health-path <path>] [--target-port <auto\|port> \| --clear-target-port] [--cpu <millicores> --memory <MiB> \| --clear-compute] [--rootfs-size <size> \| --clear-rootfs-size] [--command <json-array> \| --clear-command] [--auto-deploy true\|false] [--pr-previews true\|false] [--wait-for-ci true\|false] [--cancel-in-progress true\|false] [--build-path <glob>]... [--ignore-path <glob>]... [--clear-build-paths] [--clear-ignore-paths]` | JSON saved source config |
| `hosting source-delete` | `corevelos hosting source-delete <serviceId>` | Empty stdout (exit 0) |
| `hosting deploy-hook` | `corevelos hosting deploy-hook <serviceId>` | JSON hook status (never the secret URL) |
| `hosting deploy-hook-rotate` | `corevelos hosting deploy-hook-rotate <serviceId>` | JSON hook + one-time deploy hook URL (session-only; API keys receive 403) |
| `hosting deploy-hook-delete` | `corevelos hosting deploy-hook-delete <serviceId>` | JSON `{ revoked: true, serviceId }` (session-only) |
| `hosting deploy-hook-trigger` | `corevelos hosting deploy-hook-trigger <deployHookUrlOrToken> [--ref <branch-or-sha>] [--image <pinned-digest>] [--request-id <uuid>]` | JSON `{ serviceId, releaseId, status }` (no API key required; token sent to the configured API endpoint) |
| `hosting github-installations` | `corevelos hosting github-installations` | JSON connected GitHub App installations |
| `hosting github-repos` | `corevelos hosting github-repos <installationId> [--page <n>] [--query <q>]` | JSON paged repositories |
| `hosting github-branches` | `corevelos hosting github-branches <installationId> <owner/repo>` | JSON branches |
| `hosting github-public-repo` | `corevelos hosting github-public-repo <owner/repo> [--project <id>]` | JSON public repo metadata |
| `hosting github-port-suggestion` | `corevelos hosting github-port-suggestion --repo <owner/repo> [--project <id>] [--ref <ref>] [--directory <path>] [--builder <auto\|dockerfile\|railpack>] [--dockerfile <path>] [--installation-id <n>] [--command <json-array>]` | JSON suggested port + pre-build `detection` metadata |
| `hosting github-connect` | `corevelos hosting github-connect [--project <id>] [--service <id>]` | JSON `{ url }` GitHub App install link (session-only) |
| `hosting github-disconnect` | `corevelos hosting github-disconnect <installationId>` | Empty stdout (exit 0, session-only) |
| `hosting registries` | `corevelos hosting registries <serviceId>` | JSON registry hostnames |
| `hosting registry-set` | `corevelos hosting registry-set <serviceId> <registry> --username <user> (--password <pass> \| --password-stdin)` | Empty stdout (exit 0) |
| `hosting registry-delete` | `corevelos hosting registry-delete <serviceId> <registry>` | Empty stdout (exit 0) |
| `hosting image-resolve` | `corevelos hosting image-resolve <image> [--project <id>] [--username <u> --password <p>]` | JSON pinned SHA-256 digest |
| `hosting catalog` | `corevelos hosting catalog` | JSON pre-configured app catalog |
| `hosting deploy-catalog` | `corevelos hosting deploy-catalog <appId> [--project <id>] --name <name> --admin-password <pass> [--admin-username <user>] [--volume <id>] [--cpu <millicores>] [--memory <MiB>] [--rootfs-size <size>] [--model-provider <openai\|anthropic\|openrouter\|gemini>] [--provider-api-key <key>] [--request-id <uuid>]` | JSON catalog deployment |
| `hosting releases` | `corevelos hosting releases <serviceId> [--before <releaseId>]` | JSON paged release list |
| `hosting status` | `corevelos hosting status <serviceId> <releaseId>` | JSON release detail |
| `hosting logs` | `corevelos hosting logs <serviceId> <releaseId>` | Raw bounded runtime log tail |
| `hosting build-logs` | `corevelos hosting build-logs <serviceId> <releaseId> [--raw]` | JSON `{ phase, output }` (or raw text with `--raw`) |
| `hosting retry-runtime` | `corevelos hosting retry-runtime <serviceId> <releaseId> [--target-port <port>] [--request-id <uuid>] [--wait] [--wait-timeout-seconds <n>] [--quiet]` | JSON new release reusing built image |
| `hosting rollback` | `corevelos hosting rollback <serviceId> <releaseId> [--request-id <uuid>] [--use-current-environment] [--wait] [--wait-timeout-seconds <n>] [--quiet]` | JSON rollback release |
| `hosting cancel` | `corevelos hosting cancel <serviceId> <releaseId>` | JSON cancelled release |
| `hosting env` | `corevelos hosting env <serviceId>` | JSON draft (secret values withheld) |
| `hosting env-set` | `corevelos hosting env-set <serviceId> <name> [<value> \| --stdin] [--visible]` | JSON updated draft (default kind: `secret`) |
| `hosting env-unset` | `corevelos hosting env-unset <serviceId> <name>` | JSON updated draft |
| `hosting env-import` | `corevelos hosting env-import <serviceId> <file> [--visible]` | JSON updated draft (default kind: `secret`, max 64 KiB) |
| `hosting env-revisions` | `corevelos hosting env-revisions <serviceId> [--before <revisionId>]` | JSON revision list + revocation state |
| `hosting env-revoke` | `corevelos hosting env-revoke <serviceId> <revisionId>` | Empty stdout (exit 0) |
| `hosting env-revoke-older` | `corevelos hosting env-revoke-older <serviceId> <keepRevision>` | JSON rotation result |

## 2. MCP Tools (`hosting` Group)

Enabled by default in `agent` and `full` profiles (and opt-in on `sandbox` via `--group hosting`):
- **Services & binding:** `list_hosted_services`, `get_hosted_service`, `create_hosted_service`, `delete_hosted_service`, `stop_hosted_service`, `resize_hosted_service`, `bind_hosted_service`, `unbind_hosted_service`, `rotate_hosted_client_config`, `revoke_hosted_client_config`
- **Releases & catalog:** `deploy_hosted_service`, `redeploy_hosted_service`, `list_hosted_releases`, `get_hosted_release`, `get_hosted_release_logs`, `get_hosted_build_logs`, `list_hosted_previews`, `retry_hosted_runtime`, `rollback_hosted_release`, `cancel_hosted_release`, `resolve_hosted_image`, `list_hosted_catalog`, `deploy_hosted_catalog_app`
- **Custom domains:** `list_hosted_domains`, `add_hosted_domain`, `check_hosted_domain`, `dns_connect_hosted_domain`, `delete_hosted_domain`
- **Environment:** `get_hosted_environment`, `patch_hosted_environment`, `import_hosted_environment`, `list_hosted_environment_revisions`, `revoke_hosted_environment_revision`, `revoke_older_hosted_environment_revisions`
- **GitHub & registries:** `set_hosted_service_source` (accepts `waitForCi`, `cancelInProgress`, `buildPaths`, `ignoredPaths`; omit to preserve), `delete_hosted_service_source`, `get_hosted_deploy_hook`, `rotate_hosted_deploy_hook`, `delete_hosted_deploy_hook`, `trigger_hosted_deploy_hook`, `list_github_installations`, `list_github_repositories`, `list_github_branches`, `inspect_public_github_repo`, `suggest_github_port`, `start_github_connect`, `disconnect_github_installation`, `list_hosted_registries`, `put_hosted_registry`, `delete_hosted_registry`

## 3. Key REST Endpoints (`/api/v1/hosting`)

- Services & binding: `GET/POST /api/v1/hosting/services`, `GET/DELETE /api/v1/hosting/services/:id`, `POST /api/v1/hosting/services/:id/resize`, `PUT/DELETE /api/v1/hosting/services/:id/binding`, `POST/DELETE /api/v1/hosting/services/:id/client`
- Releases: `POST/GET /api/v1/hosting/services/:id/releases`, `GET/DELETE .../releases/:releaseId`, `GET .../logs`, `GET .../build-logs`, `POST .../retry`, `POST .../rollback`, `POST .../redeploy`
- Deploy hooks: `GET/PUT/DELETE /api/v1/hosting/services/:id/deploy-hook` (management requires an interactive project manager; PUT returns the URL once), `POST/GET /api/v1/hosting/deploy-hooks/:token` (unauthenticated trigger; optional `ref`, `image`, `requestId`, rate-limited)
- Source, OCI & GitHub: `PUT/DELETE /api/v1/hosting/services/:id/source`, `POST /api/v1/hosting/images/resolve`, `GET /api/v1/hosting/github/public-repo`, `POST /api/v1/hosting/github/port-suggestion`, `POST /api/v1/hosting/github/connect`, `GET /api/v1/hosting/github/installations`, `DELETE .../installations/:installationId`, `GET .../installations/:installationId/repositories`, `GET .../branches`
- Registries: `GET /api/v1/hosting/services/:id/registries`, `PUT/DELETE .../registries/:registry`
- Environment: `GET/PATCH /api/v1/hosting/services/:id/environment`, `POST .../environment/import`, `GET .../environment/revisions`, `DELETE .../environment/revisions/:revisionId`, `POST .../environment/revisions/revoke-older`
- Custom domains: `GET /api/v1/hosting/services/:id/domains`, `PUT/DELETE .../domains/:hostname`, `POST .../domains/:hostname/check`, `POST .../domains/:hostname/dns-connect`
- 1-Click App Catalog: `GET /api/v1/hosting/catalog`, `POST /api/v1/hosting/catalog/:appId/deploy`

## 4. Source Build Hardening Rules

- GitHub source builds run inside a disposable BuildKit + Railpack MicroVM (fork PRs never build; shallow clones disable hooks, `file://` transport, LFS smudge, and submodules; symlinks escaping checkout fail the build).
- Rebuilds pass `--previous name@version` to Railpack so resolved runtimes (Node, Python, Go) stay pinned across deploys unless explicitly bumped.
- Reserved toolchain variable names (`PATH`, `HOME`, `GIT_*`, `LD_*`, `BUILDKIT_*`, `DOCKER_*`) are skipped from build secrets.
- `hosting env-set`, `hosting env-unset`, and `hosting env-import` use optimistic concurrency (`baseRevision: current.draftRevision`) — retry cleanly if another operator updated the draft concurrently.
- GitHub App install/disconnect (`hosting github-connect`, `hosting github-disconnect`, `start_github_connect`, `disconnect_github_installation`) require an interactive workspace owner/admin session (not an API key; API keys receive `403 forbidden`). OAuth callback exchange stays strictly in the Web Console redirect.
- Hosted environment mutations (`env-set`, `env-unset`, `env-import`, `env-revoke`, `env-revoke-older`, `patch_hosted_environment`, `import_hosted_environment`, `revoke_hosted_environment_revision`, `revoke_older_hosted_environment_revisions`) and deploy-hook rotation/revocation (`deploy-hook-rotate`, `deploy-hook-delete`, `rotate_hosted_deploy_hook`, `delete_hosted_deploy_hook`) require an interactive project admin/owner session. Deploy-hook triggers bypass `waitForCi` and record the hook creator as the actor; a trigger URL's host is never called by CLI/SDK/MCP helpers (only the extracted token is sent to the configured API endpoint). (not an API key; API keys receive `403 forbidden`). Self-hosted `/mcp` is bearer-only, so on self-hosted OSS use the Web Console or REST with a session cookie + CSRF header for environment mutations.
