/**
 * Sandbox-service instrumentation — spans and metrics around the lifecycle
 * methods, applied in the composition layer (`plugins/services.ts`) rather
 * than threaded through the service's own code.
 *
 * Why here and not inside `CubeSandboxService`: the service is 2,500 lines of
 * billing-correct logic whose every line is already accounted for; telemetry
 * is a cross-cutting reader of it, the same way the audit recorder is a
 * cross-cutting writer. Wrapping the eight lifecycle entry points where the
 * instance is composed keeps both concerns honest — and keeps a "no otel"
 * deployment running byte-identical service code.
 *
 * Span vocabulary is the audit log's (`sandbox.create`, `sandbox.kill`, …) so
 * an operator correlating the audit page with a trace view reads one language.
 * Attribute discipline is the audit log's too: ids and names — subject,
 * sandbox, template, exposure — and never a credential. The create response's
 * one-time traffic token passes *through* this wrapper inside the result and
 * must never enter an attribute; the wrapper only reads the call's arguments.
 */
import type { OtelService } from './service.js'
import type { CubeSandboxService } from '../services/cubeSandbox.js'
import type { AuthActor as AuthenticatedUser } from '../ports/auth.js'
import type { CreateSandboxBody, ForkSandboxBody } from '@corevelos/contract'

/** Span name + metric for each instrumented method, in the audit vocabulary. */
const INSTRUMENTED = {
  createSandbox: 'create',
  killSandbox: 'kill',
  pause: 'pause',
  resume: 'resume',
  resizeSandbox: 'resize',
  createSnapshot: 'snapshot',
  rollback: 'rollback',
  forkSandbox: 'fork',
  updateNetwork: 'network',
} as const

type InstrumentedMethod = keyof typeof INSTRUMENTED

/**
 * Wraps the lifecycle methods of a constructed `CubeSandboxService` instance.
 * The instance is returned mutated-but-typed — the composition layer owns it
 * and has not decorated it onto Fastify yet, so there is exactly one seam to
 * audit. `without` (the test harness's path) returns the service untouched.
 */
export function instrumentSandboxService(
  service: CubeSandboxService,
  otel: OtelService | undefined,
): CubeSandboxService {
  if (otel === undefined || !otel.enabled) return service

  const subjectOf = (args: unknown[]): string | undefined => {
    const user = args[0] as AuthenticatedUser | undefined
    return user && typeof user === 'object' && 'sub' in user ? user.sub : undefined
  }

  for (const method of Object.keys(INSTRUMENTED) as InstrumentedMethod[]) {
    const spanName = `sandbox.${INSTRUMENTED[method]}`
    const original = (service[method] as (...args: unknown[]) => Promise<unknown>).bind(service)
    ;(service[method] as unknown as (...args: unknown[]) => Promise<unknown>) = async (
      ...args: unknown[]
    ) => {
      const startedAt = performance.now()
      const attributes: Record<string, string | number | boolean> = {}
      const subject = subjectOf(args)
      if (subject !== undefined) attributes['subject.id'] = subject
      // The one method whose subject resource is a body field rather than a
      // path param: the template a create boots from (name only, never envs —
      // environment variables are customer payload, and payload is not
      // telemetry).
      if (method === 'createSandbox') {
        const body = args[1] as CreateSandboxBody | undefined
        if (body?.template !== undefined) attributes['sandbox.template'] = body.template
        if (body?.exposure !== undefined) attributes['sandbox.exposure'] = body.exposure
      }
      if (method === 'forkSandbox') {
        attributes['sandbox.parent'] = String(args[1])
        const body = args[2] as ForkSandboxBody | undefined
        if (body?.timeoutSeconds !== undefined) {
          attributes['sandbox.timeout_seconds'] = body.timeoutSeconds
        }
      }
      if (method !== 'createSandbox' && method !== 'forkSandbox') {
        // Every other instrumented method's first path-shaped argument is the
        // sandbox id (kill/pause/resume/snapshot/rollback/network).
        const id = args[1]
        if (typeof id === 'string') attributes['sandbox.id'] = id
      }
      const result = await otel.withSpan(spanName, 1, attributes, async (span) =>
        original(...args).then(
          (value) => {
            if (method === 'createSandbox' || method === 'forkSandbox') {
              // The response carries the child's id — the one attribute an
              // operator needs to jump from a trace to the console. It also
              // carries the one-time traffic token, which stays inside `value`
              // and is read for exactly one field, by name.
              const created = value as { sandboxId?: string }
              if (created && typeof created === 'object' && created.sandboxId !== undefined) {
                span.setAttribute('sandbox.id', created.sandboxId)
              }
            }
            return value
          },
          (error: unknown) => {
            span.error(error instanceof Error ? error.message : String(error))
            throw error
          },
        ),
      )
      const durationMs = performance.now() - startedAt
      // One lifecycle counter labelled by operation, rather than eight
      // separate counters: a collector renders a single labelled series the
      // way the console renders one audit table, and adding an instrumented
      // method adds a label value, not a new metric.
      otel.incrementCounter('corevelos.sandbox.lifecycle', 1, {
        operation: INSTRUMENTED[method],
      })
      if (method === 'createSandbox' || method === 'forkSandbox') {
        otel.recordDurationMs('corevelos.sandbox.create.duration_ms', durationMs)
      }
      return result
    }
  }

  // The active gauge: recorded from the service's own tracked count after
  // every lifecycle operation that can change it. A gauge pulled on flush
  // rather than pushed on change would be simpler, but OTLP CUMULATIVE
  // metrics are push-shaped — so the last-set value is what ships.
  const gaugeAfter: InstrumentedMethod[] = ['createSandbox', 'killSandbox', 'forkSandbox']
  const trackedCount = () => {
    const count = (service as unknown as { trackedSandboxCount(): number }).trackedSandboxCount
    return typeof count === 'function' ? count.call(service) : undefined
  }
  for (const method of gaugeAfter) {
    const wrapped = (service[method] as (...args: unknown[]) => Promise<unknown>).bind(service)
    ;(service[method] as unknown as (...args: unknown[]) => Promise<unknown>) = async (
      ...args: unknown[]
    ) => {
      const result = await wrapped(...args)
      const active = trackedCount()
      if (active !== undefined) otel.setGauge('corevelos.sandbox.active', active)
      return result
    }
  }

  return service
}
