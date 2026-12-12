# Corevelos L7 Egress Network Policy Schema Reference

Corevelos uses camelCase policy fields across REST (`PUT /api/v1/sandboxes/:id/network`), MCP (`set_network_policy`), CLI (`corevelos sandbox create --network policy.json`), and SDKs (`sandbox.setNetworkPolicy`).

## 1. Complete Policy Structure

```json
{
  "allowInternetAccess": false,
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
        "inject": {
          "header": "Authorization",
          "secret": "<REAL_SECRET_AT_RUNTIME>",
          "format": "Bearer {secret}"
        }
      }
    }
  ]
}
```

## 2. Field Rules & Gotchas

| Field | Type | Constraints & Behavior |
| --- | --- | --- |
| `allowInternetAccess` | `boolean` | Default outbound reachability. Set `false` (or add `"0.0.0.0/0"` to `denyOut`) to make `allowOut` an effective allowlist. |
| `allowOut` | `string[]` | Allowed domains, IPs, or CIDRs. Domain rules resolve via DNS-learned IPs (which can be shared across hosts). |
| `denyOut` | `string[]` | Explicitly blocked destinations. Host/platform safety rules always take precedence over customer allow rules. |
| `rules` | `Rule[]` | Ordered list with unique `name` per rule. Keep `match` blocks **non-overlapping** (tie-breaking between overlapping rules is undefined upstream). |
| `match.sni` / `match.host` | `string` | TLS SNI or HTTP Host match. |
| `match.method` | `string[]` | Uppercase HTTP methods (e.g., `["GET", "POST"]`). |
| `match.path` | `string` | Request path prefix/exact match for HTTP(S) L7 inspection. |
| `match.port` / `match.scheme` | `number` / `string` | Destination port and protocol (`"http"` or `"https"`). |
| `action.allow` | `boolean` | Whether matching requests are permitted. |
| `action.audit` | `"metadata" \| "full" \| "none"` | Default `"metadata"`; `"full"` logs request/response bodies too (avoid on secret payloads). |
| `action.inject` | `{ header, secret, format? }` | Injects header at L7 egress proxy so guest code never holds the raw secret. `secret` max 2,048 UTF-8 bytes, write-only, always redacted on `GET`. |

## 3. Safe Verification Pattern

After setting a locked-down policy, verify inside the guest with bounded `curl` timeouts:

```bash
# 1. Intended-allowed destination succeeds
curl -fsS --max-time 10 https://api.openai.com/v1/models -o /dev/null -w "%{http_code}\n"

# 2. Intended-blocked destination fails closed
curl -sS --max-time 5 https://example.com -o /dev/null -w "%{http_code}\n" || echo "blocked as expected"
```
