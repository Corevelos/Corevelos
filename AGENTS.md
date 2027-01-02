# Corevelos Open-Source (`Corevelos/Corevelos`)

Apache-2.0 MicroVM sandbox and cloud PaaS control plane + web console (Node 22+, pnpm 11.25.0, PostgreSQL 17).

## Workspace Layout

- `packages/contract` (`@corevelos/contract`) — shared Zod request/response schemas and types (`types: []`, browser-safe).
- `packages/control-plane` (`@corevelos/control-plane`) — Fastify 5 control-plane library (sandboxes, templates, volumes, snapshots, previews, wildcard hosting, webhooks, schedules, Velos BYOC agent, built-in `/mcp` server).
- `packages/console-core` (`@corevelos/console-core`) — shared React 19 + Tailwind v4 + TanStack Router console UI and core pages.
- `apps/api` (`@corevelos/oss-api`) — standalone self-hosted Fastify shell (`local`, `api-key`, and loopback `none` auth modes, `0600` first-boot secrets, optional static console serving).
- `apps/console` (`@corevelos/oss-console`) — standalone self-hosted Vite 8 SPA shell.

## Essential Commands (Run From Repository Root)

- **Install:** `pnpm install --frozen-lockfile`
- **Local PostgreSQL 17:** `docker compose -f compose.dev.yaml up -d`
- **Migrate:** `pnpm run migrate`
- **Dev servers:** `pnpm run dev:api` · `pnpm run dev:console`
- **Boundary & license guards:** `pnpm run check:boundary && pnpm run check:licenses`
- **Typecheck & build:** `pnpm run typecheck && pnpm run build`
- **Tests:** `DATABASE_URL=postgres://corevelos:devpassword@127.0.0.1:5432/corevelos_dev pnpm run test`
- **Full CI check:** `pnpm run test:ci`

## Hard Invariants

- **Git & DCO:** Never commit or push without explicit human authorization. Sign off every commit with DCO (`git commit -s`, per `CONTRIBUTING.md`).
- **Apache-2.0 & self-hosted purity:** Keep all code self-hostable and Apache-2.0 compatible; `pnpm run check:boundary` and `pnpm run check:licenses` must pass with zero violations. Never commit secrets, real credentials, or `.env` files.
- **Contract & Zod discipline:** Declare shared API schemas once in `packages/contract`. Keep `DEFAULT_LIMITS` aligned with config defaults, and keep `zod` pinned to one exact version across workspaces (`fastify-type-provider-zod` uses `instanceof`). Keep `patches/monaco-editor@0.57.0.patch` and `pnpm-workspace.yaml` overrides intact.
- **Sandbox safety:** Pass explicit `timeoutMs` on guest `commands.run`, clean up sandboxes with `kill()` in `try...finally`, and never write secrets into guest files (use Layer-7 egress header injection).
- **Console UI:** Never store terminal PTY I/O in React state (write directly to `terminal.write()` via ref). Keep TanStack Query for REST only and separate socket transport for streaming. Never ship placeholder or fabricated data.
- **Verification:** Verify behavioral changes with real HTTP API and PostgreSQL 17 integration/unit tests; include regression tests for bug fixes.

## Documentation

- Overview & contribution rules: `README.md`, `CONTRIBUTING.md`, `SECURITY.md`
- Architecture & self-hosting: `docs/architecture.md`, `docs/self-hosting.md`
- Subsystems: `docs/hosting.md`, `docs/managed-postgres.md`, `docs/mcp-and-api-keys.md`, `docs/velos-agent.md`, `docs/agents.md`, `docs/previews-and-lifecycle.md`, `docs/parallel-evals.md`
