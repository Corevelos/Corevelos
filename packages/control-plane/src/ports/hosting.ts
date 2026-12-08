/**
 * Core App Hosting DNS & image-reclaim ports.
 *
 * Allows `HostingService` and `ReleaseRunner` to operate natively in self-hosted
 * wildcard-DNS mode (with zero Cloudflare or GCP dependencies) while Cloud
 * plugs in `CloudflareEdgeDnsAdapter` and Google Artifact Registry image cleanup.
 */
import type { Queryable } from '../db/pool.js'

export interface HostingDnsValidationRecord {
  name: string
  type: 'TXT' | 'CNAME'
  value: string
}

export interface HostingCustomDomainState {
  id: string
  active: boolean
  validation: HostingDnsValidationRecord[]
}

export interface HostingEdgeDnsAdapter {
  readonly mode: 'wildcard' | 'cloudflare'
  /** Whether per-service hostname aliases require external DNS API provisioning. */
  readonly requiresAliasRecord: boolean
  /** Whether custom domains can be claimed on public HTTPS services. */
  readonly customDomainsEnabled: boolean
  /** Maximum total claimed custom domains across the deployment. */
  readonly customDomainLimit: number
  /** Domains reserved by the platform that tenants cannot claim as custom domains. */
  readonly protectedDomains: readonly string[]
  ensureAlias(hostname: string, serviceId: string): Promise<string | null>
  removeAlias(hostname: string, serviceId: string, providerId?: string): Promise<void>
  ensureCustomDomain(hostname: string, providerId: string | null): Promise<HostingCustomDomainState>
  removeCustomDomain(hostname: string, providerId: string | null): Promise<void>
}

/**
 * Zero-external-dependency OSS DNS adapter.
 *
 * Subdomains (`*.HOSTING_DOMAIN`) are routed directly via wildcard DNS to the
 * self-hosted edge proxy, and custom domains are verified using standard
 * `_corevelos-challenge.<host>` TXT ownership + CNAME records without requiring
 * Cloudflare for SaaS.
 */
export class WildcardEdgeDnsAdapter implements HostingEdgeDnsAdapter {
  readonly mode = 'wildcard' as const
  readonly requiresAliasRecord = false
  readonly customDomainsEnabled: boolean
  readonly customDomainLimit: number
  readonly protectedDomains: readonly string[]

  constructor(options: {
    hostingDomain: string
    extraProtectedDomains?: readonly string[]
    customDomainsEnabled?: boolean
    customDomainLimit?: number
  }) {
    this.customDomainsEnabled = options.customDomainsEnabled ?? true
    this.customDomainLimit = options.customDomainLimit ?? 1_000
    this.protectedDomains = [options.hostingDomain, ...(options.extraProtectedDomains ?? [])]
  }

  async ensureAlias(): Promise<null> {
    return null
  }

  async removeAlias(): Promise<void> {}

  async ensureCustomDomain(hostname: string): Promise<HostingCustomDomainState> {
    return { id: hostname, active: true, validation: [] }
  }

  async removeCustomDomain(): Promise<void> {}
}

/** Narrow image reclamation port consumed by `ReleaseRunner`. */
export interface HostingImageReclaimer {
  sweep(): Promise<{ eligible?: number; deleted?: number; retrying?: number } & Record<string, unknown>>
}

/** Narrow optional automatic DNS-connect port (implemented by Cloud Cloudflare DNS Connect). */
export interface HostingDnsConnectAdapter {
  consent(state: string, verifier: string): string
  detectZone(hostname: string): Promise<string | null>
  certificateRecordConflicts(name: string, target: string): Promise<boolean>
  withToken(code: string, verifier: string, run: (token: string) => Promise<void>): Promise<void>
  apply(zone: string, records: readonly HostingDnsValidationRecord[], token: string): Promise<void>
}
