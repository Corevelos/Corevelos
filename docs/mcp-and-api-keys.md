# MCP Server & API Keys

## API Key Management

Corevelos API keys follow the format `cv_<keyId>_<secret>`. Only the keyed HMAC-SHA256 digest (`API_KEY_PEPPER`) is stored in PostgreSQL.

- **First-boot key:** Generated automatically on first startup when zero keys exist and saved with `0600` permissions at `$COREVELOS_DATA_DIR/bootstrap-api-key.txt` (or seeded deterministically via `COREVELOS_BOOTSTRAP_API_KEY`).
- **Project scoping & expiration:** Mint additional keys in **Console -> API Keys** or `POST /api/v1/keys` scoped to a specific project with an optional `expiresAt` ISO-8601 timestamp.
- **Instant revocation:** Deleting a key (`DELETE /api/v1/keys/:keyId`) immediately returns `401 Unauthorized` on subsequent requests.

## Connecting MCP Clients (`/mcp`)

Corevelos exposes a built-in **Streamable HTTP MCP endpoint** at `/mcp` authenticated directly via standard `cv_...` API keys — no external OAuth server required.

### Claude Code / Cursor / Generic Streamable HTTP Client

```json
{
  "mcpServers": {
    "corevelos": {
      "type": "http",
      "url": "http://localhost:8787/mcp",
      "headers": {
        "Authorization": "Bearer cv_your_api_key_here"
      }
    }
  }
}
```

### Query Parameters

Customize tool exposure per client connection:

- `?profile=agent` *(default)* — Full core sandbox, files, snapshots, volumes, templates, projects, hosting, webhooks, and schedules tools.
- `?profile=sandbox` — Sandbox lifecycle, command/code execution, and file tools only.
- `?read_only=true` — Removes all mutating and execution tools.
- `?tools=list_sandboxes,get_sandbox,read_file` — Explicit comma-separated allowlist.

## Agent Skills (`SEP-2640` / `io.modelcontextprotocol/skills`)

The built-in `/mcp` endpoint publishes canonical Corevelos Agent Skills from `skills/` via the official `io.modelcontextprotocol/skills` MCP extension (`skills/list`, `skills/get`, and `resources/read` over `skill://<name>/<path>` with exact byte sizes, SHA-256 digests, and verbatim YAML frontmatter).

For hosts that have not yet adopted `SEP-2640`, `/mcp` also registers read-only fallback tools (`list_skills` and `get_skill`) and standard `skill://` resources backed by the same files. See [Agent Skills](./agent-skills.md).
