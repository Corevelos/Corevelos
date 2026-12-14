/**
 * Sandbox exposure and traffic-token storage.
 *
 * Rows live in the shared Postgres schema (table `sandbox_exposure`), but the
 * two-lifecycles rule the key store follows still holds conceptually: exposure
 * state is its own concern and a ledger or key restore must not resurrect or
 * drop it. In Postgres the isolation is per-table under pg_dump, not per-file.
 *
 * Why durable at all: the upstream proxy mints the traffic token at sandbox
 * creation and never serves it again — not on any read, not on connect, not on
 * resume (verified against CubeAPI). The create
 * response is the single delivery, so if this process does not write it down,
 * the sandbox's own control plane can no longer reach its own envd lane after a
 * restart, and the customer can never retrieve it through `/preview-urls`.
 *
 * Unlike the key store, a secret *is* persisted here — that is the feature: the
 * token is not derivable, only deliverable, and this row is the delivery.
 *
 * One row per sandbox **this process created**. Absence of a row is meaningful
 * and load-bearing: it means the sandbox predates the feature or was created by
 * something else, and the only such sandboxes are ones created without the
 * restricted flag — i.e. public by construction. No row is never read as
 * "restricted with unknown token".
 *
 * The synchronous envd fetch-patch resolver reads ONLY the in-memory registry
 * (`sandboxEnvdAuth.ts`); the Postgres store is async, so it cannot sit on that
 * hot path. Instead the registry is hydrated from `all()` at app boot, which is
 * what keeps a restricted sandbox's lane working across a restart.
 */
import { z } from 'zod'
import { SandboxNetworkPolicyViewSchema } from '@corevelos/contract'
import type { Db } from '../db/pool.js'

export type SandboxExposure = 'public' | 'restricted'

const SandboxConfigurationSchema = z.object({
  ownerSub: z.string().min(1), organizationId: z.string().min(1).nullable(),
  projectId: z.string().min(1).nullable(), template: z.string().min(1), createdAt: z.string(),
  timeoutSeconds: z.number().int().refine((s) => s === -1 || s > 0).optional(),
  hardMaxLifetimeSeconds: z.number().int().positive().optional(),
  idleTimeoutSeconds: z.number().int().positive().optional(),
  pausedTtlSeconds: z.number().int().nonnegative().optional(),
  pausedAt: z.string().optional(),
  autoPause: z.boolean().optional(), autoResume: z.boolean().optional(),
  isBuilder: z.boolean().optional(),
  isTemplateBuilder: z.boolean().optional(),
  isVelos: z.boolean().optional(),
  isManagedDatabase: z.boolean().optional(),
  claimedFromWarmPool: z.boolean().optional(),
  metadata: z.record(z.string(), z.string()).optional(),
  network: z.object({ policy: SandboxNetworkPolicyViewSchema, appliedAt: z.string() }).optional(),
})
export type SandboxConfiguration = z.infer<typeof SandboxConfigurationSchema>


/** What `/preview-urls` and the detail route need to answer about a sandbox. */
export interface SandboxExposureRecord {
  sandboxId: string
  exposure: SandboxExposure
  /**
   * Present iff the sandbox was created restricted. Null for public rows — a
   * NULL here is the honest "no token exists", not "token unknown".
   */
  trafficToken: string | null
  createdAt: number
  configuration?: SandboxConfiguration
}

export interface UpsertExposureInput {
  sandboxId: string
  exposure: SandboxExposure
  trafficToken: string | null
  createdAt: number
  configuration?: SandboxConfiguration
}

export interface SandboxTokenStore {
  readonly kind: 'memory' | 'postgres'
  /** Records a sandbox this process created, replacing any stale row for the id. */
  upsert(input: UpsertExposureInput): Promise<void>
  setConfiguration(sandboxId: string, configuration: SandboxConfiguration): Promise<void>
  get(sandboxId: string): Promise<SandboxExposureRecord | null>
  /**
   * Every stored row — the boot-time source that hydrates the in-memory token
   * registry so the synchronous envd resolver survives a restart.
   */
  all(): Promise<SandboxExposureRecord[]>
  /** Drops the row at destroy — the token is void once the sandbox is gone. */
  delete(sandboxId: string): Promise<boolean>
  close(): Promise<void>
}

type Row = Record<string, unknown>

const str = (value: unknown): string => String(value)
const nullableStr = (value: unknown): string | null => (value === null ? null : String(value))
const num = (value: unknown): number => Number(value)

const toRecord = (row: Row): SandboxExposureRecord => ({
  sandboxId: str(row.sandbox_id),
  exposure: str(row.exposure) as SandboxExposure,
  trafficToken: nullableStr(row.traffic_token),
  createdAt: num(row.created_at),
  ...(SandboxConfigurationSchema.safeParse(row.configuration).success
    ? { configuration: SandboxConfigurationSchema.parse(row.configuration) } : {}),
})

/**
 * The Postgres adapter. The SQL that runs in a test schema is the SQL that runs
 * in production — the same discipline as the ledger and key stores.
 */
export class PgSandboxTokenStore implements SandboxTokenStore {
  readonly kind = 'postgres' as const
  private readonly db: Db

  constructor(options: { db: Db }) {
    this.db = options.db
  }

  async upsert(input: UpsertExposureInput): Promise<void> {
    await this.db.query(
      'INSERT INTO sandbox_exposure (sandbox_id, exposure, traffic_token, created_at, configuration) VALUES ($1, $2, $3, $4, $5) ' +
        'ON CONFLICT (sandbox_id) DO UPDATE SET exposure = EXCLUDED.exposure, traffic_token = EXCLUDED.traffic_token, configuration = COALESCE(EXCLUDED.configuration,sandbox_exposure.configuration)',
      [input.sandboxId, input.exposure, input.trafficToken, input.createdAt, input.configuration ? JSON.stringify(SandboxConfigurationSchema.parse(input.configuration)) : null],
    )
  }

  async setConfiguration(sandboxId: string, configuration: SandboxConfiguration): Promise<void> {
    await this.db.query('UPDATE sandbox_exposure SET configuration=$2 WHERE sandbox_id=$1',
      [sandboxId, JSON.stringify(SandboxConfigurationSchema.parse(configuration))])
  }

  async get(sandboxId: string): Promise<SandboxExposureRecord | null> {
    const result = await this.db.query('SELECT * FROM sandbox_exposure WHERE sandbox_id = $1', [
      sandboxId,
    ])
    const row = result.rows[0] as Row | undefined
    return row === undefined ? null : toRecord(row)
  }

  async all(): Promise<SandboxExposureRecord[]> {
    const result = await this.db.query('SELECT * FROM sandbox_exposure', [])
    return (result.rows as Row[]).map(toRecord)
  }

  async delete(sandboxId: string): Promise<boolean> {
    const result = await this.db.query('DELETE FROM sandbox_exposure WHERE sandbox_id = $1', [
      sandboxId,
    ])
    return (result.rowCount ?? 0) > 0
  }

  async close(): Promise<void> {}
}

/**
 * An in-process token store, the constructible-alone default for
 * `CubeSandboxService`. The wiring layer always injects the Postgres store; a
 * unit test that builds the service directly gets this so exposure state has
 * somewhere to live without a database. Nothing here survives the process.
 */
export class MemorySandboxTokenStore implements SandboxTokenStore {
  readonly kind = 'memory' as const
  private readonly rows = new Map<string, SandboxExposureRecord>()

  async upsert(input: UpsertExposureInput): Promise<void> {
    this.rows.set(input.sandboxId, {
      sandboxId: input.sandboxId,
      exposure: input.exposure,
      trafficToken: input.trafficToken,
      createdAt: input.createdAt,
      ...((input.configuration ?? this.rows.get(input.sandboxId)?.configuration) === undefined ? {} :
        { configuration: SandboxConfigurationSchema.parse(input.configuration ?? this.rows.get(input.sandboxId)?.configuration) }),
    })
  }

  async setConfiguration(sandboxId: string, configuration: SandboxConfiguration): Promise<void> {
    const row = this.rows.get(sandboxId)
    if (row) row.configuration = SandboxConfigurationSchema.parse(configuration)
  }

  async get(sandboxId: string): Promise<SandboxExposureRecord | null> {
    return this.rows.get(sandboxId) ?? null
  }

  async all(): Promise<SandboxExposureRecord[]> {
    return [...this.rows.values()]
  }

  async delete(sandboxId: string): Promise<boolean> {
    return this.rows.delete(sandboxId)
  }

  async close(): Promise<void> {}
}
