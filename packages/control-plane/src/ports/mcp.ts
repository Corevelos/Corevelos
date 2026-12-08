/**
 * Core MCP authentication port.
 *
 * Decouples `/mcp` (`routes/mcp.ts`) from external OAuth JWT verification so
 * self-hosted deployments can serve Streamable HTTP `/mcp` cleanly using
 * standard `cv_...` API keys and `cva_...` Velos runtime tokens without
 * requiring an external OAuth issuer.
 */
import type { McpServer } from '@modelcontextprotocol/server'
import { isApiKeyToken } from '@corevelos/contract'
import type { FastifyInstance } from 'fastify'

import { unauthorized } from '../errors.js'
import type { AuthActor } from './auth.js'

export interface McpToolDescriptor {
  readonly name: string
  readonly annotations: { readonly readOnlyHint?: boolean }
}

export interface McpToolSelection {
  profile: 'agent' | 'sandbox' | 'full'
  readOnly?: boolean
  tools?: readonly string[]
}

export interface McpServerFactory {
  selectTools(selection: McpToolSelection): readonly McpToolDescriptor[]
  createServer(options: {
    profile: 'agent' | 'sandbox' | 'full'
    readOnly?: boolean
    tools?: readonly string[]
    signal?: AbortSignal
    protectedCredentials?: readonly string[]
    authenticationGuide?: string
    clientOptions: {
      apiBaseUrl: string
      apiKey: string | null
      fetch: typeof fetch
    }
    toolTimeoutMs?: number
  }): McpServer
}

export interface HostedMcpOptions {
  enabled?: boolean
  /** Canonical URL, independent of incoming Host and proxy headers. */
  resourceUrl?: string
  /** Optional external OAuth issuer origin (for OAuth-protected hosted deployments). */
  oauthIssuerDomain?: string
  /** Set `false` for API-key-only MCP deployments without an external OAuth issuer. */
  requireOauthIssuerInProduction?: boolean
  /** Tests may use a local key server; deployed verification derives /oauth2/jwks. */
  jwksUrl?: string
  allowedOrigins?: readonly string[]
  readScope?: string
  writeScope?: string
  maxConcurrent?: number
  maxConcurrentPerUser?: number
  timeoutMs?: number
}

export interface McpAuthenticator {
  /** OAuth authorization servers advertised in `/.well-known/oauth-protected-resource/mcp`. */
  readonly authorizationServers: readonly string[]
  /** Verifies a bearer token presented to `/mcp` and returns the authenticated actor. */
  authenticate(token: string): Promise<AuthActor>
}

/**
 * Pure API-key MCP authenticator supporting `cv_...` API keys and `cva_...`
 * Velos runtime tokens with zero external OAuth dependencies.
 */
export function createApiKeyMcpAuthenticator(
  app: FastifyInstance,
  options?: {
    verifyVelosToken?: (token: string) => Promise<AuthActor | null>
  },
): McpAuthenticator {
  return {
    authorizationServers: [],
    async authenticate(token: string): Promise<AuthActor> {
      if (token.startsWith('cva_') && options?.verifyVelosToken) {
        const user = await options.verifyVelosToken(token)
        if (!user) throw unauthorized('Invalid or expired Velos MCP credential.')
        return user
      }
      if (isApiKeyToken(token)) {
        return app.verifyAccessToken(token)
      }
      throw unauthorized('Valid Corevelos API key (cv_...) is required for MCP access.')
    },
  }
}
