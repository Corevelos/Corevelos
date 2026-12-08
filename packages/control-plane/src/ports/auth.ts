/**
 * Core authentication & actor contract.
 *
 * Core control-plane routes and services depend ONLY on this neutral port,
 * never on a specific identity provider (WorkOS, local admin, or API-key-only).
 * Both self-hosted local/API-key auth plugins and external OIDC/OAuth plugins populate
 * `request.user` with an `AuthActor` and decorate `fastify.authenticate` +
 * `fastify.verifyAccessToken`.
 */
import type { FastifyRequest, preHandlerAsyncHookHandler } from 'fastify'

import { AppError } from '../errors.js'
import type { SandboxTokenScopeContext } from '../services/sandboxScopedTokens.js'

/** Neutral JWT/session claims shape structurally compatible with `jose`'s `JWTPayload`. */
export interface AuthClaims {
  iss?: string
  sub?: string
  aud?: string | string[]
  jti?: string
  nbf?: number
  exp?: number
  iat?: number
  [propName: string]: unknown
}

/** The verified caller. Every tenant/workspace-scoped decision keys off `sub` / `organizationId`. */
export interface AuthActor {
  /** Stable principal identifier (local operator id or external IdP subject). */
  sub: string
  /** Logical scope / workspace id when explicitly overridden; defaults to `organizationId ?? sub`. */
  scopeId?: string
  /** Session id (`sid`), when present. */
  sessionId?: string
  /** Active organization id (`org_id`), when the session is org-scoped (Cloud SaaS). */
  organizationId?: string
  /** Workspace / organization role, when present. */
  role?: string
  /** Fine-grained permissions, when present. */
  permissions?: string[]
  /** Email address, when available from the identity provider. */
  email?: string
  /** Full verified claim set for callers that need provider-specific attributes. */
  claims: AuthClaims
  /**
   * `true` when the credential was an API key (`cv_…`) rather than an
   * interactive session. Key-management and browser-session-only surfaces refuse it.
   */
  viaApiKey?: true
  /** The id segment of the authenticated API key, when `viaApiKey`. */
  apiKeyId?: string
  /** Server-verified managed AI inference capability (Cloud SaaS). */
  canUseAi?: true
  /**
   * Whether this actor may view host/node infrastructure metadata such as
   * `SandboxDetail.clientId` (physical node IP). Cloud sets this for platform
   * staff; OSS sets it for the local admin / operator.
   */
  canSeeHostMetadata?: boolean
  /** Server-verified Velos conversation runtime context. */
  velosConversationId?: string
  velosRuntimeId?: string
  /**
   * When `viaApiKey`, the project the key is bound to. A bound key is confined
   * to this one project; absent for unbound keys and interactive sessions.
   */
  keyProjectId?: string
  /**
   * Present ONLY when authenticated with a short-lived single-sandbox scoped
   * browser token (`cvs_...`). Enforced fail-closed on every route in `authenticate`.
   */
  sandboxTokenScope?: SandboxTokenScopeContext
}

/** Narrow API-key verifier contract consumed by auth plugins. */
export interface ApiKeyVerifier {
  verify(token: string): Promise<{
    subjectId: string
    organizationId: string | null
    projectId: string | null
    keyId: string
    name: string
    aiAccess?: true
  } | null>
  revoke(subjectId: string, keyId: string): Promise<boolean>
}

/** Resolves the logical workspace/subject id for an actor. */
export function scopeOf(actor: Pick<AuthActor, 'sub' | 'scopeId' | 'organizationId'>): string {
  return actor.scopeId ?? actor.organizationId ?? actor.sub
}

/**
 * Reads the verified actor from an authenticated route handler.
 * Throws 401 if somehow invoked without the auth `preHandler`.
 */
export function requireActor(request: FastifyRequest): AuthActor {
  if (!request.user) {
    throw new AppError(
      500,
      'internal_error',
      'Route reached a handler without authentication. This is a server wiring bug.',
    )
  }
  return request.user
}

/** Backward-compatible alias for `requireActor`. */
export const requireUser = requireActor

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthActor
  }

  interface FastifyInstance {
    authenticate: preHandlerAsyncHookHandler
    verifyAccessToken: (token: string) => Promise<AuthActor>
  }
}
