import { lookup } from 'node:dns'
import type { LookupFunction } from 'node:net'

/** Retry only a temporary resolver failure, before TCP or SQL can start.
 * The pool's existing connection deadline still bounds the entire attempt. */
export function retryingLookup(resolve: LookupFunction = lookup as LookupFunction): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, options, (error, address, family) => {
      if (error?.code !== 'EAI_AGAIN') { callback(error, address, family); return }
      setTimeout(() => resolve(hostname, options, callback), 100)
    })
  }
}
