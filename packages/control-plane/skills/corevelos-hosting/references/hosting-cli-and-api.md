# App Hosting CLI, SDK & REST API Reference

## 1. CLI Command Matrix (`corevelos hosting`)

| Command | Usage | Output |
| --- | --- | --- |
| `hosting list` | `corevelos hosting list [--project <id>]` | JSON service list |
| `hosting get` | `corevelos hosting get <serviceId>` | JSON service detail |
| `hosting create` | `corevelos hosting create <name> --project <id> --mode <https\|private\|tcp\|worker> [--port <port>] [--cpu <millicores>] [--memory <MiB>] [--rootfs-size <size>]` | JSON service record |
| `hosting deploy` | `corevelos hosting deploy <serviceId> (--github <owner/repo> \| --image <digest-ref> \| --template <id>) [--ref <branch-or-sha>] [--directory <path>] [--builder <auto\|dockerfile\|railpack>] [--dockerfile <path>] [--health-path <path>] [--target-port <auto\|port>] [--cpu <millicores>] [--memory <MiB>] [--rootfs-size <size>] [--command <json-array>] [--request-id <uuid>]` | JSON release record |
| `hosting resize` | `corevelos hosting resize <serviceId> (--cpu <millicores> --memory <MiB> \| --default-compute) [--rootfs-size <size\|default>] [--request-id <uuid>]` | JSON resize + optional release |
| `hosting redeploy` | `corevelos hosting redeploy <serviceId> [--request-id <uuid>]` | JSON new release |
| `hosting stop` | `corevelos hosting stop <serviceId>` | Empty stdout (exit 0) |
| `hosting delete` | `corevelos hosting delete <serviceId>` | Empty stdout (exit 0) |
| `hosting image-resolve` | `corevelos hosting image-resolve <image> --project <id> [--username <u> --password <p>]` | JSON pinned SHA-256 digest |
| `hosting catalog` | `corevelos hosting catalog` | JSON pre-configured app catalog |
| `hosting deploy-catalog` | `corevelos hosting deploy-catalog <appId> --project <id> --name <name> [--volume <id>] [--cpu <millicores>] [--memory <MiB>] [--rootfs-size <size>] [--request-id <uuid>]` | JSON catalog deployment |
| `hosting releases` | `corevelos hosting releases <serviceId> [--before <releaseId>]` | JSON paged release list |
| `hosting status` | `corevelos hosting status <serviceId> <releaseId>` | JSON release detail |
| `hosting logs` | `corevelos hosting logs <serviceId> <releaseId>` | Raw bounded runtime log tail |
| `hosting build-logs` | `corevelos hosting build-logs <serviceId> <releaseId>` | JSON build phase + bounded log tail |
| `hosting retry-runtime` | `corevelos hosting retry-runtime <serviceId> <releaseId> [--target-port <port>] [--request-id <uuid>]` | JSON new release reusing built image |
| `hosting rollback` | `corevelos hosting rollback <serviceId> <releaseId> [--request-id <uuid>] [--use-current-environment]` | JSON rollback release |
| `hosting cancel` | `corevelos hosting cancel <serviceId> <releaseId>` | JSON cancelled release |
| `hosting env` | `corevelos hosting env <serviceId>` | JSON draft (secret values withheld) |
| `hosting env-import` | `corevelos hosting env-import <serviceId> <file> [--visible]` | JSON updated draft (default kind: `secret`, max 64 KiB) |
| `hosting env-revisions` | `corevelos hosting env-revisions <serviceId> [--before <revisionId>]` | JSON revision list + revocation state |
| `hosting env-revoke` | `corevelos hosting env-revoke <serviceId> <revisionId>` | Empty stdout (exit 0) |
| `hosting env-revoke-older` | `corevelos hosting env-revoke-older <serviceId> <keepRevision>` | JSON rotation result |

## 2. Key REST Endpoints (`/api/v1/hosting`)

- Services: `GET/POST /api/v1/hosting/services`, `GET/DELETE /api/v1/hosting/services/:id`, `POST /api/v1/hosting/services/:id/resize`, `DELETE /api/v1/hosting/services/:id/binding` (stop active runtime)
- Releases: `POST/GET /api/v1/hosting/services/:id/releases`, `GET/DELETE .../releases/:releaseId`, `GET .../logs`, `GET .../build-logs`, `POST .../retry`, `POST .../rollback`, `POST .../redeploy`
- Source, OCI & GitHub: `PUT/DELETE /api/v1/hosting/services/:id/source`, `POST /api/v1/hosting/images/resolve`, `GET /api/v1/hosting/github/public-repo`, `GET /api/v1/hosting/github/installations`, `GET .../installations/:installationId/repositories`, `GET .../branches`
- Environment: `GET/PATCH /api/v1/hosting/services/:id/environment`, `POST .../environment/import`, `GET .../environment/revisions`, `DELETE .../environment/revisions/:revisionId`, `POST .../environment/revisions/revoke-older`
- Custom domains: `PUT /api/v1/hosting/services/:id/domains/:hostname`
- 1-Click App Catalog: `GET /api/v1/hosting/catalog`, `POST /api/v1/hosting/catalog/:appId/deploy`

## 3. Source Build Hardening Rules

- GitHub source builds run inside a disposable BuildKit + Railpack MicroVM (fork PRs never build; shallow clones disable hooks, `file://` transport, LFS smudge, and submodules; symlinks escaping checkout fail the build).
- Rebuilds pass `--previous name@version` to Railpack so resolved runtimes (Node, Python, Go) stay pinned across deploys unless explicitly bumped.
- Reserved toolchain variable names (`PATH`, `HOME`, `GIT_*`, `LD_*`, `BUILDKIT_*`, `DOCKER_*`) are skipped from build secrets.
- `hosting env-import` uses optimistic concurrency (`baseRevision: current.draftRevision`) — retry cleanly if another operator updated the draft concurrently.
