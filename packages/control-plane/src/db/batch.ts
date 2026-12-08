/** Drain every submitted query before a transaction can roll back or release its
 * connection. With pg pipelining these independent operations share a network
 * round trip, while PostgreSQL still executes them in submission order. */
export async function batchQueries<T extends readonly unknown[]>(queries: { [K in keyof T]: Promise<T[K]> }): Promise<T> {
  const results = await Promise.allSettled(queries)
  for (const result of results) if (result.status === 'rejected') throw result.reason
  return results.map(result => (result as PromiseFulfilledResult<unknown>).value) as unknown as T
}
