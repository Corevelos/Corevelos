import { z } from 'zod'

/**
 * Layer-7 egress policy for one sandbox.
 *
 * CubeSandbox terminates the guest's outbound HTTP/HTTPS at CubeEgress, which is
 * what makes this more than a firewall: a rule can *match* on the request itself
 * (SNI, host, method, path, scheme, port) and, when it allows the request, add a
 * header the guest never wrote. That enforces the core security invariant that
 * a master key must never be written to a guest file — the credential
 * lives here, in the policy, and is attached to the request on its way out. Code
 * running in the sandbox can use the upstream service and still cannot read,
 * print or exfiltrate the key it is using.
 *
 * Three properties of this surface are worth knowing before writing one:
 *
 * - **A policy replaces, it does not merge.** `PUT` carries the complete desired
 *   state; a dimension left out is cleared, not preserved. Read the current
 *   policy, change it, send all of it back.
 * - **`secret` is write-only.** It is accepted here and never returned anywhere:
 *   the read side reports which header a rule injects, and nothing about the
 *   value. A control plane that echoed it back would turn its own audit surface
 *   into a credential store.
 * - **Rules are an ordered list.** CubeAPI preserves the order it is given, but
 *   which rule wins when two of them match the same request is CubeEgress's
 *   business and is not documented upstream. Write rules that do not overlap
 *   rather than relying on a precedence nobody has promised.
 */

/**
 * How much of a matching request CubeEgress records.
 *
 * `metadata` — the upstream default when a rule omits this — logs the request
 * line and outcome. `full` logs bodies too, which for an injected request means
 * the audit log becomes as sensitive as the credential; choose it deliberately.
 */
export const EGRESS_AUDIT_LEVELS = ['full', 'metadata', 'none'] as const
export const EgressAuditLevelSchema = z.enum(EGRESS_AUDIT_LEVELS)

/**
 * Methods a rule may name. Upstream takes free-form strings; this list is the
 * registered set, so a lowercase `get` or a typo fails here instead of silently
 * matching nothing upstream — a rule that matches nothing is invisible, and an
 * invisible *deny* rule is a hole.
 */
export const EgressMatchMethodSchema = z.enum([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
  'TRACE',
  'CONNECT',
])

/**
 * A hostname, IP address, or CIDR block, as `allowOut`/`denyOut` and the host
 * matchers spell them. `0.0.0.0/0` is the all-traffic sentinel; `*.example.com`
 * is accepted because upstream matches subdomains that way.
 *
 * The charset is the point: these strings are compared against the authority of
 * a real request, and one carrying whitespace or a control character would be a
 * rule that can never match — or, worse, a header CubeEgress writes out verbatim.
 */
export const EgressTargetSchema = z
  .string()
  .min(1)
  .max(253)
  .regex(
    /^[A-Za-z0-9*._:/-]+$/,
    'must be a hostname, IP address, or CIDR block — no spaces or control characters',
  )

/**
 * Rejects CR, LF, NUL and every other control character.
 *
 * Spelled as a code-point scan rather than a regular expression because these
 * values are written into HTTP requests by CubeEgress: a CRLF in a header value
 * is header injection, and a rule that reaches the proxy carrying one is a bug
 * this schema exists to stop. A scan states the bound in a form that cannot be
 * misread the way an escaped character class can.
 */
function isPrintable(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return false
  }
  return true
}

const noControlCharacters = (label: string) => ({
  message: `${label} must not contain control characters`,
})

/**
 * The length the fabric measures a secret in: UTF-8 bytes, not UTF-16 code
 * units. Upstream (Cube v0.7.1, #1606) rejects an inject secret over 2048
 * bytes at its own boundary — `== 2048` passes, `2049` does not — so this
 * bound must count bytes too, or a multibyte secret would sail past this
 * schema only to die upstream with an opaque error.
 */
const MAX_INJECT_SECRET_BYTES = 2048

/**
 * Hand-rolled rather than `new TextEncoder().encode().length` because this
 * package compiles with `types: []` — no DOM or Node globals are declared —
 * and because the arithmetic is short: ASCII 1 byte, two-byte forms 2, the
 * BMP remainder 3, surrogate pairs 4 (a lone surrogate encodes as U+FFFD,
 * 3 bytes, exactly as WHATWG's encoder would).
 */
function utf8ByteLength(value: string): number {
  let bytes = 0
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        index += 1
      } else bytes += 3
    } else bytes += 3
  }
  return bytes
}

/**
 * What a request must look like for a rule to apply. Every field is optional and
 * they are AND-ed; the values inside `method` are OR-ed. An empty match applies
 * to every request, which is how a catch-all deny is written.
 *
 * `host` and `sni` are compared case-insensitively upstream. They are not the
 * same field: `sni` is the name in the TLS handshake, `host` the authority in the
 * request — for HTTPS they usually agree, and a rule that pins both is stricter
 * than one that pins either.
 */
export const EgressMatchSchema = z
  .object({
    sni: EgressTargetSchema.optional().describe('TLS server name, e.g. api.openai.com'),
    host: EgressTargetSchema.optional().describe('Request authority, e.g. api.openai.com'),
    method: z
      .array(EgressMatchMethodSchema)
      .min(1)
      .max(9)
      .optional()
      .describe('Any one of these methods matches.'),
    /**
     * Request path. CubeAPI does not document whether this is compared as a
     * prefix or in full, so it is carried through as written rather than being
     * described here as something it may not be — pin a path only after checking
     * the behaviour against the sandbox you are protecting.
     */
    path: z.string().min(1).max(1024).refine(isPrintable, noControlCharacters('path')).optional(),
    port: z.number().int().min(1).max(65_535).optional(),
    scheme: z.enum(['http', 'https']).optional(),
  })
  .strict()
  /**
   * Upstream's rule, enforced here so the message names the field: a port pins
   * the `(host, port)` tuple CubeEgress intercepts, and without a scheme there is
   * nothing to intercept it as. Leaving both out keeps the default pair,
   * 80/http and 443/https.
   */
  .refine((match) => match.port === undefined || match.scheme !== undefined, {
    message: 'scheme is required when port is set',
    path: ['scheme'],
  })

/**
 * One credential CubeEgress adds to a matching request.
 *
 * The value is carried in `secret` and forwarded to the sandbox host's egress
 * proxy. It is never written into the guest, never returned by this API, and
 * never appears in a response body or an error message — see
 * `EgressInjectViewSchema` for what a reader gets instead.
 *
 * Upstream honours this only for an allowed request over HTTPS whose SNI/Host
 * matches, which is deliberate: injecting into cleartext HTTP would put the
 * credential on the wire in the clear.
 */
/**
 * One header CubeEgress adds to a matching request on the guest's behalf.
 *
 * What this buys, precisely: the credential is not in the sandbox. Verified
 * against a live guest — it appears in no environment variable and in no file, and
 * the guest never sees it in anything it wrote. That enforces the master-key
 * isolation rule at the network boundary rather than by convention.
 *
 * What it does not buy: secrecy from the guest. The header is added to a request
 * the guest itself makes, so a guest that points an allowed rule at an endpoint
 * which echoes request headers reads the value straight back. Injection controls
 * *where* a credential may travel, not whether the sender can learn it. Pin
 * `match.host`/`match.sni` at services that do not reflect headers, and treat the
 * credential as compromised if arbitrary guest code can reach one that does.
 */
export const EgressInjectSchema = z
  .object({
    /** Header to set. Replaces the guest's own value for that header if present. */
    header: z
      .string()
      .min(1)
      .max(128)
      .regex(
        /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/,
        'header must be a valid HTTP field name (RFC 9110 token)',
      ),
    secret: z
      .string()
      .min(1)
      .refine(isPrintable, noControlCharacters('secret'))
      .refine((secret) => utf8ByteLength(secret) <= MAX_INJECT_SECRET_BYTES, {
        message: `secret must be at most ${MAX_INJECT_SECRET_BYTES} bytes (UTF-8) — the size the egress fabric accepts`,
      })
      .describe('Credential value. Write-only: never returned by any endpoint.'),
    /**
     * How the secret is spelled in the header. `${SECRET}` is substituted;
     * everything else is literal, which is how `Authorization: Bearer …` and
     * `X-Api-Key: …` come from the same mechanism. Required to contain the
     * placeholder, because a format without it would set a constant header and
     * quietly drop the credential.
     */
    format: z
      .string()
      .min(1)
      .max(512)
      .refine(isPrintable, noControlCharacters('format'))
      .refine((format) => format.includes('${SECRET}'), {
        message: 'format must contain the ${SECRET} placeholder',
      })
      .optional()
      .describe('Defaults to "${SECRET}" upstream.'),
  })
  .strict()

export const EgressActionSchema = z
  .object({
    allow: z.boolean().describe('false rejects the request with 403 at the proxy.'),
    audit: EgressAuditLevelSchema.optional().describe('Defaults to "metadata" upstream.'),
    inject: z.array(EgressInjectSchema).min(1).max(8).optional(),
  })
  .strict()

/** Distinct header names, so nothing depends on which of two duplicates wins. */
function hasUniqueHeaders(inject: readonly { header: string }[]): boolean {
  const seen = new Set(inject.map((entry) => entry.header.toLowerCase()))
  return seen.size === inject.length
}

export const EgressRuleSchema = z
  .object({
    /** Appears in CubeEgress's audit log; make it say why the rule exists. */
    name: z.string().min(1).max(64).refine(isPrintable, noControlCharacters('name')),
    match: EgressMatchSchema.default({}),
    action: EgressActionSchema,
  })
  .strict()
  /**
   * Upstream ignores `inject` on a denying rule. Ignoring it here too would mean
   * a caller who mis-set `allow` believes a credential is configured when nothing
   * is; failing says so at the only moment anyone is looking.
   */
  .refine((rule) => rule.action.inject === undefined || rule.action.allow, {
    message: 'inject requires action.allow: true — upstream ignores it on a denying rule',
    path: ['action', 'inject'],
  })
  /**
   * A credential has to be addressed to somebody. Upstream would accept an
   * injecting rule with an empty match, and CubeEgress would then attach the key
   * to *every* request the sandbox makes — the guest could not read the secret,
   * but it could pick where it gets sent, which defeats the whole boundary.
   */
  .refine(
    (rule) =>
      rule.action.inject === undefined ||
      rule.match.host !== undefined ||
      rule.match.sni !== undefined,
    {
      message: 'inject requires match.host or match.sni, so the credential has one destination',
      path: ['match', 'host'],
    },
  )
  .refine((rule) => rule.action.inject === undefined || hasUniqueHeaders(rule.action.inject), {
    message: 'inject entries must name distinct headers',
    path: ['action', 'inject'],
  })

/**
 * The authority CubeProxy forwards to services running *inside* the sandbox.
 *
 * Ingress, not egress: it decides what a process listening on a sandbox port
 * sees in the `Host` header, which matters for frameworks that build absolute
 * URLs from it. `${PORT}` expands to the port that was requested; envd's own
 * traffic is exempt. Validated as a host or `host:port` authority — upstream
 * rejects anything else, and an IPv6 literal has to be bracketed.
 */
export const MaskRequestHostSchema = z
  .string()
  .min(1)
  .max(253)
  .refine(isPrintable, noControlCharacters('maskRequestHost'))
  .refine((value) => /^[A-Za-z0-9.:[\]-]+$/.test(value.replaceAll('${PORT}', '0')), {
    message:
      'maskRequestHost must be a host or host:port authority; ${PORT} is the only placeholder',
  })
  .describe('e.g. ${PORT}-my-app.example.com')

/**
 * The complete egress and ingress policy for one sandbox.
 *
 * Every field is optional and every field is *replaced*: this object is the whole
 * desired state, so a `PUT` that omits `rules` clears the rules rather than
 * leaving them alone. That is upstream's semantics, and it is the safer of the two
 * — a merge would make it impossible to remove a rule by describing the state you
 * want.
 *
 * The list fields accept hostnames, IP addresses and CIDR blocks. One upstream
 * interaction is reproduced here rather than left to CubeMaster: naming hosts in
 * `allowOut` does not close anything by itself, so an allow-list has to be paired
 * with a closed default. The exact predicate was measured against a live
 * CubeMaster — `allowInternetAccess: false`, or `0.0.0.0/0` in `denyOut`, and
 * nothing else will do; `allowPublicTraffic: false` does not satisfy it, because
 * that field governs inbound reachability. See the refinement below.
 *
 * Node-level policy (CubeSandbox v0.9.1+) sits above this object: an operator's
 * `common.global_egress_policy.deny_out` takes precedence over every sandbox
 * allow rule, L7 rule, and `common.operator_allow_out` entry, while
 * `common.operator_allow_out` and static resolver grants can add reachability
 * beyond this object except for destinations matched by the global denylist.
 * Domain learning trusts only configured/platform DNS resolvers; `/etc/hosts`
 * aliases never authorize `allowOut` or L7 rules. Treat this schema as the
 * sandbox's requested policy, not the node's complete effective policy.
 */
export const SandboxNetworkPolicySchema = z
  .object({
    allowInternetAccess: z
      .boolean()
      .optional()
      .describe('false is equivalent to denying 0.0.0.0/0.'),
    allowOut: z.array(EgressTargetSchema).max(256).optional().describe('Destination IP/CIDR or DNS-learned IP reachability. Shared destination IPs are not strict hostname isolation; use L7 rules for supported HTTP(S) identity checks. A node-level global denylist still overrides this list.'),
    denyOut: z.array(EgressTargetSchema).max(256).optional(),
    allowPublicTraffic: z
      .boolean()
      .optional()
      .describe('Whether the sandbox’s own exposed ports are reachable without a token.'),
    maskRequestHost: MaskRequestHostSchema.optional(),
    rules: z.array(EgressRuleSchema).max(64).optional(),
  })
  .strict()
  /** Duplicated names make the audit log ambiguous, which is its whole purpose. */
  .refine(
    (policy) =>
      policy.rules === undefined ||
      new Set(policy.rules.map((rule) => rule.name)).size === policy.rules.length,
    { message: 'rule names must be unique within a policy', path: ['rules'] },
  )
  /**
   * An allow-list needs a closed default, or it allows nothing new and blocks
   * nothing old.
   *
   * Reproduced from CubeMaster's own 400 — "When specifying allowed domains in
   * allow_out, you must disable public outbound traffic or include '0.0.0.0/0' in
   * deny_out to block all other traffic" — after confirming against a live
   * deployment which combinations it accepts. It rejects nothing upstream would
   * take; it just says so before the round trip, and with a message that names the
   * two fixes.
   */
  .refine(
    (policy) =>
      policy.allowOut === undefined ||
      policy.allowOut.length === 0 ||
      policy.allowInternetAccess === false ||
      (policy.denyOut ?? []).includes('0.0.0.0/0'),
    {
      message:
        'an allowOut list needs a closed default: set allowInternetAccess: false, or add 0.0.0.0/0 to denyOut',
      path: ['allowOut'],
    },
  )

// ── The read side ─────────────────────────────────────────────────────────

/**
 * An injection as a *reader* sees it: which header is set, and how the value is
 * shaped. The credential itself is absent, and there is no length, hash or
 * fingerprint standing in for it — any of those would turn a read-only endpoint
 * into an oracle for guessing the value.
 *
 * Presence of the entry is the confirmation that a secret is configured, since a
 * rule cannot carry an injection without one.
 */
export const EgressInjectViewSchema = z.object({
  header: z.string(),
  format: z.string().optional(),
})

export const EgressActionViewSchema = z.object({
  allow: z.boolean(),
  audit: EgressAuditLevelSchema.optional(),
  inject: z.array(EgressInjectViewSchema).optional(),
})

export const EgressRuleViewSchema = z.object({
  name: z.string(),
  match: EgressMatchSchema,
  action: EgressActionViewSchema,
})

export const SandboxNetworkPolicyViewSchema = z.object({
  allowInternetAccess: z.boolean().optional(),
  allowOut: z.array(z.string()).optional(),
  denyOut: z.array(z.string()).optional(),
  allowPublicTraffic: z.boolean().optional(),
  maskRequestHost: z.string().optional(),
  rules: z.array(EgressRuleViewSchema).optional(),
})

/**
 * What this control plane can say about a sandbox's network policy.
 *
 * CubeAPI has no read endpoint for it — `PUT` is the only method on
 * `/sandboxes/{id}/network` — so there is nothing authoritative to fetch. This is
 * the policy *this process last applied*, and `known` says so plainly: `false`
 * means no application is currently confirmed through this process. A failed
 * replacement can partially change the dataplane and invalidates that cache.
 * A restart, or a policy set by a different process, also leaves it unknown.
 *
 * The alternative — reporting an empty policy — would read as "egress is wide
 * open", and being wrong about that in either direction is worse than admitting
 * the gap. This view also cannot see node-level denylist/operator-allowlist
 * overrides (CubeSandbox v0.9.1+), which may further restrict or allow traffic
 * beyond the sandbox's stored policy.
 */
export const SandboxNetworkStateSchema = z.object({
  sandboxId: z.string(),
  /** False when this control plane cannot account for the sandbox's policy. */
  known: z.boolean(),
  /** ISO-8601, from this process's clock. Present only when `known`. */
  appliedAt: z.string().optional(),
  policy: SandboxNetworkPolicyViewSchema.optional(),
})
