import { stripTrailingSlashes } from '../text-normalize.js'
/**
 * Native CubeOps node-inventory client.
 *
 * One route, one verb: `GET /internal/v1/nodes`. CubeOps owns node management
 * for the cluster (it is what `cubeopscli` and the operations WebUI talk to),
 * and this read is the fleet-visibility surface's whole upstream dependency —
 * no placement, no isolation, no deletion, because CubeMaster owns placement
 * and CubeOps' own CLI/WebUI own the admin verbs, with the guardrails
 * (node deletion demands isolated-and-empty) that a write-through here would
 * bypass.
 *
 * Deliberately unauthenticated, and deliberately carrying no credential of
 * ours: `/internal/v1/nodes` is a loopback-trusted internal route — the
 * CubeOps daemon trusts the caller because it can only be reached from the
 * host it runs on. (The public `/api/v1/nodes` needs a CubeOps-internal
 * credential this control plane has no business holding.) Sending a key here
 * would not authorise anything; it would put the CubeAPI key on a socket to a
 * different daemon for no reason. So the client sends no `authorization`
 * header at all, and binds by default to `127.0.0.1:3010`.
 *
 * Field names below mirror the upstream Go models exactly (`InstanceID`,
 * `MemMBTotal`, `MetricUpdateAt`) so the mapping to the wire contract lives in
 * one place — the route. Optional fields are optional here too: the node
 * inventory is one Cube minor version old upstream, and a field it grows or
 * drops must not take the fleet page down with it.
 */
import { AppError } from '../errors.js'
import { USER_AGENT } from '../version.js'

export interface CubeOpsClientOptions {
  baseUrl: string
  requestTimeoutMs: number
}

/** One node as CubeOps' `/internal/v1/nodes` reports it — upstream spelling. */
export interface CubeOpsNodeRecord {
  InstanceID: string
  IP: string
  uuid?: string
  CpuTotal?: number
  MemMBTotal?: number
  ClusterLabel?: string
  OssClusterLabel?: string
  InstanceType?: string
  HostStatus?: string
  MaxMvmLimit?: number
  QuotaCpu?: number
  QuotaMem?: number
  QuotaCpuUsage?: number
  QuotaMemUsage?: number
  CpuUtil?: number
  MemUsage?: number
  SystemDiskSize?: number
  DataDiskSize?: number
  mvm_num?: number
  MetaDataUpdateAt?: string
  ReportedReady?: boolean
  Healthy?: boolean
  DataDiskUsagePer?: number
  StorageDiskUsagePer?: number
  SysDiskUsagePer?: number
  MetricUpdateAt?: string
  NodeLabels?: Record<string, string>
  SchedulingDisabled?: boolean
  LocalTemplates?: string[]
  Versions?: { component: string; version: string; commit?: string; build_time?: string; source?: string }[]
  HostFacts?: {
    cpu_vendor?: string
    cpu_model?: string
    host_kernel_release?: string
    cpu_count?: number
    mem_total_mb?: number
    cpu_overcommit_factor?: number
    mem_overcommit_factor?: number
  }
}

export class CubeOpsClient {
  private readonly baseUrl: string
  private readonly requestTimeoutMs: number

  constructor(options: CubeOpsClientOptions) {
    // Strip a trailing slash so the path join never produces `//internal`.
    this.baseUrl = stripTrailingSlashes(options.baseUrl)
    this.requestTimeoutMs = options.requestTimeoutMs
  }

  /** The node inventory. An empty array is a valid answer — so is one ghost. */
  async listNodes(): Promise<CubeOpsNodeRecord[]> {
    let response: Response
    try {
      response = await fetch(`${this.baseUrl}/internal/v1/nodes`, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          // No `authorization` — see the module header. The user agent stays,
          // so CubeOps' own access log can say who kept asking.
          'user-agent': USER_AGENT,
        },
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      })
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new AppError(504, 'request_timeout', 'CubeOps did not answer the node inventory in time.', {
          cause: error,
        })
      }
      throw new AppError(502, 'upstream_error', 'CubeOps is unreachable — the fleet page cannot see the nodes.', {
        cause: error,
      })
    }

    const text = await response.text().catch(() => '')
    if (response.status !== 200) {
      // The status text, not the body: an internal route's error body is
      // upstream's to shape, and quoting it wholesale has misfired before
      // (CubeAPI echoes requests, which carry credentials).
      throw new AppError(
        502,
        'upstream_error',
        `CubeOps answered ${response.status} on the node inventory (${response.statusText}).`,
      )
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new AppError(502, 'upstream_error', 'CubeOps returned malformed JSON for the node inventory.', {
        cause: error,
      })
    }
    if (!Array.isArray(parsed)) {
      throw new AppError(502, 'upstream_error', 'CubeOps returned a non-array node inventory.')
    }
    return parsed as CubeOpsNodeRecord[]
  }
}
