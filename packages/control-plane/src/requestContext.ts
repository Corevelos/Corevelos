import { AsyncLocalStorage } from 'node:async_hooks'

type Context = {
  memo: Map<string, Promise<unknown>>
  stages: Record<string, number>
  queries: number
  sqlMs: number
}
const context = new AsyncLocalStorage<Context>()
export function withoutRequestContext<T>(work: () => T): T {
  return context.exit(work)
}

export function enterRequestContext(done: () => void): void {
  context.run({ memo: new Map(), stages: {}, queries: 0, sqlMs: 0 }, done)
}
/** Share validation only within one authenticated request; never across users,
 * requests or background jobs. Financial observations are not memoized. */
export function requestMemo<T>(key: string, work: () => Promise<T>): Promise<T> {
  const current = context.getStore()
  if (!current) return work()
  const existing = current.memo.get(key)
  if (existing) return existing as Promise<T>
  const pending = work().catch((error) => {
    current.memo.delete(key)
    throw error
  })
  current.memo.set(key, pending)
  return pending
}
export async function measureSql<T>(work: () => Promise<T>): Promise<T> {
  const current = context.getStore(),
    start = performance.now()
  if (current) current.queries++
  try {
    return await work()
  } finally {
    if (current) current.sqlMs += performance.now() - start
  }
}
export function recordProvisioning(stages: Record<string, number>, durationMs: number): void {
  const current = context.getStore()
  if (current) current.stages = { ...current.stages, ...stages, total: durationMs }
}
/** Fixed, internal stage names only; never include user-controlled data. */
export async function measureProvisioning<T>(
  name:
    | 'vm_boot'
    | 'vm_describe'
    | 'vm_connect'
    | 'start_queue',
  work: () => Promise<T>,
): Promise<T> {
  const start = performance.now()
  try {
    return await work()
  } finally {
    const current = context.getStore()
    if (current) current.stages[name] = (current.stages[name] ?? 0) + performance.now() - start
  }
}
export function provisioningServerTiming(): string | undefined {
  const current = context.getStore()
  if (!current || current.stages.total === undefined) return undefined
  return [
    ...Object.entries(current.stages).map(([name, ms]) => `sandbox_${name};dur=${ms.toFixed(1)}`),
    `sandbox_sql;dur=${current.sqlMs.toFixed(1)}`,
    `sandbox_sql_queries;desc="${current.queries}"`,
  ].join(', ')
}
