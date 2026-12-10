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

## Source Builds (GitHub → Railpack / Dockerfile)

Each GitHub source build runs in its own disposable MicroVM, created from the builder template in
[`hosted-builder.Dockerfile`](../packages/control-plane/deploy/hosted-builder.Dockerfile). That template pins
**BuildKit v0.35.1** and **Railpack v0.46.1** by SHA-256. Pin the matching Railpack BuildKit frontend by its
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
  it kills every remaining build process. Registry credentials are uploaded only after that.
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
