import type { Db, Queryable } from '../db/pool.js'
import { conflict } from '../errors.js'

export interface TemplateRecord {
  templateId: string
  source: 'platform' | 'user'
  createdBy?: 'user' | 'velos'
  ownerSub: string
  organizationId: string | null
  projectId: string | null
  createdAt: string
  updatedAt?: string
  image: string
  buildId: string
  captureSandboxId?: string
  name?: string
  alias: string | null
  published: boolean
}

export type TemplatePatch = Pick<Partial<TemplateRecord>, 'buildId' | 'alias' | 'published' | 'name'>

export interface TemplateStore {
  get(id: string): Promise<TemplateRecord | undefined>
  lookup?(reference: string, workspace: string): Promise<TemplateRecord[]>
  all(): Promise<TemplateRecord[]>
  insert(record: TemplateRecord, actorKeyId?: string): Promise<void>
  update(id: string, patch: TemplatePatch): Promise<void>
  delete(id: string): Promise<void>
  publishPlatform(record: TemplateRecord, configuredDefault: string): Promise<void>
}

const fromRow = (row: Record<string, unknown>): TemplateRecord => ({
  templateId: String(row.template_id),
  source: row.source as TemplateRecord['source'],
  createdBy: row.created_by === 'velos' ? 'velos' : 'user',
  ownerSub: row.owner_sub == null ? '' : String(row.owner_sub),
  organizationId: row.organization_id == null ? null : String(row.organization_id),
  projectId: row.project_id == null ? null : String(row.project_id),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at ?? row.created_at),
  image: String(row.image),
  buildId: String(row.build_id),
  ...(row.capture_sandbox_id == null ? {} : { captureSandboxId: String(row.capture_sandbox_id) }),
  ...(row.name == null ? {} : { name: String(row.name) }),
  alias: row.alias == null ? null : String(row.alias),
  published: row.published === true,
})

function isDuplicate(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '23505'
}

/** Accepts a transaction handle as well as the shared pool. */
export class PgTemplateStore implements TemplateStore {
  constructor(private readonly db: Queryable) {}

  async get(id: string): Promise<TemplateRecord | undefined> {
    const result = await this.db.query('SELECT * FROM template_registry WHERE template_id=$1', [id])
    return result.rows[0] ? fromRow(result.rows[0]) : undefined
  }

  async all(): Promise<TemplateRecord[]> {
    const result = await this.db.query('SELECT * FROM template_registry ORDER BY created_at DESC, template_id')
    return result.rows.map(fromRow)
  }

  async lookup(reference: string, workspace: string): Promise<TemplateRecord[]> {
    const result = await this.db.query(`SELECT * FROM template_registry WHERE template_id=$1 OR (
      alias=$1 AND (CASE WHEN source='platform' THEN 'platform' WHEN organization_id IS NOT NULL
        THEN 'org:'||organization_id ELSE 'user:'||owner_sub END)=ANY($2::text[]))
      ORDER BY created_at DESC,template_id`,[reference,['platform',workspace]])
    return result.rows.map(fromRow)
  }

  async insert(record: TemplateRecord, actorKeyId?: string): Promise<void> {
    try {
      await this.db.query(
        `INSERT INTO template_registry
          (template_id,source,owner_sub,organization_id,project_id,name,image,build_id,alias,published,created_at,created_by,capture_sandbox_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,
           CASE WHEN $2='user' AND (EXISTS (
             SELECT 1 FROM api_keys k WHERE k.key_id=$12 AND k.managed
               AND k.subject_id=$3 AND k.organization_id IS NOT DISTINCT FROM $4
               AND k.project_id IS NOT DISTINCT FROM $5
           ) OR EXISTS (
             SELECT 1 FROM velos_conversations c
             WHERE c.mcp_key_id=$12 AND c.owner_sub=$3
               AND c.organization_id IS NOT DISTINCT FROM $4
               AND (c.project_id IS NULL OR c.project_id IS NOT DISTINCT FROM $5)
           )) THEN 'velos' ELSE 'user' END,$13)`,
        [record.templateId, record.source, record.source === 'platform' ? null : record.ownerSub,
          record.organizationId, record.projectId, record.name ?? null, record.image,
          record.buildId, record.alias, record.published, record.createdAt, actorKeyId ?? null, record.captureSandboxId ?? null],
      )
    } catch (error) {
      if (isDuplicate(error)) throw conflict('Template ID or alias is already registered')
      throw error
    }
  }

  async update(id: string, patch: TemplatePatch): Promise<void> {
    const sets: string[] = []
    const values: unknown[] = [id]
    const columns = { buildId: 'build_id', alias: 'alias', published: 'published', name: 'name' } as const
    for (const key of Object.keys(columns) as Array<keyof typeof columns>) {
      if (patch[key] === undefined) continue
      values.push(patch[key])
      sets.push(`${columns[key]}=$${values.length}`)
    }
    if (!sets.length) return
    try {
      await this.db.query(`UPDATE template_registry SET ${sets.join(',')} WHERE template_id=$1`, values)
    } catch (error) {
      if (isDuplicate(error)) throw conflict('That alias is already used in this workspace')
      throw error
    }
  }

  async publishPlatform(record: TemplateRecord, configuredDefault: string): Promise<void> {
    const db = this.db as Db
    if (typeof db.withTransaction !== 'function') throw new Error('Platform publication requires a transaction-capable database')
    await db.withTransaction(async tx => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':corevelos-template-publication', 0))")
      const store = new PgTemplateStore(tx)
      const existing = await store.get(record.templateId)
      if (existing?.source === 'user') throw conflict('A private template cannot be promoted')
      if (record.alias) {
        const previous = (await tx.query("SELECT template_id FROM template_registry WHERE source='platform' AND alias=$1 AND template_id<>$2", [record.alias, record.templateId])).rows
        if (previous.some(row => row.template_id === configuredDefault)) throw conflict('Update the configured default before moving its platform alias')
        await tx.query("UPDATE template_registry SET published=false,alias=NULL WHERE source='platform' AND alias=$1 AND template_id<>$2", [record.alias, record.templateId])
      }
      if (existing) await store.update(record.templateId, { name: record.name, alias: record.alias, published: record.published, buildId: record.buildId })
      else await store.insert(record)
    })
  }

  async delete(id: string): Promise<void> {
    await this.db.query('DELETE FROM template_registry WHERE template_id=$1', [id])
  }
}

function namespace(record: TemplateRecord): string {
  return record.source === 'platform' ? 'platform'
    : record.organizationId !== null ? `org:${record.organizationId}` : `user:${record.ownerSub}`
}

export class MemoryTemplateStore implements TemplateStore {
  private readonly records = new Map<string, TemplateRecord>()

  private assertAvailable(record: TemplateRecord): void {
    if (record.alias && [...this.records.values()].some(other =>
      other.templateId !== record.templateId && namespace(other) === namespace(record) && other.alias === record.alias,
    )) throw conflict('That alias is already used in this workspace')
  }

  async get(id: string): Promise<TemplateRecord | undefined> {
    const record = this.records.get(id)
    return record ? { ...record } : undefined
  }

  async all(): Promise<TemplateRecord[]> {
    return [...this.records.values()].map(record => ({ ...record }))
  }

  async insert(record: TemplateRecord): Promise<void> {
    if (this.records.has(record.templateId)) throw conflict('Template already registered')
    this.assertAvailable(record)
    this.records.set(record.templateId, { ...record, updatedAt: record.updatedAt ?? record.createdAt })
  }

  async update(id: string, patch: TemplatePatch): Promise<void> {
    const record = this.records.get(id)
    if (!record) return
    const updated = { ...record }
    for (const key of Object.keys(patch) as Array<keyof TemplatePatch>) {
      if (patch[key] !== undefined) Object.assign(updated, { [key]: patch[key] })
    }
    this.assertAvailable(updated)
    if (Object.keys(patch).some(key => record[key as keyof TemplatePatch] !== updated[key as keyof TemplatePatch])) updated.updatedAt = new Date().toISOString()
    this.records.set(id, updated)
  }

  async publishPlatform(record: TemplateRecord, configuredDefault: string): Promise<void> {
    if (this.records.get(record.templateId)?.source === 'user') throw conflict('A private template cannot be promoted')
    const previous = [...this.records.values()].filter(other => record.alias && other.source === 'platform' && other.alias === record.alias && other.templateId !== record.templateId)
    if (previous.some(other => other.templateId === configuredDefault)) throw conflict('Update the configured default before moving its platform alias')
    for (const other of previous) this.records.set(other.templateId, { ...other, published: false, alias: null, updatedAt: new Date().toISOString() })
    const current = this.records.get(record.templateId)
    if (current) await this.update(record.templateId, { name: record.name, alias: record.alias, published: record.published, buildId: record.buildId })
    else await this.insert(record)
  }

  async delete(id: string): Promise<void> {
    this.records.delete(id)
  }
}
