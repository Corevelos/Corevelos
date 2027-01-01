import { stripTrailingSlashes, stripLeadingTrailingSlashes } from '../text-normalize.js'
/**
 * Zero-dependency S3 / Cloudflare R2 SigV4 prefix cleanup for deleted Managed
 * PostgreSQL databases.
 *
 * Purges all pgBackRest repository objects under `<prefix>/<databaseId>/` when
 * a database is permanently deleted so deleted databases never leave orphaned
 * object-storage blobs behind. Strictly refuses to run unless the prefix ends
 * with `/<databaseId>` so a misconfiguration can never wipe a bucket root.
 */
import { createHash, createHmac } from 'node:crypto'
import type { ManagedDatabaseBackupS3Config } from './config.js'

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest()
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

function canonicalQuery(params: Record<string, string>): string {
  return Object.entries(params)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&')
}

function decodeXmlEntities(raw: string): string {
  // Decode `&amp;` LAST so `&amp;lt;` decodes to `&lt;` instead of `<`.
  return raw
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

async function signedS3Request(
  cfg: ManagedDatabaseBackupS3Config,
  method: 'GET' | 'POST',
  query: Record<string, string>,
  body: Buffer = Buffer.alloc(0),
  extraHeaders: Record<string, string> = {},
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const endpointUrl = new URL(cfg.endpoint)
  const host = endpointUrl.host
  const basePath = stripTrailingSlashes(endpointUrl.pathname)
  const canonicalUri = `${basePath}/${encodeRfc3986(cfg.bucket)}`
  const queryStr = canonicalQuery(query)

  const now = new Date()
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
  const dateStamp = amzDate.slice(0, 8)
  const region = cfg.region || 'auto'
  const payloadHash = sha256Hex(body)

  const headersMap: Record<string, string> = {
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  }
  for (const [k, v] of Object.entries(extraHeaders)) {
    headersMap[k.toLowerCase()] = v.trim()
  }

  const sortedHeaderKeys = Object.keys(headersMap).sort()
  const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${headersMap[k]}\n`).join('')
  const signedHeaders = sortedHeaderKeys.join(';')
  const canonicalRequest = [
    method,
    canonicalUri,
    queryStr,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n')

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n')

  const kDate = hmacSha256(`AWS4${cfg.secretAccessKey}`, dateStamp)
  const kRegion = hmacSha256(kDate, region)
  const kService = hmacSha256(kRegion, 's3')
  const kSigning = hmacSha256(kService, 'aws4_request')
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex')

  const authorization = `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  const requestUrl = `${endpointUrl.origin}${canonicalUri}${queryStr ? `?${queryStr}` : ''}`

  const outHeaders: Record<string, string> = {
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    authorization,
    ...extraHeaders,
  }

  return fetchImpl(requestUrl, {
    method,
    headers: outHeaders,
    ...(method === 'POST' ? { body: new Uint8Array(body) } : {}),
    signal: AbortSignal.timeout(20_000),
  })
}

export async function purgeDatabaseBackupPrefix(
  cfg: ManagedDatabaseBackupS3Config,
  databaseId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ deletedCount: number; truncated: boolean }> {
  const cleanPrefix = stripLeadingTrailingSlashes(cfg.prefix)
  if (!databaseId || !cleanPrefix || !cleanPrefix.endsWith(`/${databaseId}`)) {
    throw new Error(`Refusing to purge unsafe backup prefix '${cfg.prefix}' for database '${databaseId}'.`)
  }
  const objectPrefix = `${cleanPrefix}/`
  let deletedCount = 0
  let truncated = false
  let continuationToken: string | undefined

  for (let page = 0; page < 100; page++) {
    const query: Record<string, string> = {
      'list-type': '2',
      prefix: objectPrefix,
      'max-keys': '1000',
    }
    if (continuationToken) query['continuation-token'] = continuationToken

    const listRes = await signedS3Request(cfg, 'GET', query, Buffer.alloc(0), {}, fetchImpl)
    if (!listRes.ok) {
      throw new Error(`S3 ListObjectsV2 failed (HTTP ${listRes.status})`)
    }
    const xml = await listRes.text()
    const keys: string[] = []
    for (const match of xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)) {
      const key = decodeXmlEntities(match[1] ?? '')
      if (key.startsWith(objectPrefix)) keys.push(key)
    }

    if (keys.length > 0) {
      const deleteXml =
        '<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet>' +
        keys.map((k) => `<Object><Key>${escapeXml(k)}</Key></Object>`).join('') +
        '</Delete>'
      const bodyBuf = Buffer.from(deleteXml, 'utf8')
      const contentMd5 = createHash('md5').update(bodyBuf).digest('base64')
      const delRes = await signedS3Request(
        cfg,
        'POST',
        { delete: '' },
        bodyBuf,
        { 'content-type': 'application/xml', 'content-md5': contentMd5 },
        fetchImpl,
      )
      if (!delRes.ok) {
        throw new Error(`S3 DeleteObjects failed (HTTP ${delRes.status})`)
      }
      // S3/R2 DeleteObjects returns HTTP 200 even when individual keys fail; inspect <Error> blocks.
      const delXml = await delRes.text()
      const deleteErrors: string[] = []
      for (const errBlock of delXml.matchAll(/<Error>([\s\S]*?)<\/Error>/g)) {
        const inner = errBlock[1] ?? ''
        const errCode = /<Code>([\s\S]*?)<\/Code>/.exec(inner)?.[1] ?? 'Unknown'
        const errKey = /<Key>([\s\S]*?)<\/Key>/.exec(inner)?.[1] ?? '?'
        deleteErrors.push(`${decodeXmlEntities(errKey)}:${decodeXmlEntities(errCode)}`)
      }
      if (deleteErrors.length > 0) {
        throw new Error(`S3 DeleteObjects reported ${deleteErrors.length} failed key(s): ${deleteErrors.slice(0, 5).join(', ')}`)
      }
      deletedCount += keys.length
    }

    const isPageTruncated = /<IsTruncated>true<\/IsTruncated>/i.test(xml)
    const nextTokenMatch = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)
    if (!isPageTruncated || !nextTokenMatch?.[1]) {
      truncated = false
      break
    }
    truncated = true
    continuationToken = decodeXmlEntities(nextTokenMatch[1])
  }

  return { deletedCount, truncated }
}

/**
 * Measures the exact total bytes stored under `<prefix>/<databaseId>/` in
 * S3 / Cloudflare R2 (including compressed pgBackRest bundles, WAL archives,
 * and manifests) so billing meters real authoritative object-storage usage.
 */
export async function measureDatabaseBackupPrefixBytes(
  cfg: ManagedDatabaseBackupS3Config,
  databaseId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ totalBytes: number; objectCount: number; truncated: boolean }> {
  const cleanPrefix = stripLeadingTrailingSlashes(cfg.prefix)
  if (!databaseId || !cleanPrefix || !cleanPrefix.endsWith(`/${databaseId}`)) {
    throw new Error(`Refusing to measure unsafe backup prefix '${cfg.prefix}' for database '${databaseId}'.`)
  }
  const objectPrefix = `${cleanPrefix}/`
  let totalBytes = 0
  let objectCount = 0
  let truncated = false
  let continuationToken: string | undefined

  for (let page = 0; page < 100; page++) {
    const query: Record<string, string> = {
      'list-type': '2',
      prefix: objectPrefix,
      'max-keys': '1000',
    }
    if (continuationToken) query['continuation-token'] = continuationToken

    const listRes = await signedS3Request(cfg, 'GET', query, Buffer.alloc(0), {}, fetchImpl)
    if (!listRes.ok) {
      throw new Error(`S3 ListObjectsV2 failed (HTTP ${listRes.status})`)
    }
    const xml = await listRes.text()
    for (const block of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const inner = block[1] ?? ''
      const keyMatch = /<Key>([\s\S]*?)<\/Key>/.exec(inner)
      const sizeMatch = /<Size>(\d+)<\/Size>/.exec(inner)
      const key = keyMatch?.[1] ? decodeXmlEntities(keyMatch[1]) : ''
      if (key.startsWith(objectPrefix)) {
        objectCount += 1
        totalBytes += Number(sizeMatch?.[1] ?? 0)
      }
    }

    const isPageTruncated = /<IsTruncated>true<\/IsTruncated>/i.test(xml)
    const nextTokenMatch = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)
    if (!isPageTruncated || !nextTokenMatch?.[1]) {
      truncated = false
      break
    }
    truncated = true
    continuationToken = decodeXmlEntities(nextTokenMatch[1])
  }

  return { totalBytes, objectCount, truncated }
}
