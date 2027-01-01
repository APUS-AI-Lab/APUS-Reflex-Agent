/** Compare Cordis services by implementation identity. */
import { symbols } from '@deepseek-ai/cordis'

/**
 * Compare two service references after removing Cordis tracing proxies.
 * @param left - first service reference, possibly a per-call proxy.
 * @param right - second service reference, possibly a per-call proxy.
 * @returns whether both references name the same implementation; two absent values are equal.
 */
export function sameService<T>(left: T | undefined, right: T | undefined): boolean {
  if (left === undefined || right === undefined) return left === right
  const tracedLeft = left as T & { readonly [symbols.original]?: T }
  const tracedRight = right as T & { readonly [symbols.original]?: T }
  return (tracedLeft[symbols.original] ?? left) === (tracedRight[symbols.original] ?? right)
}
