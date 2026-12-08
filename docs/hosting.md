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
