import { stripTrailingSlashes } from '../text-normalize.js'
/**
 * OpenTelemetry export of the control plane's own lifecycle — Tier 2 #13.
 *
 * The integration story is the customer's observability stack: point an OTLP
 * endpoint at Corevelos and sandbox lifecycle appears in *their* collector,
 * next to their own services, which is where an on-call engineer is already
 * looking. Both E2B and Daytona ship this; for an enterprise buyer its absence
 * is a checkbox against us.
 *
 * Three design rules, none negotiable:
 *
 * 1. **No endpoint, no overhead.** `enabled` is false unless
 *    `OTEL_EXPORTER_OTLP_ENDPOINT` is set; every record path then returns at
 *    one boolean check. Observability that costs something when it is off is
 *    a tax on every deployment that does not want it.
 * 2. **Never-throwing, harder than the audit log.** The audit row is evidence
 *    and may not be lost; a span is telemetry and may. A failed export drops
 *    its batch with a logged warning — at-most-once per batch, documented —
 *    because an observability subsystem taking down the product it observes
 *    is the worst trade in this codebase.
 * 3. **Zero new dependencies.** The OTLP/HTTP-JSON encoding (the stable
 *    protocol, `application/json`) is small enough to own: a couple of
 *    record shapes and their attribute envelopes. Owning it keeps this
 *    service auditable and the install light; the official SDK's dependency
 *    tree is larger than this entire file.
 *
 * Attribute discipline mirrors the audit log's: ids and names and counts —
 * subject, sandbox, template, exposure — and never a credential. A span that
 * carried the one-time traffic token would be a leak with a trace id.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { FastifyBaseLogger } from 'fastify'

/** One OTLP `AnyValue` in protobuf-JSON mapping. */
export type OtlpAnyValue =
  | { stringValue: string }
  | { intValue: string }
  | { doubleValue: number }
  | { boolValue: boolean }

export interface OtlpAttribute {
  key: string
  value: OtlpAnyValue
}

/** What a span carries on the wire (OTLP JSON, `resourceSpans[].scopeSpans[].spans[]`). */
export interface RecordedSpan {
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  /** OTLP: 1 = INTERNAL, 2 = SERVER. */
  kind: 1 | 2
  startTimeUnixNano: string
  endTimeUnixNano: string
  attributes: { key: string; value: OtlpAnyValue | { stringValue: string | number | boolean } }[]
  status: { code: 0 | 1 | 2; message?: string }
}

/** One OTLP log record (shipped to `/v1/logs`). */
export interface RecordedLog {
  timeUnixNano: string
  observedTimeUnixNano: string
  severityNumber: number
  severityText: string
  body: string
  traceId?: string
  spanId?: string
  attributes: OtlpAttribute[]
}

export interface LogRecordInput {
  /** OTLP severity numbers: 9=INFO, 13=WARN, 17=ERROR, 21=FATAL. */
  severityNumber: number
  severityText: string
  body: string
  attributes?: Record<string, AttributeValue>
  timestampMs?: number
}

export type AttributeValue = string | number | boolean

/**
 * Encodes a JS primitive into a strict OTLP protobuf-JSON `AnyValue`.
 * Strict receivers (OTel Collector, Grafana Cloud, etc.) reject numbers/booleans
 * inside `stringValue` with HTTP 400.
 */
export function encodeOtlpValue(value: AttributeValue): OtlpAnyValue {
  if (typeof value === 'boolean') return { boolValue: value }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { stringValue: String(value) }
    return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value }
  }
  return { stringValue: value }
}

function normalizeAttribute(attr: {
  key: string
  value: OtlpAnyValue | { stringValue: string | number | boolean }
}): OtlpAttribute {
  const v = attr.value as Record<string, unknown>
  if ('stringValue' in v && typeof v.stringValue !== 'string') {
    const raw = v.stringValue
    if (typeof raw === 'number' || typeof raw === 'boolean') {
      return { key: attr.key, value: encodeOtlpValue(raw) }
    }
    return { key: attr.key, value: { stringValue: String(raw) } }
  }
  return attr as OtlpAttribute
}

/**
 * Parses standard `OTEL_EXPORTER_OTLP_HEADERS` (`key1=val1,key2=val2`).
 * Splits each pair on the first `=` so Base64 padding (`==`) in `Authorization=Basic ...`
 * is preserved verbatim, and percent-decodes values per the OTel specification.
 */
export function parseOtlpHeaders(raw: string | undefined): Record<string, string> {
  if (!raw || raw.trim().length === 0) return {}
  const headers: Record<string, string> = {}
  for (const part of raw.split(',')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const key = part.slice(0, eq).trim()
    const rawVal = part.slice(eq + 1).trim()
    if (!key || !rawVal) continue
    let val = rawVal
    try {
      val = decodeURIComponent(rawVal)
    } catch {
      val = rawVal
    }
    headers[key] = val
  }
  return headers
}

export interface OtelOptions {
  /** OTLP/HTTP base URL (e.g. `http://collector:4318`). Empty or absent = disabled. */
  endpoint?: string
  /** Optional HTTP headers (e.g. `{ Authorization: 'Basic ...' }`) sent on every OTLP POST. */
  headers?: Record<string, string>
  /** Optional extra OTLP resource attributes (e.g. `deployment.environment`). */
  resourceAttributes?: Record<string, AttributeValue>
  serviceName: string
  /** Batch flush cadence. The close path always flushes once more. */
  exportIntervalMs: number
  logger: FastifyBaseLogger
  now?: () => number
}

/** The in-flight handle `withSpan` hands its callback. */
export interface SpanHandle {
  /** Mark the span failed. Ending happens automatically when the callback settles. */
  error(message: string): void
  /** Add an attribute after the fact — for ids only known on completion. */
  setAttribute(key: string, value: AttributeValue): void
}

const MAX_SPANS = 2048
const MAX_LOGS = 1024
const MAX_SERIES = 512
const EXPORT_TIMEOUT_MS = 10_000
const TRACE_ID_BITS = 128
const SPAN_ID_BITS = 64

function randomHex(bits: number): string {
  const bytes = bits / 8
  const buf = new Uint8Array(bytes)
  crypto.getRandomValues(buf)
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** One metric series' cumulative state — OTLP CUMULATIVE temporality from boot. */
interface Series {
  kind: 'counter' | 'gauge' | 'histogram'
  attributes: OtlpAttribute[]
  value: number
  /** Histogram-only, parallel to `bounds`. */
  buckets: number[]
  bounds: number[]
  count: number
  sum: number
  /** Boot / series-creation timestamp, required for OTLP cumulative temporality. */
  startTimeUnixNano: string
  /** Last-touch clock, so a collector can see liveness. */
  timeUnixNano: string
}

const HISTOGRAM_BOUNDS = [50, 100, 250, 500, 1000, 2500, 5000, 10_000]

/**
 * The exporter. One instance per process, decorated as `fastify.otel`; the
 * sandbox service and the HTTP hooks record through it.
 */
export class OtelService {
  readonly enabled: boolean
  private readonly endpoint: string
  private readonly extraHeaders: Record<string, string>
  private readonly resourceAttributes: OtlpAttribute[]
  private readonly serviceName: string
  private readonly exportIntervalMs: number
  private readonly log: FastifyBaseLogger
  private readonly nowMs: () => number
  private readonly spans: RecordedSpan[] = []
  private readonly logs: RecordedLog[] = []
  private readonly series = new Map<string, Series>()
  private readonly storage = new AsyncLocalStorage<{ traceId: string; spanId: string }>()
  private timer: NodeJS.Timeout | undefined
  private droppedSpans = 0
  private droppedLogs = 0
  private closed = false

  constructor(options: OtelOptions) {
    this.enabled = options.endpoint !== undefined && options.endpoint.length > 0
    this.endpoint = this.enabled ? stripTrailingSlashes(options.endpoint as string) : ''
    this.extraHeaders = { ...(options.headers ?? {}) }
    this.serviceName = options.serviceName
    this.resourceAttributes = [
      { key: 'service.name', value: { stringValue: options.serviceName } },
      ...Object.entries(options.resourceAttributes ?? {})
        .filter(([key]) => key !== 'service.name')
        .map(([key, value]) => ({ key, value: encodeOtlpValue(value) })),
    ]
    this.exportIntervalMs = options.exportIntervalMs
    this.log = options.logger
    this.nowMs = options.now ?? Date.now
  }

  /** Arms the batch timer. Unref'd, so an idle exporter never holds the loop. */
  start(): void {
    if (!this.enabled || this.closed) return
    this.timer = setInterval(() => {
      void this.flush()
    }, Math.max(500, this.exportIntervalMs))
    this.timer.unref()
  }

  /** Current ambient trace/span ids when called inside a traced request or span. */
  currentContext(): { traceId: string; spanId: string } | undefined {
    return this.storage.getStore()
  }

  // ── spans ─────────────────────────────────────────────────────────────────

  /**
   * Runs `fn` inside a span that ends when it settles. Children started during
   * `fn` (any depth, across awaits) nest under this one through
   * `AsyncLocalStorage` — the request span a route handler runs inside is the
   * parent of the `sandbox.create` span the service records below it.
   */
  async withSpan<T>(
    name: string,
    kind: 1 | 2,
    attributes: Record<string, AttributeValue>,
    fn: (span: SpanHandle) => Promise<T>,
  ): Promise<T> {
    if (!this.enabled) return fn(noopSpan)
    const parent = this.storage.getStore()
    const span: RecordedSpan = {
      traceId: parent?.traceId ?? randomHex(TRACE_ID_BITS),
      spanId: randomHex(SPAN_ID_BITS),
      ...(parent === undefined ? {} : { parentSpanId: parent.spanId }),
      name,
      kind,
      startTimeUnixNano: this.nowNanos(),
      endTimeUnixNano: '0',
      attributes: Object.entries(attributes).map(([key, value]) => ({
        key,
        value: encodeOtlpValue(value),
      })),
      status: { code: 0 },
    }
    const pending: { message?: string; late: Record<string, AttributeValue> } = {
      late: {},
    }
    try {
      const result = await this.storage.run({ traceId: span.traceId, spanId: span.spanId }, () =>
        fn({
          error: (message) => {
            pending.message = message
          },
          setAttribute: (key, value) => {
            pending.late[key] = value
          },
        }),
      )
      return result
    } catch (error) {
      span.status = { code: 2, message: error instanceof Error ? error.message : String(error) }
      throw error
    } finally {
      span.endTimeUnixNano = this.nowNanos()
      if (pending.message !== undefined && span.status.code === 0) {
        span.status = { code: 2, message: pending.message }
      }
      if (Object.keys(pending.late).length > 0) {
        span.attributes.push(
          ...Object.entries(pending.late).map(([key, value]) => ({
            key,
            value: encodeOtlpValue(value),
          })),
        )
      }
      this.pushSpan(span)
    }
  }

  /**
   * Enters an ambient span context without owning the span's lifetime — the
   * HTTP layer's pattern: `onRequest` enters, `onResponse` records. Children
   * recorded during the request nest under `spanId`.
   */
  enterAmbient(traceId: string, spanId: string, run: () => void): void {
    this.storage.run({ traceId, spanId }, run)
  }

  /** A completed span, recorded outside `withSpan` (the HTTP response path). */
  recordSpan(span: RecordedSpan): void {
    if (!this.enabled) return
    this.pushSpan({
      ...span,
      attributes: span.attributes.map(normalizeAttribute),
    })
  }

  private pushSpan(span: RecordedSpan): void {
    if (this.spans.length >= MAX_SPANS) {
      this.droppedSpans += 1
      this.spans.shift()
    }
    this.spans.push(span)
  }

  // ── logs ──────────────────────────────────────────────────────────────────

  /**
   * Queues a structured OTLP log record (shipped to `/v1/logs`), automatically
   * attaching the active `traceId`/`spanId` when called inside a traced request.
   */
  recordLog(input: LogRecordInput): void {
    if (!this.enabled || this.closed) return
    const ctx = this.storage.getStore()
    const timeUnixNano =
      input.timestampMs !== undefined
        ? String(BigInt(Math.round(input.timestampMs * 1e6)))
        : this.nowNanos()
    const record: RecordedLog = {
      timeUnixNano,
      observedTimeUnixNano: this.nowNanos(),
      severityNumber: input.severityNumber,
      severityText: input.severityText,
      body: input.body,
      ...(ctx ? { traceId: ctx.traceId, spanId: ctx.spanId } : {}),
      attributes: Object.entries(input.attributes ?? {}).map(([key, value]) => ({
        key,
        value: encodeOtlpValue(value),
      })),
    }
    if (this.logs.length >= MAX_LOGS) {
      this.droppedLogs += 1
      this.logs.shift()
    }
    this.logs.push(record)
  }

  // ── metrics ───────────────────────────────────────────────────────────────

  incrementCounter(name: string, by = 1, attributes: Record<string, AttributeValue> = {}): void {
    if (!this.enabled) return
    const series = this.seriesOf(name, 'counter', attributes)
    series.value += by
    series.count += 1
    series.timeUnixNano = this.nowNanos()
  }

  setGauge(name: string, value: number, attributes: Record<string, AttributeValue> = {}): void {
    if (!this.enabled) return
    const series = this.seriesOf(name, 'gauge', attributes)
    series.value = value
    series.timeUnixNano = this.nowNanos()
  }

  recordDurationMs(name: string, ms: number, attributes: Record<string, AttributeValue> = {}): void {
    if (!this.enabled) return
    const series = this.seriesOf(name, 'histogram', attributes)
    const bucket = series.bounds.findIndex((bound) => ms <= bound)
    const index = bucket === -1 ? series.bounds.length : bucket
    series.buckets[index] = (series.buckets[index] ?? 0) + 1
    series.count += 1
    series.sum += ms
    series.timeUnixNano = this.nowNanos()
  }

  private seriesOf(
    name: string,
    kind: Series['kind'],
    attributes: Record<string, AttributeValue>,
  ): Series {
    const key = `${name}|${JSON.stringify(attributes)}`
    const existing = this.series.get(key)
    if (existing !== undefined) return existing
    if (this.series.size >= MAX_SERIES) {
      // Drop the oldest series rather than refuse the sample: a metric that
      // stops updating is a monitoring gap, not a correctness failure.
      const oldest = this.series.keys().next().value
      if (oldest !== undefined) this.series.delete(oldest)
    }
    const now = this.nowNanos()
    const fresh: Series = {
      kind,
      attributes: Object.entries(attributes).map(([k, v]) => ({
        key: k,
        value: encodeOtlpValue(v),
      })),
      value: 0,
      buckets: new Array(HISTOGRAM_BOUNDS.length + 1).fill(0),
      bounds: HISTOGRAM_BOUNDS,
      count: 0,
      sum: 0,
      startTimeUnixNano: now,
      timeUnixNano: now,
    }
    this.series.set(key, fresh)
    return fresh
  }

  private nowNanos(): string {
    return String(BigInt(Math.round(this.nowMs() * 1e6)))
  }

  // ── export ────────────────────────────────────────────────────────────────

  /**
   * Ships whatever is pending. Failures drop the batch and warn once per
   * consecutive-failure streak — telemetry, not ledger: at-most-once per
   * batch is the documented contract, and a collector that is down must never
   * slow a request path that has already moved on.
   */
  async flush(): Promise<void> {
    if (!this.enabled || this.closed) return
    await this.flushInternal()
  }

  private async flushInternal(): Promise<void> {
    if (!this.enabled) return
    const spans = this.spans.splice(0)
    const logs = this.logs.splice(0)
    const series = [...this.series.entries()]
    const failure = (where: string, error: unknown): void => {
      this.log.warn(
        {
          endpoint: this.endpoint,
          where,
          err: error,
          spans: spans.length,
          logs: logs.length,
          droppedSpans: this.droppedSpans,
          droppedLogs: this.droppedLogs,
        },
        'OTLP export failed; this batch is dropped',
      )
    }
    if (spans.length > 0) {
      try {
        await this.post('/v1/traces', encodeTraces(this.resourceAttributes, spans))
      } catch (error) {
        failure('traces', error)
      }
    }
    if (series.length > 0) {
      try {
        await this.post('/v1/metrics', encodeMetrics(this.resourceAttributes, series))
      } catch (error) {
        failure('metrics', error)
      }
    }
    if (logs.length > 0) {
      try {
        await this.post('/v1/logs', encodeLogs(this.resourceAttributes, logs))
      } catch (error) {
        failure('logs', error)
      }
    }
  }

  private async post(path: string, body: string): Promise<void> {
    const response = await fetch(`${this.endpoint}${path}`, {
      method: 'POST',
      headers: { ...this.extraHeaders, 'content-type': 'application/json' },
      body,
      signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
    })
    if (!response.ok) {
      throw new Error(`collector answered ${response.status}`)
    }
  }

  /** Last flush, then stop the timer. Idempotent (the second harness landmine). */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.timer !== undefined) clearInterval(this.timer)
    await this.flushInternal().catch(() => undefined)
  }
}

const noopSpan: SpanHandle = {
  error: () => undefined,
  setAttribute: () => undefined,
}

// ── OTLP/HTTP-JSON encoding (the stable protocol's JSON mapping) ────────────

function resource(attributes: OtlpAttribute[]): { attributes: OtlpAttribute[] } {
  return { attributes }
}

function encodeTraces(resourceAttributes: OtlpAttribute[], spans: RecordedSpan[]): string {
  return JSON.stringify({
    resourceSpans: [
      {
        resource: resource(resourceAttributes),
        scopeSpans: [
          {
            scope: { name: 'corevelos.api', version: '1' },
            spans: spans.map((span) => ({
              traceId: span.traceId,
              spanId: span.spanId,
              ...(span.parentSpanId === undefined ? {} : { parentSpanId: span.parentSpanId }),
              name: span.name,
              kind: span.kind,
              startTimeUnixNano: span.startTimeUnixNano,
              endTimeUnixNano: span.endTimeUnixNano,
              attributes: span.attributes.map(normalizeAttribute),
              status: span.status,
            })),
          },
        ],
      },
    ],
  })
}

function encodeLogs(resourceAttributes: OtlpAttribute[], logs: RecordedLog[]): string {
  return JSON.stringify({
    resourceLogs: [
      {
        resource: resource(resourceAttributes),
        scopeLogs: [
          {
            scope: { name: 'corevelos.api', version: '1' },
            logRecords: logs.map((record) => ({
              timeUnixNano: record.timeUnixNano,
              observedTimeUnixNano: record.observedTimeUnixNano,
              severityNumber: record.severityNumber,
              severityText: record.severityText,
              body: { stringValue: record.body },
              ...(record.traceId ? { traceId: record.traceId } : {}),
              ...(record.spanId ? { spanId: record.spanId } : {}),
              attributes: record.attributes,
            })),
          },
        ],
      },
    ],
  })
}

function encodeMetrics(
  resourceAttributes: OtlpAttribute[],
  series: [string, Series][],
): string {
  const metrics = series.map(([composite, s]) => {
    const name = composite.split('|')[0]!
    if (s.kind === 'histogram') {
      return {
        name,
        histogram: {
          dataPoints: [
            {
              attributes: s.attributes,
              startTimeUnixNano: s.startTimeUnixNano,
              timeUnixNano: s.timeUnixNano,
              count: String(s.count),
              sum: s.sum,
              bucketCounts: s.buckets.map(String),
              explicitBounds: s.bounds,
            },
          ],
          aggregationTemporality: 2,
        },
      }
    }
    if (s.kind === 'gauge') {
      return {
        name,
        gauge: {
          dataPoints: [
            { attributes: s.attributes, timeUnixNano: s.timeUnixNano, asDouble: s.value },
          ],
        },
      }
    }
    return {
      name,
      sum: {
        dataPoints: [
          {
            attributes: s.attributes,
            startTimeUnixNano: s.startTimeUnixNano,
            timeUnixNano: s.timeUnixNano,
            asInt: s.value,
          },
        ],
        aggregationTemporality: 2,
        isMonotonic: true,
      },
    }
  })
  return JSON.stringify({
    resourceMetrics: [
      {
        resource: resource(resourceAttributes),
        scopeMetrics: [{ scope: { name: 'corevelos.api', version: '1' }, metrics }],
      },
    ],
  })
}
