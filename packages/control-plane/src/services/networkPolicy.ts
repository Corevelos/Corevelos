/**
 * Translation and redaction for Layer-7 egress policies.
 *
 * Three jobs, all small, all in one place because they have to agree:
 *
 * 1. **To the wire.** `toUpstreamNetworkRequest` produces the exact body
 *    `PUT /sandboxes/{id}/network` accepts. CubeAPI rejects unknown fields, and
 *    under full-replacement semantics a field it silently ignored would clear a
 *    policy dimension the caller was setting — so the mapping is written out key
 *    by key rather than spread from the parsed body.
 * 2. **To the reader.** `toPolicyView` strips every `inject.secret`. The result is
 *    the only form of a policy that may be returned, logged, or cached.
 * 3. **Out of upstream text.** `collectPolicySecrets` lists the literal credential
 *    values in a policy so `CubeApiClient` can scrub them from an error body. A
 *    400 from CubeMaster can quote the request that caused it, and that request
 *    contains the secret.
 *
 * There is no secret store upstream: `EgressRuleInject.secret` is the credential
 * itself, sent as a string. This process is therefore the last place it exists in
 * the clear, and it must not survive the request that carried it.
 */
import { isDeepStrictEqual } from 'node:util'
import { AppError, conflict } from '../errors.js'
import type {
  SandboxNetworkPolicy,
  SandboxNetworkPolicyView,
  EgressRuleView,
} from '@corevelos/contract'

/** The body of `PUT /sandboxes/{sandboxID}/network`, as CubeAPI defines it. */
export interface UpstreamNetworkRequest {
  allowInternetAccess?: boolean
  allowOut?: string[]
  denyOut?: string[]
  allowPublicTraffic?: boolean
  maskRequestHost?: string
  rules?: UpstreamEgressRule[]
}

interface UpstreamEgressRule {
  name: string
  match: {
    sni?: string
    host?: string
    method?: string[]
    path?: string
    port?: number
    scheme?: string
  }
  action: {
    allow: boolean
    audit?: string
    inject?: { header: string; secret: string; format?: string }[]
  }
}

/**
 * Whether the policy asks for anything at all.
 *
 * An all-empty policy is legal input and means "clear everything", which is a
 * real intent for `PUT`. At create time it is not: it would cost an extra
 * upstream call to install the absence of a policy the sandbox already lacks.
 */
export function isEmptyPolicy(policy: SandboxNetworkPolicy): boolean {
  return Object.values(policy).every((value) => value === undefined)
}

export function toUpstreamNetworkRequest(policy: SandboxNetworkPolicy): UpstreamNetworkRequest {
  const body: UpstreamNetworkRequest = {}
  if (policy.allowInternetAccess !== undefined) body.allowInternetAccess = policy.allowInternetAccess
  if (policy.allowOut !== undefined) body.allowOut = [...policy.allowOut]
  if (policy.denyOut !== undefined) body.denyOut = [...policy.denyOut]
  if (policy.allowPublicTraffic !== undefined) body.allowPublicTraffic = policy.allowPublicTraffic
  if (policy.maskRequestHost !== undefined) body.maskRequestHost = policy.maskRequestHost
  if (policy.rules !== undefined) {
    body.rules = policy.rules.map((rule) => {
      const match: UpstreamEgressRule['match'] = {}
      if (rule.match.sni !== undefined) match.sni = rule.match.sni
      if (rule.match.host !== undefined) match.host = rule.match.host
      if (rule.match.method !== undefined) match.method = [...rule.match.method]
      if (rule.match.path !== undefined) match.path = rule.match.path
      if (rule.match.port !== undefined) match.port = rule.match.port
      if (rule.match.scheme !== undefined) match.scheme = rule.match.scheme

      const action: UpstreamEgressRule['action'] = { allow: rule.action.allow }
      if (rule.action.audit !== undefined) action.audit = rule.action.audit
      if (rule.action.inject !== undefined) {
        action.inject = rule.action.inject.map((entry) => ({
          header: entry.header,
          secret: entry.secret,
          ...(entry.format === undefined ? {} : { format: entry.format }),
        }))
      }
      return { name: rule.name, match, action }
    })
  }
  return body
}

/** The same policy with every credential removed. Safe to return, log and keep. */
export function toPolicyView(policy: SandboxNetworkPolicy): SandboxNetworkPolicyView {
  const view: SandboxNetworkPolicyView = {}
  if (policy.allowInternetAccess !== undefined) view.allowInternetAccess = policy.allowInternetAccess
  if (policy.allowOut !== undefined) view.allowOut = [...policy.allowOut]
  if (policy.denyOut !== undefined) view.denyOut = [...policy.denyOut]
  if (policy.allowPublicTraffic !== undefined) view.allowPublicTraffic = policy.allowPublicTraffic
  if (policy.maskRequestHost !== undefined) view.maskRequestHost = policy.maskRequestHost
  if (policy.rules !== undefined) {
    view.rules = policy.rules.map((rule): EgressRuleView => {
      const action: EgressRuleView['action'] = { allow: rule.action.allow }
      if (rule.action.audit !== undefined) action.audit = rule.action.audit
      if (rule.action.inject !== undefined) {
        action.inject = rule.action.inject.map((entry) => ({
          header: entry.header,
          ...(entry.format === undefined ? {} : { format: entry.format }),
        }))
      }
      return { name: rule.name, match: { ...rule.match }, action }
    })
  }
  return view
}

/**
 * The literal credential values in a policy, longest first.
 *
 * Longest first so that scrubbing a value that contains another — a bearer token
 * and its own prefix, say — does not leave the shorter one's tail behind.
 */
export function collectPolicySecrets(policy: SandboxNetworkPolicy): string[] {
  const secrets = new Set<string>()
  for (const rule of policy.rules ?? []) {
    for (const entry of rule.action.inject ?? []) {
      if (entry.secret.length > 0) secrets.add(entry.secret)
    }
  }
  return [...secrets].sort((a, b) => b.length - a.length)
}

function withoutInjectedSecrets(rule: unknown): unknown {
  const copy = structuredClone(rule)
  if (copy && typeof copy === 'object' && 'action' in copy) {
    const action = copy.action
    if (action && typeof action === 'object' && 'inject' in action && Array.isArray(action.inject)) {
      for (const entry of action.inject) if (entry && typeof entry === 'object') delete entry.secret
    }
  }
  return copy
}

/** Cube appends template grants after request rules. Never allow wider inheritance. */
export function assertSafeTemplateNetworkMerge(createRequest: Record<string, unknown> | null | undefined, policy: SandboxNetworkPolicy): void {
  if (isEmptyPolicy(policy)) return
  if (createRequest == null) throw new AppError(503, 'network_policy_unconfirmed', 'The native template does not expose enough network metadata to enforce this policy before boot.')
  const desired = toUpstreamNetworkRequest(policy)
  for (const [key, value] of Object.entries(createRequest)) {
    if (!key.toLowerCase().includes('network') || key === 'network_type' || key === 'networkType') continue
    if (!['cube_network_config', 'cubeNetworkConfig'].includes(key) || value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw conflict('This template has an unrecognized network configuration; its pre-boot policy cannot be verified.')
    }
    const config = value as Record<string, unknown>
    const allow = config.allow_out ?? config.allowOut ?? []
    const rules = config.rules ?? []
    // An identical request match/action shadows the later template rule. Its
    // credential may be fresh; every other field, including inject metadata,
    // must match so the old credential can never become a fallback.
    if (!Array.isArray(allow) || !Array.isArray(rules) || allow.some(target => typeof target !== 'string' || !desired.allowOut?.includes(target)) || rules.some(rule => !desired.rules?.some(wanted => isDeepStrictEqual(withoutInjectedSecrets(rule), withoutInjectedSecrets(wanted))))) {
      throw conflict('This template contains inherited network grants outside the requested policy. Use a template without those grants before creating a restricted sandbox.')
    }
    const known = new Set(['allow_internet_access', 'allowInternetAccess', 'allow_out', 'allowOut', 'deny_out', 'denyOut', 'rules', 'allowPublicTraffic', 'allow_public_traffic', 'maskRequestHost', 'mask_request_host'])
    if (Object.keys(config).some(field => !known.has(field))) throw conflict('This template uses network fields whose pre-boot merge cannot be verified.')
  }
}
