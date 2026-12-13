/**
 * Core FastifyInstance service decorations owned by `@corevelos/control-plane`.
 *
 * Both the OSS self-hosted app shell and the private Cloud app shell register
 * these core services on the Fastify instance so all core route plugins can
 * depend on them without importing Cloud-only types.
 */
import '@fastify/cookie'
import '@fastify/rate-limit'
import '@fastify/websocket'
import type { AuditService } from '../audit/service.js'
import type { ManagedPgProxy } from '../databases/pgProxy.js'
import type { DatabaseLifecycleReaper } from '../databases/reaper.js'
import type { ManagedDatabaseService } from '../databases/service.js'
import type { IdempotencyService } from '../idempotency/service.js'
import type { KeyService } from '../keys/service.js'
import type { OnboardingService } from '../onboarding/service.js'
import type { OtelService } from '../otel/service.js'
import type { ProjectService } from '../projects/service.js'
import type { SchedulesService } from '../schedules/service.js'
import type { CubeOpsClient } from '../services/cubeOpsClient.js'
import type { CubeSandboxService } from '../services/cubeSandbox.js'
import type { IdleLifecycleReaper } from '../services/idleLifecycleReaper.js'
import type { LogStreamHub } from '../services/logStream.js'
import type { NodeCapacitySource } from '../services/nodeCapacity.js'
import type { VelosIdleReaper } from '../velos/reaper.js'
import type { VelosService } from '../velos/service.js'
import type { WebhookService } from '../webhooks/service.js'
import type { ResourcePolicyHooks } from './policy.js'

declare module 'fastify' {
  interface FastifyInstance {
    sandboxes: CubeSandboxService
    keys: KeyService
    idempotency: IdempotencyService
    audit: AuditService
    logStream: LogStreamHub
    otel: OtelService
    webhooks: WebhookService
    schedules: SchedulesService
    velos: VelosService
    velosReaper: VelosIdleReaper
    idleReaper: IdleLifecycleReaper
    projects: ProjectService
    cubeOps: CubeOpsClient
    nodeCapacity: NodeCapacitySource
    policy?: ResourcePolicyHooks
    onboarding?: OnboardingService
    databases?: ManagedDatabaseService
    databaseReaper?: DatabaseLifecycleReaper
    pgProxy?: ManagedPgProxy
  }
}
