# Changelog

All notable changes to Corevelos are documented in this file.

## [0.1.0] - 2026-12-08

### Added
- Initial open-source Apache 2.0 release of the Corevelos control plane and React 19 operator console.
- Hardware-isolated MicroVM sandbox lifecycle (create, exec, stateful code kernels, PTY WebSockets, text/binary files, SSE `/files/watch`, snapshots with optional TTL, persistent volumes with hot-attach, forks, live metrics, and L7 egress policies).
- Parallel workload primitives: bounded concurrent boot admission (`429` + `Retry-After`), metadata filtering/pagination, grouped Runs view, and `POST /api/v1/sandboxes/bulk-kill`.
- Idle auto-pause, transparent wake-on-HTTP/WS/SDK, abandoned paused TTL reclaim, private-by-default signed per-port preview URLs, and single-sandbox scoped browser tokens (`cvs_...`).
- App Hosting with wildcard DNS out of the box, Dockerfile/Railpack/OCI releases, encrypted environment variables, rollbacks, GitHub App integration, and App Catalog.
- Velos AI autonomous coding agent with AES-256-GCM encrypted Bring-Your-Own-Credentials (Anthropic, OpenAI, Google Gemini, OpenRouter, Ollama / OpenAI-compatible).
- Streamable HTTP MCP server (`/mcp`) authenticated via standard `cv_...` API keys.
- Zero-IdP self-hosted authentication (`local` email/password with `scrypt`, `api-key` mode, and loopback-only `none` mode), project organization, expiring API keys, HMAC-signed webhooks, and cron schedules.
