# Self-Hosting Guide

Run the Corevelos control plane and web console on your own Linux server in minutes using Docker Compose and PostgreSQL 17.

## Prerequisites

- **Docker Engine** & **Docker Compose v2**
- **Corevelos Runtime** (`Corevelos/Corevelos-runtime`, `v0.9.0-corevelos.2` or newer) running on a KVM-enabled Linux host reachable from the control plane container.

## Quickstart

```bash
git clone https://github.com/Corevelos/Corevelos.git
cd Corevelos
cp .env.example .env
```

Edit `.env` and set the runtime connection variables:

```env
E2B_API_URL=http://host.docker.internal:8080
E2B_API_KEY=your-cube-api-token
CUBEOPS_URL=http://host.docker.internal:8081
POSTGRES_PASSWORD=replace-with-strong-password
```

Start PostgreSQL 17 and the all-in-one control plane + console container:

```bash
docker compose up -d
```

Open `http://localhost:8787` to create your local administrator account. On first boot, Corevelos automatically:
1. Generates and persists cryptographic keys (`API_KEY_PEPPER`, `SESSION_SECRET`, `VELOS_ENCRYPTION_KEY`) in `/data/secrets.json` (`0600`) if unset in `.env`.
2. Runs PostgreSQL schema migrations.
3. Creates a `Default` project and mints an initial CLI/SDK API key saved to `/data/bootstrap-api-key.txt` (`0600`) and printed once in startup logs.

## Authentication Modes

Set `COREVELOS_AUTH_MODE` in `.env`:

| Mode | Behavior |
| :--- | :--- |
| `local` *(default)* | Single local admin email/password (`scrypt` hashed in PostgreSQL) with `HttpOnly; SameSite=Lax` session cookies and double-submit CSRF protection. First boot opens `/setup` until one admin is created. |
| `api-key` | Browser dashboard signs in directly with any valid `cv_...` API key, stored sealed in an `HttpOnly` cookie. |
| `none` | Pre-authenticated local operator mode. Strictly restricted to loopback (`127.0.0.1` / `::1`) unless `COREVELOS_ALLOW_INSECURE_NO_AUTH=true` is explicitly set. |

All modes accept `Authorization: Bearer cv_...` for REST, SDK, CLI, and `/mcp` traffic.

## Exposing Behind a Reverse Proxy (Caddy / Nginx / Traefik)

When terminating TLS at a reverse proxy:

```env
PUBLIC_URL=https://sandboxes.example.com
PUBLIC_API_URL=https://sandboxes.example.com
CORS_ORIGIN=https://sandboxes.example.com
TRUST_PROXY=true
AUTH_COOKIE_SECURE=true
```

Ensure WebSocket upgrades (`Upgrade` and `Connection` headers) are forwarded for `/api/v1/sandboxes/:id/pty` and `/api/v1/preview/*`.

## Optional Redis Rate Limiting

For multi-replica deployments, enable the built-in Redis Compose profile:

```bash
REDIS_URL=redis://redis:6379 docker compose --profile redis up -d
```

## Upgrading

```bash
git pull
docker compose pull
docker compose up -d --build
```

Database migrations run automatically on startup (`COREVELOS_AUTO_MIGRATE=true`).
