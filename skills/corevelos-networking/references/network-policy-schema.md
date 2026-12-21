# Corevelos L7 Egress Network Policy Schema Reference

Corevelos uses camelCase policy fields across REST (`PUT /api/v1/sandboxes/:id/network`), MCP (`set_network_policy`), CLI (`corevelos sandbox create --network policy.json`, `corevelos sandbox network-set <id> --file policy.json`), and SDKs (`sandbox.setNetworkPolicy`).

## 1. Complete Policy Structure

```json
{
  "allowInternetAccess": false,
  "allowPublicTraffic": false,
  "maskRequestHost": "${PORT}-my-app.example.com",
  "allowOut": [
    "api.openai.com",
    "registry.npmjs.org"
  ],
  "denyOut": [
    "169.254.169.254/32"
  ],
  "rules": [
    {
      "name": "openai-chat-only",
      "match": {
        "scheme": "https",
        "host": "api.openai.com",
        "port": 443,
        "method": ["POST"],
        "path": "/v1/chat/completions"
      },
      "action": {
        "allow": true,
        "audit": "metadata",
        "inject": [
          {
            "header": "Authorization",
            "secret": "<REAL_SECRET_AT_RUNTIME>",
            "format": "Bearer ${SECRET}"
          }
        ]
      }
    }
  ]
}
```

## 2. Field Rules & Gotchas

| Field | Type | Constraints & Behavior |
| --- | --- | --- |
| `allowInternetAccess` | `boolean` | Default outbound reachability. Set `false` (or add `"0.0.0.0/0"` to `denyOut`) to make `allowOut` an effective allowlist. |
| `allowPublicTraffic` | `boolean` | Inbound reachability flag (preview exposure is fixed at sandbox creation and cannot be toggled later). |
| `maskRequestHost` | `string` | Optional `Host` header authority (`host` or `host:port`, max 253 chars) forwarded to guest services on ingress. `${PORT}` is the only supported placeholder. |
| `allowOut` | `string[]` | Allowed domains, IPs, or CIDRs (max 256). Domain rules resolve via DNS-learned IPs (which can be shared across hosts; use L7 `rules` for HTTP(S) identity checks). |
| `denyOut` | `string[]` | Explicitly blocked destinations (max 256). Host/platform safety rules always take precedence over customer allow rules. |
| `rules` | `Rule[]` | Ordered list (max 64) with unique `name` per rule. Keep `match` blocks **non-overlapping** (tie-breaking between overlapping rules is undefined upstream). |
| `match.sni` / `match.host` | `string` | TLS SNI or HTTP Host match. |
| `match.method` | `string[]` | Uppercase HTTP methods (e.g., `["GET", "POST"]`). |
| `match.path` | `string` | Request path prefix/exact match for HTTP(S) L7 inspection. |
| `match.port` / `match.scheme` | `number` / `string` | Destination port (`1..65535`) and protocol (`"http"` or `"https"`). |
| `action.allow` | `boolean` | Whether matching requests are permitted (`false` rejects with HTTP `403`). |
| `action.audit` | `"metadata" \| "full" \| "none"` | Default `"metadata"`; `"full"` logs request/response bodies too (avoid on secret payloads). |
| `action.inject` | `Array<{ header, secret, format? }>` | **Array** of 1–8 entries with distinct header names. Requires `action.allow: true` and `match.host` or `match.sni`. `secret` max 2,048 UTF-8 bytes, write-only, always redacted on `GET`. `format` defaults to `"${SECRET}"` and **must** contain the literal `${SECRET}` placeholder (not `{secret}`). |

## 3. CLI & MCP Commands

- **Read current policy:** `corevelos sandbox network-get <id>` or MCP `get_network_policy(sandboxId)` (secrets redacted).
- **Replace policy:** `corevelos sandbox network-set <id> --file policy.json` or MCP `set_network_policy(sandboxId, policy)` (or `corevelos sandbox create --network policy.json` at boot).
- **Signed preview URL:** `corevelos sandbox preview-token <id> [port] [--ttl-seconds <n>]` or MCP `create_preview_token(sandboxId, port, ttlSeconds?)`.
- **Single-sandbox scoped browser token (`cvs_...`):** `corevelos sandbox token-create <id> --scope <exec|pty|files|ports>... [--port <n>]... [--ttl-seconds <n>]` (CLI/SDK/REST only).
- **Quota & group inspection:** `corevelos sandbox summary`, `corevelos sandbox groups [--group-by <key>]`, or MCP `get_sandbox_summary` / `list_sandbox_groups` / `bulk_kill_sandboxes`.

## 4. Safe Verification Pattern

After setting a locked-down policy, verify inside the guest with bounded `curl` timeouts:

```bash
# 1. Intended-allowed destination succeeds
curl -fsS --max-time 10 https://api.openai.com/v1/models -o /dev/null -w "%{http_code}\n"

# 2. Intended-blocked destination fails closed
curl -sS --max-time 5 https://example.com -o /dev/null -w "%{http_code}\n" || echo "blocked as expected"
```
