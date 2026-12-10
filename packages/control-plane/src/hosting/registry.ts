import type { Db } from '../db/pool.js'
import { AppError, conflict, notFound } from '../errors.js'
import { VelosCipher, type SealedSecret } from '../velos/crypto.js'
import {
  GoogleAccessTokenSource, GoogleTokenError, isGoogleRegistryHost, parseGoogleServiceAccount,
  type GoogleAccessTokenOptions,
} from './googleToken.js'

function registryOf(image: string) {
  const [first, ...name] = image.split('/')
  if (!name.length || (!first!.includes('.') && !first!.includes(':'))) return 'docker.io'
  return first!
}

export interface PlatformRegistryAuth {
  namespace: string
  username: string
  password: string
}

export class HostedRegistryCredentials {
  private readonly cipher: VelosCipher | undefined
  private readonly platformAuth: PlatformRegistryAuth | undefined
  private googleTokens: GoogleAccessTokenSource | undefined

  constructor(private readonly db: Db, masterKey: string | undefined, platformAuth?: PlatformRegistryAuth,
    private readonly tokenOptions: GoogleAccessTokenOptions = {}) {
    this.cipher = masterKey ? new VelosCipher(masterKey) : undefined
    this.platformAuth = platformAuth
  }

  /**
   * Platform credentials as handed to guests. A Google service-account key is
   * exchanged for a short-lived OAuth2 access token so the long-lived key never
   * reaches a builder or runner that executed untrusted code.
   */
  private async platformAuthHeader(platform: PlatformRegistryAuth, registry: string) {
    if (!isGoogleRegistryHost(registry) || (platform.username !== '_json_key' && platform.username !== '_json_key_base64')) {
      return Buffer.from(`${platform.username}:${platform.password}`).toString('base64')
    }
    try {
      if (!this.googleTokens) {
        const key = parseGoogleServiceAccount(platform.username, platform.password)!
        this.googleTokens = new GoogleAccessTokenSource(key, this.tokenOptions)
      }
      const token = await this.googleTokens.token()
      return Buffer.from(`oauth2accesstoken:${token}`).toString('base64')
    } catch (error) {
      if (error instanceof GoogleTokenError) throw new AppError(503, 'upstream_unavailable', error.message)
      throw error
    }
  }

  get platformRegistry(): string | undefined {
    return this.platformAuth?.namespace.split('/')[0]
  }

  private platformCredentials(serviceId: string, image: string) {
    if (!this.platformAuth) return undefined
    const name = image.split('@')[0]!
    const repository = name.lastIndexOf(':') > name.lastIndexOf('/') ? name.slice(0, name.lastIndexOf(':')) : name
    if (repository === `${this.platformAuth.namespace}/${serviceId.replace('_', '-')}`) return this.platformAuth
  }

  async hasCredentials(serviceId: string, repository: string) {
    const registry = registryOf(repository)
    const { rowCount } = await this.db.query(
      'SELECT 1 FROM hosted_registry_credentials WHERE service_id=$1 AND registry=$2',
      [serviceId, registry],
    )
    return (rowCount ?? 0) > 0 || Boolean(this.platformCredentials(serviceId, repository))
  }

  async put(serviceId: string, registry: string, username: string, password: string) {
    if (!this.cipher) throw conflict('Private registry credentials are disabled.')
    const auth = Buffer.from(`${username}:${password}`).toString('base64')
    const encrypted = this.cipher.seal(auth, JSON.stringify([serviceId, registry]))
    await this.db.withTransaction(async tx => {
      const service = await tx.query(`SELECT s.id FROM hosted_services s JOIN projects p ON p.id=s.project_id
        WHERE s.id=$1 AND s.deleted_at IS NULL AND p.archived_at IS NULL FOR UPDATE OF s`, [serviceId])
      if (!service.rowCount) throw notFound('Hosted service not found.')
      const { rows: [usage] } = await tx.query<{ count: number, exists: boolean }>(`
        SELECT COUNT(*)::int AS count,COALESCE(BOOL_OR(registry=$2),false) AS exists
        FROM hosted_registry_credentials WHERE service_id=$1`, [serviceId, registry])
      if (usage!.count >= 8 && !usage!.exists) throw conflict('This service has reached its registry credential limit.')
      await tx.query(`INSERT INTO hosted_registry_credentials (service_id,registry,iv,auth_tag,ciphertext)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT (service_id,registry) DO UPDATE SET iv=excluded.iv,
          auth_tag=excluded.auth_tag,ciphertext=excluded.ciphertext,updated_at=now()`,
      [serviceId, registry, encrypted.iv, encrypted.authTag, encrypted.ciphertext])
    })
  }

  async list(serviceId: string) {
    const { rows } = await this.db.query<{ registry: string, updated_at: Date }>(`
      SELECT registry,updated_at FROM hosted_registry_credentials WHERE service_id=$1 ORDER BY registry`, [serviceId])
    return rows.map(row => ({ registry: row.registry, updatedAt: row.updated_at.toISOString() }))
  }

  async delete(serviceId: string, registry: string) {
    await this.db.query('DELETE FROM hosted_registry_credentials WHERE service_id=$1 AND registry=$2', [serviceId, registry])
  }

  async dockerConfig(serviceId: string, image: string) {
    const registry = registryOf(image)
    const key = registry === 'docker.io' ? 'https://index.docker.io/v1/' : registry
    const { rows: [record] } = await this.db.query<{ iv: Buffer, auth_tag: Buffer, ciphertext: Buffer }>(`
      SELECT iv,auth_tag,ciphertext FROM hosted_registry_credentials WHERE service_id=$1 AND registry=$2`, [serviceId, registry])
    if (!record) {
      const platform = this.platformCredentials(serviceId, image)
      if (platform) return { auths: { [key]: { auth: await this.platformAuthHeader(platform, registry) } } }
      return { auths: {} }
    }
    if (!this.cipher) throw new AppError(503, 'upstream_unavailable', 'Stored registry credentials are unavailable.')
    const encrypted: SealedSecret = { iv: record.iv, authTag: record.auth_tag, ciphertext: record.ciphertext }
    const auth = this.cipher.open(encrypted, JSON.stringify([serviceId, registry]))
    return { auths: { [key]: { auth } } }
  }
}
