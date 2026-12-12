---
name: corevelos-networking
description: Configure and diagnose Corevelos sandbox networking — preview URLs (`get_preview`, `request_preview`), public TCP ports (`get_exposed_port`), App Hosting services (`list_hosted_services`, `get_hosted_service`), outbound egress policies (`set_network_policy`, `allowOut`/`denyOut`), and secret header injection. Use for ingress, connectivity, or egress policy tasks. Do not use for app code/process management (`corevelos-runtime`) or webhooks/schedules (`corevelos-automation`).
---

# Networking, Previews, App Hosting & Egress Policy

Use `corevelos` for authority boundaries and `corevelos-runtime` to launch guest services. Tool names below carry the `corevelos_` prefix in MCP.

## 1. Ingress Previews & Exposed TCP Ports
- **`get_preview(sandboxId, port?)`:** Returns `url` (`https://<port>-<sandboxId>.<domain>/`), `exposure`, and `requiresTrafficToken` (default port `8080`). `exposure` (`"restricted"` default vs `"public"`) is fixed at `create_sandbox` and cannot be changed afterward. MCP withholds restricted traffic tokens — a restricted URL is not a shareable public link. Keep `exposure: "restricted"` unless public access is requested.
- **`request_preview(sandboxId, port?, path?, method?)`:** *(When registered)* Performs a guest loopback HTTP `GET` or `HEAD` against `http://127.0.0.1:<port><path>` through the authenticated sandbox channel (`path` starts with `/`, no `//`; no redirects; 8 KiB body cap; requires `python3` in the guest; returns `status`, `contentType`, `body`, `bodyTruncated`, `transport: "guest"`). May wake an auto-resuming VM. For `POST`/bodies/custom headers, run guest HTTP commands (e.g., `curl`) via `run_command`.
- **`get_exposed_port(sandboxId, port)`:** Resolves the external endpoint for a raw TCP port declared in the template's `exposedPorts` on a `public`-exposure sandbox.

### Localizing Connectivity Failures
Check each layer independently before changing code or policy:
1. **Guest loopback:** Verify the service process is alive (started with a sufficient deadline), listening on the expected port, and passes both health and a meaningful application HTTP request (`request_preview` or guest `curl`). Inspect stdout/stderr. Never perform browser testing.
2. **Guest DNS / outbound route:** Separate guest resolver or egress blocks from local app failures. A hostname resolving to loopback inside a guest reaches that guest, not the host proxy.
3. **External proxy / DNS / TLS:** Guest loopback success proves the app responds locally, not that public DNS/TLS or unauthenticated external access works; likewise, one failed guest request does not imply a platform-wide outage.

## 2. App Hosting Services
- Distinguish temporary sandbox preview links (`get_preview`) from durable **App Hosting** services (wildcard/custom-domain apps backed by managed releases from GitHub builds, container images, or catalog apps).
- When hosting read tools (such as `list_hosted_services` / `get_hosted_service`) are registered, inspect existing services, domains, active releases, ports, and health before advising changes.
- When hosting mutation tools are not exposed in MCP, give the exact steps to perform in the Corevelos Console or Hosting API rather than inventing tools. Never expose secrets in service responses or logs, and verify live HTTP health after changes.

## 3. Outbound Egress Policy
- **`get_network_policy(sandboxId)`** reads normalized policy with injected secret values redacted. **`set_network_policy(sandboxId, policy)`** replaces the entire policy (and `create_sandbox.network` sets it at boot). Always read the current policy before modifying an existing VM so required connectivity is preserved.
- **`network_policy_unconfirmed`:** Applied dataplane state is unknown (`known` only reflects the API process's last confirmed write). Do not vary valid payloads blindly or claim the feature is unsupported — inspect `get_network_policy`, preserve evidence, and report the dependency failure.

### Key Policy Fields (camelCase MCP contract)
- `allowInternetAccess`: Default outbound reachability (`boolean`).
- `allowOut` / `denyOut`: Destination lists. **An `allowOut` list does not restrict traffic unless the default is closed** via `allowInternetAccess: false` or `denyOut: ["0.0.0.0/0"]`.
- `rules`: Ordered list of uniquely named, **non-overlapping** request rules (tie-breaking between overlapping rules is undocumented upstream) with `match` (`sni`, `host`, uppercase `method` array, `path`, `port`, `scheme`) and `action` (`allow`, `audit`: `'metadata'` default | `'full'` logs bodies too | `'none'`, optional header `inject`). L7 inspection applies only to supported HTTP(S) traffic, not every protocol/port.
- `inject`: `{ header, secret, format? }`. `secret` is **write-only** (max 2,048 UTF-8 bytes) — reads confirm configuration without returning values, so a read response is **not** a lossless replacement payload. Preserve a working policy until real secret values are available through an authorized channel; never paste redaction placeholders back into `set_network_policy`.

### Verification & Security Limits
- Domain rules rely on DNS-learned destination IPs (which can be shared across hosts), and mandatory host/native safety boundaries always take precedence over customer allow rules.
- Verify policy changes with bounded tests against both one intended-allowed destination and one intended-blocked destination. Never widen policy just to make an unrelated probe pass.
- Upstream conceptual reference: [Cube network policy](https://github.com/TencentCloud/CubeSandbox/blob/master/docs/guide/network-policy.md) (use Corevelos camelCase MCP schemas, not raw Cube SDK names).
