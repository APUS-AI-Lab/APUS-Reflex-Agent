/** Caller-owned diagnostics for a single Jev request. No observation data enters the wire payload. */
import { randomUUID } from 'node:crypto'

type Observer = (input: object, output: object, identity: {
  batchRef: string
  attemptId: string
  httpAttemptIds: readonly string[]
}) => void

// The plugin and selector may load separate source and release copies in the same host.
const key = Symbol.for('dsh.jev.dispatch-observers.v1')
const registry: typeof globalThis & { [key]?: WeakMap<AbortSignal, Observer> } = globalThis
const observers = registry[key] ??= new WeakMap<AbortSignal, Observer>()

/** Bind only a fresh, single-decision cancellation signal, never a turn or Session signal.
 * @param signal - Private cancellation signal of the decision.
 * @param observe - Receives one aggregate per scheduled group, including queue cancellations.
 */
export function bindJevDispatch(signal: AbortSignal, observe: Observer): void {
  observers.set(signal, observe)
}

/** Copy a decision binding to the cancellation signal shared by its split groups.
 * @param source - Original caller signal.
 * @param target - Private signal created for this split decision.
 */
export function bindSplitGroups(source: AbortSignal | undefined, target: AbortSignal): void {
  const observe = source && observers.get(source)
  if (observe) bindJevDispatch(target, observe)
}

/** Allocate the group's attempt before queueing. HTTP attempts are recorded separately at send time.
 * @param signal - Exact caller or split-group signal.
 * @returns A settlement callback only when the caller supplied a binding.
 */
export function dispatchEvidence(signal: AbortSignal | undefined) {
  const observe = signal && observers.get(signal)
  if (!observe) return
  const batchRef = randomUUID()
  const attemptId = randomUUID()
  return (input: object, output: object, httpAttemptIds: readonly string[]) => {
    try {
      observe(input, output, { batchRef, attemptId, httpAttemptIds })
    } catch {
      // An optional subscriber failure cannot replace the provider result.
    }
  }
}
