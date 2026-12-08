import { randomUUID } from 'node:crypto'
import { HostedEnvironmentPatchSchema, type HostedEnvironment, type HostedEnvironmentPatch } from '@corevelos/contract'
import type { Db, Queryable } from '../db/pool.js'
import { AppError, badRequest, conflict, notFound } from '../errors.js'
import { VelosCipher } from '../velos/crypto.js'
import type { HostingConfig } from './config.js'

export type HostedEnvironmentEntry = { name: string, kind: 'variable' | 'secret', value: string }
type Entry = HostedEnvironmentEntry
type RevisionRow = {
  id: string, key_id: string, manifest: Omit<Entry, 'value'>[],
  iv: Buffer | null, auth_tag: Buffer | null, ciphertext: Buffer | null,
  created_at: Date, revoked_at: Date | null,
}

const revisionDto = (row: RevisionRow) => ({
  id: row.id, entries: row.manifest, createdAt: row.created_at.toISOString(), revokedAt: row.revoked_at?.toISOString() ?? null,
})
const latest = (db: Queryable, serviceId: string) => db.query<RevisionRow>(`
  SELECT * FROM hosted_environment_revisions WHERE service_id=$1 ORDER BY sequence DESC LIMIT 1`, [serviceId])
const contextFor = (serviceId: string, id: string) => JSON.stringify(['hosted-environment-v1', serviceId, id])

export function parseEnvironmentImport(text: string, kind: Entry['kind']): HostedEnvironmentPatch['changes'] {
  const input = text.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n')
  const assignment = /[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*/y
  const ignored = /[ \t]*(?:#[^\n]*)?(?:\n|$)/y
  const valuePatterns: Record<string, RegExp> = { '"': /"(?:\\[\s\S]|[^"\\])*"/y, "'": /'[^']*'/y, '`': /`[^`]*`/y }
  const plainValue = /[^\n#]*/y
  const escapes: Record<string, string> = { n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\' }
  const result: HostedEnvironmentPatch['changes'] = []
  let cursor = 0
  while (cursor < input.length) {
    assignment.lastIndex = ignored.lastIndex = cursor
    const skip = ignored.exec(input)
    if (skip?.[0]) { cursor = ignored.lastIndex; continue }
    const match = assignment.exec(input)
    if (!match) throw badRequest('The .env input contains an invalid assignment.')
    const name = match[1]!
    const quote = input[assignment.lastIndex] ?? ''
    const quoted = valuePatterns[quote]
    const pattern = quoted ?? plainValue
    pattern.lastIndex = assignment.lastIndex
    const token = pattern.exec(input)?.[0]
    if (token === undefined) throw badRequest('The .env input contains an unclosed quoted value.')
    ignored.lastIndex = pattern.lastIndex
    if (!ignored.exec(input)) throw badRequest('The .env input contains unexpected text after a value.')
    const raw = quoted ? token.slice(1, -1) : token.trim()
    const value = quote === '"' ? raw.replace(/\\([nrt"\\])/g, (_match, code: string) => escapes[code]!) : raw
    result.push({ op: 'set', name, kind, value })
    if (result.length > 128) throw badRequest('A service can have at most 128 environment entries.')
    cursor = ignored.lastIndex
  }
  const validated = HostedEnvironmentPatchSchema.safeParse({ baseRevision: null, changes: result })
  if (!validated.success) throw badRequest(validated.error.issues[0]?.message ?? 'Check the .env input.')
  return validated.data.changes
}

export class HostedEnvironmentStore {
  private readonly keys: Map<string, VelosCipher>
  private readonly activeKey: string | undefined

  constructor(private readonly db: Db, keyRing: HostingConfig['HOSTING_ENV_KEY_RING']) {
    this.keys = new Map(keyRing?.map(entry => [entry.id, new VelosCipher(entry.key)]))
    this.activeKey = keyRing?.[0]?.id
  }

  get available() { return this.activeKey !== undefined }

  private open(serviceId: string, row: RevisionRow): Entry[] {
    if (row.revoked_at) throw conflict('This environment revision has been revoked.')
    const key = this.keys.get(row.key_id)
    if (!key || !row.iv || !row.auth_tag || !row.ciphertext) {
      throw new AppError(503, 'upstream_unavailable', 'The environment encryption key is unavailable.')
    }
    try {
      return JSON.parse(key.open({ iv: row.iv, authTag: row.auth_tag, ciphertext: row.ciphertext }, contextFor(serviceId, row.id))) as Entry[]
    } catch {
      throw new AppError(503, 'upstream_unavailable', 'The environment revision could not be opened.')
    }
  }

  private async read(db: Queryable, serviceId: string): Promise<HostedEnvironment> {
    const { rows: [draft] } = await latest(db, serviceId)
    const { rows: [active] } = await db.query<{ id: string, environment_revision_id: string | null }>(`
      SELECT id,environment_revision_id FROM hosted_releases WHERE service_id=$1 AND status='active'`, [serviceId])
    return { draftRevision: draft?.id ?? null, activeRevision: active?.environment_revision_id ?? null,
      latestRevoked: !!draft?.revoked_at, activeReleaseId: active?.id ?? null,
      entries: draft && !draft.revoked_at ? this.open(serviceId, draft).map(entry => entry.kind === 'secret'
        ? { name: entry.name, kind: 'secret' } : { name: entry.name, kind: 'variable', value: entry.value }) : [],
    }
  }

  get(serviceId: string) { return this.read(this.db, serviceId) }

  async patch(serviceId: string, patch: HostedEnvironmentPatch) {
    const keyId = this.activeKey
    if (!keyId) throw conflict('Hosted environment management is disabled.')
    return this.db.withTransaction(async tx => {
      const { rowCount } = await tx.query(`SELECT s.id FROM hosted_services s JOIN projects p ON p.id=s.project_id
        WHERE s.id=$1 AND s.deleted_at IS NULL AND p.archived_at IS NULL FOR UPDATE OF s`, [serviceId])
      if (!rowCount) throw notFound('Hosted service not found.')
      const { rows: [base] } = await latest(tx, serviceId)
      if ((base?.id ?? null) !== patch.baseRevision) throw conflict('The environment draft changed. Reload before saving.')
      const original = base && !base.revoked_at ? this.open(serviceId, base) : []
      const entries = new Map(original.map(entry => [entry.name, entry]))
      for (const change of patch.changes) {
        if (change.op === 'remove') entries.delete(change.name)
        else entries.set(change.name, { name: change.name, kind: change.kind, value: change.value })
      }
      const values = [...entries.values()].sort((a, b) => a.name.localeCompare(b.name, 'en'))
      const size = values.reduce((sum, entry) => sum + Buffer.byteLength(entry.name) + Buffer.byteLength(entry.value) + 2, 0)
      if (values.length > 128 || size > 65_536) throw badRequest('The environment is limited to 128 entries and 64 KiB.')
      await this.write(tx, serviceId, values)
      await tx.query(`DELETE FROM hosted_environment_revisions v WHERE v.service_id=$1 AND v.id IN (
        SELECT id FROM hosted_environment_revisions WHERE service_id=$1 ORDER BY sequence DESC OFFSET 50)
        AND NOT EXISTS (SELECT 1 FROM hosted_releases r WHERE r.environment_revision_id=v.id)`, [serviceId])
      return this.read(tx, serviceId)
    })
  }

  async write(tx: Queryable, serviceId: string, values: Entry[]) {
    const keyId = this.activeKey
    if (!keyId) throw conflict('Hosted environment management is disabled.')
    const id = randomUUID()
    const sealed = this.keys.get(keyId)!.seal(JSON.stringify(values), contextFor(serviceId, id))
    await tx.query(`INSERT INTO hosted_environment_revisions(service_id,id,key_id,manifest,iv,auth_tag,ciphertext)
      VALUES($1,$2,$3,$4::jsonb,$5,$6,$7)`, [serviceId,id,keyId,JSON.stringify(values.map(({ name, kind }) => ({ name, kind }))),
      sealed.iv,sealed.authTag,sealed.ciphertext])
  }

  async list(serviceId: string, before?: string) {
    const { rows } = await this.db.query<RevisionRow>(`
      SELECT id,manifest,created_at,revoked_at FROM hosted_environment_revisions v WHERE service_id=$1 AND ($2::uuid IS NULL OR sequence <
        (SELECT sequence FROM hosted_environment_revisions b WHERE b.service_id=$1 AND b.id=$2)) ORDER BY sequence DESC LIMIT 51`,
    [serviceId,before ?? null])
    const page = rows.slice(0, 50)
    return { revisions: page.map(revisionDto), nextCursor: rows.length > 50 ? page.at(-1)!.id : null }
  }

  async revoke(serviceId: string, id: string) {
    await this.db.withTransaction(async tx => {
      await tx.query('SELECT id FROM hosted_services WHERE id=$1 FOR UPDATE', [serviceId])
      const { rowCount } = await tx.query('SELECT 1 FROM hosted_environment_revisions WHERE id=$1 AND service_id=$2', [id,serviceId])
      if (!rowCount) throw notFound('Environment revision not found.')
      await this.revokeMatching(tx, serviceId, id, false)
    })
  }

  async revokeOlder(serviceId: string, keepRevision: string) {
    return this.db.withTransaction(async tx => {
      await tx.query('SELECT id FROM hosted_services WHERE id=$1 AND deleted_at IS NULL FOR UPDATE', [serviceId])
      const { rows: [draft] } = await latest(tx, serviceId)
      const { rowCount } = await tx.query(`SELECT 1 FROM hosted_releases
        WHERE service_id=$1 AND status='active' AND environment_revision_id=$2`, [serviceId,keepRevision])
      if (draft?.id !== keepRevision || draft.revoked_at || !rowCount) {
        throw conflict('Deploy the current draft before revoking older environment revisions.')
      }
      return this.revokeMatching(tx, serviceId, keepRevision, true)
    })
  }

  private async revokeMatching(tx: Queryable, serviceId: string, id: string, older: boolean) {
    const { rows: [result] } = await tx.query<{ revoked: number }>(`WITH revoked AS (
      UPDATE hosted_environment_revisions SET revoked_at=now(),iv=NULL,auth_tag=NULL,ciphertext=NULL
      WHERE service_id=$1 AND revoked_at IS NULL AND (CASE WHEN $3 THEN sequence < (
        SELECT sequence FROM hosted_environment_revisions WHERE service_id=$1 AND id=$2) ELSE id=$2 END) RETURNING id
      ), cancelled AS (
        UPDATE hosted_releases SET status='cancelled',failure='Environment revision revoked.',
          lease_token=NULL,lease_until=NULL,updated_at=now(),cleanup_at=CASE WHEN sandbox_id IS NOT NULL THEN now() END
        WHERE service_id=$1 AND environment_revision_id IN (SELECT id FROM revoked)
          AND status IN ('queued','deploying') RETURNING sandbox_id
      ), unbound AS (
        UPDATE hosted_services SET candidate_sandbox_id=NULL,candidate_hash=NULL
        WHERE id=$1 AND candidate_sandbox_id IN (SELECT sandbox_id FROM cancelled)
      ) SELECT count(*)::int AS revoked FROM revoked`, [serviceId,id,older])
    return result!.revoked
  }

  async runtimeValues(serviceId: string, id: string | null) {
    if (!id) return []
    const { rows: [row] } = await this.db.query<RevisionRow>(`
      SELECT * FROM hosted_environment_revisions WHERE service_id=$1 AND id=$2`, [serviceId,id])
    if (!row) throw conflict('The environment revision is unavailable.')
    return this.open(serviceId, row)
  }
}
