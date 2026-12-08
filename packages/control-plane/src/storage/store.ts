import type { Queryable } from '../db/pool.js'

export interface VolumeRecord {
  volumeId: string
  name: string
  ownerSub: string
  organizationId: string | null
  projectId: string | null
  createdAt: string
  driver?: string
}
export interface SnapshotRecord {
  snapshotId: string
  ownerSub: string
  organizationId: string | null
  projectId: string | null
  sandboxId: string
  createdAt: string
}
type Records = { volume: VolumeRecord; snapshot: SnapshotRecord }
type Kind = keyof Records
export interface StorageResourceStore {
  get<K extends Kind>(kind: K, id: string): Promise<Records[K] | undefined>
  all<K extends Kind>(kind: K): Promise<Records[K][]>
  insert<K extends Kind>(kind: K, id: string, record: Records[K]): Promise<void>
  delete(kind: Kind, id: string): Promise<void>
}

/** Reads the authoritative registry on every request, including across replicas. */
export class PgStorageResourceStore implements StorageResourceStore {
  constructor(private readonly db: Queryable) {}
  async get<K extends Kind>(kind: K, id: string): Promise<Records[K] | undefined> {
    const result = await this.db.query('SELECT record FROM storage_resource_registry WHERE kind=$1 AND resource_id=$2', [kind, id])
    return result.rows[0]?.record as Records[K] | undefined
  }
  async all<K extends Kind>(kind: K): Promise<Records[K][]> {
    const result = await this.db.query('SELECT record FROM storage_resource_registry WHERE kind=$1 ORDER BY resource_id', [kind])
    return result.rows.map(row => row.record as Records[K])
  }
  async insert<K extends Kind>(kind: K, id: string, record: Records[K]): Promise<void> {
    await this.db.query('INSERT INTO storage_resource_registry(kind,resource_id,record) VALUES($1,$2,$3::jsonb)', [kind, id, JSON.stringify(record)])
  }
  async delete(kind: Kind, id: string): Promise<void> {
    await this.db.query('DELETE FROM storage_resource_registry WHERE kind=$1 AND resource_id=$2', [kind, id])
  }
}

export class MemoryStorageResourceStore implements StorageResourceStore {
  private readonly rows = new Map<string, Records[Kind]>()
  async get<K extends Kind>(kind: K, id: string): Promise<Records[K] | undefined> {
    return structuredClone(this.rows.get(`${kind}:${id}`)) as Records[K] | undefined
  }
  async all<K extends Kind>(kind: K): Promise<Records[K][]> {
    return [...this.rows.entries()].filter(([key]) => key.startsWith(`${kind}:`)).map(([, row]) => structuredClone(row) as Records[K])
  }
  async insert<K extends Kind>(kind: K, id: string, record: Records[K]): Promise<void> {
    const key = `${kind}:${id}`
    if (this.rows.has(key)) throw new Error('Storage resource already registered')
    this.rows.set(key, structuredClone(record))
  }
  async delete(kind: Kind, id: string): Promise<void> { this.rows.delete(`${kind}:${id}`) }
}
