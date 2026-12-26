# Architecture

Corevelos separates its reusable control-plane and UI libraries from thin standalone application shells so the system is easy to self-host, audit, and extend.

## System Topology

```text
Browser / SDK / CLI / MCP Client
            │
            ▼
┌─────────────────────────────────────────┐
│   Corevelos Control Plane (:8787)       │
│   ├── REST API (/api/v1/*)              │
│   ├── SSH Gateway (:2222, opt-in)       │
│   ├── WebSocket PTY & Preview Proxy     │
│   ├── Streamable HTTP MCP (/mcp)        │
│   └── Operator Console SPA (/)          │
└───────────┬──────────────────┬──────────┘
            │                  │
            ▼                  ▼
  ┌──────────────────┐  ┌──────────────────────────┐
  │  PostgreSQL 17   │  │   Corevelos Runtime      │
  │  Projects, keys, │  │   (KVM MicroVMs, CubeAPI │
  │  hosting, Velos, │  │    & CubeOps)            │
  │  webhooks, cron  │  └──────────────────────────┘
  └──────────────────┘
```

## Workspace Packages

| Path | Package | Responsibility |
| :--- | :--- | :--- |
| `packages/contract` | `@corevelos/contract` | Shared Zod schemas and TypeScript DTOs for sandboxes, files, templates, volumes, snapshots, projects, hosting, Velos, webhooks, schedules, and local auth. |
| `packages/control-plane` | `@corevelos/control-plane` | Fastify 5 route plugins, sandbox orchestration, idle lifecycle reaper, signed preview proxy, shared SSH gateway and SFTP/forwarding proxy, App Hosting services, Velos BYOC agent, MCP dispatch, and core PostgreSQL migrations. |
| `packages/console-core` | `@corevelos/console-core` | React 19 UI primitives, TanStack Query hooks, action registry, terminal/editor workspaces, and page screens shared across editions via `<ConsoleProvider>`. |
| `apps/api` | `@corevelos/oss-api` | Thin single-tenant Fastify server composing `@corevelos/control-plane` with local auth, first-boot bootstrap, wildcard App Hosting, BYOC Velos, API-key MCP, and optional static console serving. |
| `apps/console` | `@corevelos/oss-console` | Thin Vite 8 + TanStack Router SPA composing `@corevelos/console-core` with local setup/login screens. |

## Core Extension Ports

`@corevelos/control-plane` isolates deployment-specific integrations behind narrow TypeScript interfaces in `packages/control-plane/src/ports/`:

- **Auth (`ports/auth.ts`):** Populates `request.user` (`AuthActor`) and verifies bearer / scoped browser tokens.
- **Resource Policy (`ports/policy.ts`):** Optional admission, lifecycle, and quota hooks (defaults to `noopResourcePolicyHooks` in self-hosted mode).
- **App Hosting DNS (`ports/hosting.ts`):** Defaults to `WildcardEdgeDnsAdapter` with zero cloud DNS provider requirement.
- **Velos LLM Provider (`ports/velos.ts`):** Defaults to `ByocVelosModelProvider` backed by AES-256-GCM encrypted rows in `velos_credentials`.
- **MCP Auth & Tools (`ports/mcp.ts`):** Defaults to `createApiKeyMcpAuthenticator` and the built-in core MCP tool server.
