---
name: corevelos-networking
description: Configure Corevelos sandbox network access and diagnose unreachable services, preview links, outbound requests, destination allowlists and injected headers. Use for connectivity or service access; application implementation and process control use corevelos-runtime.
---

# Networking and service access

Use `corevelos` for authority and `corevelos-runtime` for starting guest services. Tool names below have the `corevelos_` prefix.

## Ingress and HTTP acceptance

`get_preview(sandboxId, port?)` returns HTTPS `url`, `exposure` and `requiresTrafficToken` (port defaults to 8080). Restricted URLs require credentials that MCP deliberately withholds; the URL alone is not a shareable working public link. Exposure is selected at VM creation and cannot be changed later. Keep it restricted unless the user asks for public access.

`request_preview` takes `sandboxId`, `port`, relative `path` (query allowed), and `method` (`GET`/`HEAD`). It performs HTTP inside the guest through the authenticated sandbox channel and returns `status`, `contentType`, bounded `body`, `bodyTruncated`, `transport:"guest"`. It does not follow redirects or fetch external URLs. This proves the guest service responds, not that public DNS/TLS or unauthenticated external access works. For request bodies/auth headers or non-GET methods, use guest HTTP commands and inspect their actual status/body.

A preview failure must be localized by vantage point: guest loopback service, guest resolver/route, and external DNS/TLS/proxy are separate checks. A name resolving to loopback inside a guest addresses that guest, not the host proxy. Do not infer public availability from guest HTTP, or a platform-wide outage from one guest request; retain the exact failed stage and keep credentials/TLS protections intact.

Start the server with a sufficient process deadline, verify it is listening, then check health and a meaningful application request through APIs/commands. A running PID or an HTML response alone does not prove application correctness. Inspect guest stdout/stderr for failures. No browser testing.

## Egress policy

`get_network_policy(sandboxId)` reads normalized state with injection secrets withheld. `set_network_policy(sandboxId, policy)` replaces policy; read the current state before changing an existing VM so unrelated required connectivity is preserved. Creation can set the same policy through `create_sandbox.network`. `known` describes this process's last confirmed application, not an authoritative dataplane read. After `network_policy_unconfirmed`, assume applied state is unknown; preserve evidence and report the dependency failure rather than varying valid payloads or declaring the feature unsupported.

Important fields (use the native schema for full shapes):

- `allowInternetAccess`: default outbound reachability.
- `allowOut` / `denyOut`: destination lists. A nonempty `allowOut` needs a closed default: `allowInternetAccess:false` or `denyOut:["0.0.0.0/0"]`. An allowlist alone is not a restriction.
- `rules`: ordered named request rules with `match` and `action`. Matches can include `sni`, `host`, `method` (array), `path`, `port`, `scheme`; action includes `allow`, `audit`, optional header `inject`. Rule names must be unique. L7 proxy behavior does not imply every protocol/port is inspected.
- Injection uses `header`, write-only `secret`, optional `format`; reads confirm configuration without returning the value. A read response is not a lossless replacement payload. Preserve the working policy until required secret values are available through an authorized mechanism; never copy redaction placeholders or try to recover hidden values.

Domain reachability uses DNS-learned destination IPs, which can be shared by other hosts. A closed default does not prove strict hostname isolation; resolver exceptions also depend on the deployed native version. Sandbox rules cannot grant platform administration: mandatory host/native boundaries take precedence over customer allow rules. Use request rules for supported HTTP(S) identity checks and report enforcement gaps rather than assuming a raw-IP probe bypassed the entire policy. Distinguish DNS, outbound connectivity, TLS trust, HTTP authorization, app errors and ingress exposure before changing policy. Verify an intended allowed destination and an intended blocked destination with bounded requests. Do not widen access simply to make an unrelated probe pass. Upstream concepts: [Cube network policy](https://github.com/TencentCloud/CubeSandbox/blob/master/docs/guide/network-policy.md); Corevelos uses the camelCase MCP contracts, not raw Cube SDK spellings.
