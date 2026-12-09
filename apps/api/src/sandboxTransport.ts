/**
 * Runtime transport bootstrap for the standalone open-source control plane.
 *
 * Must run before the first sandbox SDK call:
 * 1. Re-exports validated `E2B_*` values to `process.env` so `@e2b/code-interpreter`
 *    targets the configured CubeAPI gateway and sandbox domain.
 * 2. Merges `NODE_EXTRA_CA_CERTS` (when supplied via `.env` rather than the
 *    process launch environment) into Node's default CA bundle so self-signed /
 *    mkcert CubeProxy certificates validate over HTTPS.
 * 3. Pins `*.<E2B_DOMAIN>` to CubeProxy via `dns.lookup` (unless
 *    `CUBE_SANDBOX_GATEWAY=dns` delegates resolution to host DNS).
 * 4. Wraps the SDK's undici `fetch` and `globalThis.fetch` so restricted
 *    sandboxes automatically attach `e2b-traffic-access-token` and
 *    `cube-traffic-access-token` to envd (`49983`) and Jupyter (`49999`) calls.
 */
import { readFileSync } from 'node:fs'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'
import {
  installSandboxGatewayResolver,
  installSandboxTrafficAuth,
  resolveSandboxGateway,
  type SandboxGateway,
} from '@corevelos/control-plane'
import type { OssConfig } from './config.js'

export interface OssSandboxTransportState {
  sandboxGateway: SandboxGateway | null
  sandboxTrafficAuth: { patched: string[]; skipped: string[] }
  extraCaLoaded: boolean
}

let loadedCaPath: string | undefined

export function configureOssSandboxTransport(
  config: Pick<
    OssConfig,
    | 'E2B_API_URL'
    | 'E2B_API_KEY'
    | 'E2B_DOMAIN'
    | 'E2B_SANDBOX_URL'
    | 'CUBE_SANDBOX_GATEWAY'
    | 'NODE_EXTRA_CA_CERTS'
  >,
  options: { caCertsFromLaunchEnv?: string } = {},
): OssSandboxTransportState {
  process.env.E2B_API_URL = config.E2B_API_URL
  process.env.E2B_API_KEY = config.E2B_API_KEY
  process.env.E2B_DOMAIN = config.E2B_DOMAIN
  if (config.E2B_SANDBOX_URL) {
    process.env.E2B_SANDBOX_URL = config.E2B_SANDBOX_URL
  }

  let extraCaLoaded = false
  const caPath = config.NODE_EXTRA_CA_CERTS.trim()
  if (caPath && options.caCertsFromLaunchEnv === undefined && loadedCaPath !== caPath) {
    let certificate: string
    try {
      certificate = readFileSync(caPath, 'utf8')
    } catch (cause) {
      throw new Error(
        `NODE_EXTRA_CA_CERTS points at ${caPath}, which cannot be read — refusing to start. ` +
          'Every guest exec/file call would fail against an unverifiable CubeProxy TLS certificate.',
        { cause },
      )
    }
    setDefaultCACertificates([...getCACertificates('default'), certificate])
    loadedCaPath = caPath
    extraCaLoaded = true
  }

  const gatewaySetting = config.CUBE_SANDBOX_GATEWAY.trim() || undefined
  const sandboxGateway = installSandboxGatewayResolver(
    resolveSandboxGateway({
      domain: config.E2B_DOMAIN,
      setting: gatewaySetting,
      apiUrl: config.E2B_API_URL,
    }),
  )

  const sandboxTrafficAuth = installSandboxTrafficAuth(() => undefined, config.E2B_DOMAIN)

  return { sandboxGateway, sandboxTrafficAuth, extraCaLoaded }
}
