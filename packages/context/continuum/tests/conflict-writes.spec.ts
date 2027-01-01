import { describe, expect, it } from 'vitest'
import { ConflictWrites } from '../src/conflict-writes.ts'

interface Deferred {
  readonly promise: Promise<void>
  readonly resolve: () => void
  readonly reject: (error: unknown) => void
}

function deferred(): Deferred {
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function drain(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

describe('ConflictWrites', () => {
  it('keeps multiple unflushed entries per owner instead of overwriting the slot', async () => {
    const ran: Array<[string, number]> = []
    const queue = new ConflictWrites<{ id: string }, number>(4, 2, async (owner, item) => {
      ran.push([owner.id, item])
    }, () => {})
    const a = { id: 'a' }
    expect(queue.enqueue(a, 1, 11)).toBe(true)
    expect(queue.enqueue(a, 2, 12)).toBe(true)
    await drain()
    expect(ran).toEqual([])
    queue.flush(a, 1)
    await drain()
    expect(ran).toEqual([['a', 11]])
    queue.flush(a, 2)
    await drain()
    expect(ran).toEqual([['a', 11], ['a', 12]])
  })

  it('runs the same owner serially and keeps queued work while busy', async () => {
    const gates = new Map<number, Deferred>()
    const started: number[] = []
    let active = 0
    let peak = 0
    const queue = new ConflictWrites<object, number>(4, 2, async (_owner, item) => {
      started.push(item)
      active += 1
      peak = Math.max(peak, active)
      const gate = deferred()
      gates.set(item, gate)
      await gate.promise
      active -= 1
    }, () => {})
    const a = {}
    queue.enqueue(a, 1, 1)
    queue.enqueue(a, 2, 2)
    queue.flush(a, 2)
    await drain()
    expect(started).toEqual([1])
    gates.get(1)?.resolve()
    await drain()
    expect(started).toEqual([1, 2])
    expect(peak).toBe(1)
    gates.get(2)?.resolve()
    await drain()
  })

  it('deduplicates by owner and seq across different owners', async () => {
    const ran: Array<[string, number]> = []
    const queue = new ConflictWrites<{ id: string }, number>(4, 2, async (owner, item) => {
      ran.push([owner.id, item])
    }, () => {})
    const a = { id: 'a' }
    const b = { id: 'b' }
    expect(queue.enqueue(a, 5, 1)).toBe(true)
    expect(queue.enqueue(a, 5, 2)).toBe(false)
    expect(queue.enqueue(b, 5, 3)).toBe(true)
    queue.flush(a, 5)
    queue.flush(b, 5)
    await drain()
    expect(ran).toEqual([['a', 1], ['b', 3]])
  })

  it('rejects at total capacity instead of overwriting pending entries', async () => {
    const gates = new Map<number, Deferred>()
    const started: number[] = []
    const queue = new ConflictWrites<object, number>(2, 1, async (_owner, item) => {
      started.push(item)
      const gate = deferred()
      gates.set(item, gate)
      await gate.promise
    }, () => {})
    const a = {}
    const b = {}
    expect(queue.enqueue(a, 1, 1)).toBe(true)
    expect(queue.enqueue(b, 1, 2)).toBe(true)
    queue.flush(a, 1)
    queue.flush(b, 1)
    await drain()
    // One in-flight plus one queued already fill the capacity.
    expect(queue.enqueue(a, 2, 3)).toBe(false)
    expect(started).toEqual([1])
    gates.get(1)?.resolve()
    await drain()
    expect(started).toEqual([1, 2])
    expect(queue.enqueue(a, 2, 3)).toBe(true)
    gates.get(2)?.resolve()
    await drain()
  })

  it('releases only the confirmed prefix and ignores sequences beyond the watermark', async () => {
    const started: number[] = []
    const queue = new ConflictWrites<object, number>(4, 2, async (_owner, item) => {
      started.push(item)
      await Promise.resolve()
    }, () => {})
    const a = {}
    queue.enqueue(a, 1, 1)
    queue.enqueue(a, 2, 2)
    queue.enqueue(a, 3, 3)
    queue.flush(a, 2)
    await drain()
    expect(started).toEqual([1, 2])
    queue.flush(a, 0)
    await drain()
    expect(started).toEqual([1, 2])
    queue.flush(a, 3)
    await drain()
    expect(started).toEqual([1, 2, 3])
    const unknown = {}
    queue.flush(unknown, 10)
    expect(queue.enqueue(unknown, 4, 4)).toBe(true)
    queue.flush(unknown, 4)
    await drain()
    expect(started).toEqual([1, 2, 3, 4])
  })

  it('holds the prefix at the first unconfirmed sequence', async () => {
    const started: number[] = []
    const queue = new ConflictWrites<object, number>(4, 2, async (_owner, item) => {
      started.push(item)
    }, () => {})
    const a = {}
    queue.enqueue(a, 3, 3)
    queue.flush(a, 2)
    await drain()
    expect(started).toEqual([])
    queue.flush(a, 3)
    await drain()
    expect(started).toEqual([3])
  })

  it('limits concurrency across owners while keeping each owner serial', async () => {
    const gates = new Map<number, Deferred>()
    const started: number[] = []
    let active = 0
    let peak = 0
    const queue = new ConflictWrites<object, number>(8, 2, async (_owner, item) => {
      started.push(item)
      active += 1
      peak = Math.max(peak, active)
      const gate = deferred()
      gates.set(item, gate)
      await gate.promise
      active -= 1
    }, () => {})
    const owners = [{}, {}, {}]
    owners.forEach((owner, index) => {
      queue.enqueue(owner, 1, index * 10 + 1)
      queue.enqueue(owner, 2, index * 10 + 2)
      queue.flush(owner, 2)
    })
    await drain()
    expect(peak).toBe(2)
    expect(started).toEqual([1, 11])
    gates.get(1)?.resolve()
    await drain()
    expect(started).toEqual([1, 11, 2])
    expect(peak).toBe(2)
    gates.get(11)?.resolve()
    await drain()
    expect(started).toEqual([1, 11, 2, 12])
    gates.get(2)?.resolve()
    await drain()
    expect(started).toEqual([1, 11, 2, 12, 21])
    expect(peak).toBe(2)
    gates.get(12)?.resolve()
    await drain()
    gates.get(21)?.resolve()
    await drain()
  })

  it('cancel clears undispatched entries and aborts in-flight work of that owner only', async () => {
    const signals = new Map<number, AbortSignal>()
    const gates = new Map<number, Deferred>()
    const started: number[] = []
    const queue = new ConflictWrites<object, number>(4, 2, async (_owner, item, signal) => {
      started.push(item)
      signals.set(item, signal)
      const gate = deferred()
      gates.set(item, gate)
      await gate.promise
    }, () => {})
    const a = {}
    const b = {}
    queue.enqueue(a, 1, 1)
    queue.enqueue(a, 2, 2)
    queue.flush(a, 2)
    queue.enqueue(b, 1, 3)
    queue.flush(b, 1)
    await drain()
    expect(started).toEqual([1, 3])
    queue.cancel(a)
    expect(signals.get(1)?.aborted).toBe(true)
    expect(signals.get(3)?.aborted).toBe(false)
    gates.get(1)?.resolve()
    await drain()
    expect(started).toEqual([1, 3])
    expect(queue.enqueue(a, 2, 4)).toBe(true)
    queue.flush(a, 2)
    await drain()
    expect(started).toEqual([1, 3, 4])
    gates.get(4)?.resolve()
    gates.get(3)?.resolve()
    await drain()
    queue.cancel(a)
    queue.cancel(b)
  })

  it('reports failures without stalling later entries and contains a throwing reporter', async () => {
    const seen: unknown[] = []
    const started: number[] = []
    const queue = new ConflictWrites<object, number>(4, 1, async (_owner, item) => {
      started.push(item)
      if (item === 1) throw new Error('async failure')
      if (item === 2) return Promise.reject(new Error('rejected'))
    }, (error) => {
      seen.push(error)
      throw new Error('reporter failed')
    })
    const a = {}
    queue.enqueue(a, 1, 1)
    queue.enqueue(a, 2, 2)
    queue.enqueue(a, 3, 3)
    queue.flush(a, 3)
    await drain()
    expect(started).toEqual([1, 2, 3])
    expect(seen).toHaveLength(2)
    expect((seen[0] as Error).message).toBe('async failure')
    expect((seen[1] as Error).message).toBe('rejected')
  })

  it('treats a synchronous throw from run as a reported failure', async () => {
    const seen: unknown[] = []
    const started: number[] = []
    const queue = new ConflictWrites<object, number>(2, 1, (_owner, item) => {
      started.push(item)
      if (item === 1) throw new Error('sync failure')
      return Promise.resolve()
    }, (error) => {
      seen.push(error)
    })
    const a = {}
    queue.enqueue(a, 1, 1)
    queue.enqueue(a, 2, 2)
    queue.flush(a, 2)
    await drain()
    expect(started).toEqual([1, 2])
    expect((seen[0] as Error).message).toBe('sync failure')
    expect(seen).toHaveLength(1)
  })

  it('keeps a cancelled in-flight entry until it settles before running the next one', async () => {
    const gates = new Map<number, Deferred>()
    const started: number[] = []
    const queue = new ConflictWrites<object, number>(4, 1, async (_owner, item) => {
      started.push(item)
      const gate = deferred()
      gates.set(item, gate)
      await gate.promise
    }, () => {})
    const a = {}
    queue.enqueue(a, 1, 1)
    queue.flush(a, 1)
    await drain()
    expect(started).toEqual([1])
    queue.cancel(a)
    expect(queue.enqueue(a, 1, 9)).toBe(false)
    expect(queue.enqueue(a, 2, 2)).toBe(true)
    queue.flush(a, 2)
    await drain()
    expect(started).toEqual([1])
    gates.get(1)?.resolve()
    await drain()
    expect(started).toEqual([1, 2])
    gates.get(2)?.resolve()
    await drain()
  })

  it('close stops accepting entries, cancels queued work, and waits for in-flight settlement', async () => {
    const signals = new Map<number, AbortSignal>()
    const gates = new Map<number, Deferred>()
    const started: number[] = []
    const queue = new ConflictWrites<object, number>(4, 1, async (_owner, item, signal) => {
      started.push(item)
      signals.set(item, signal)
      const gate = deferred()
      gates.set(item, gate)
      await gate.promise
    }, () => {})
    const a = {}
    queue.enqueue(a, 1, 1)
    queue.enqueue(a, 2, 2)
    queue.flush(a, 2)
    await drain()
    expect(started).toEqual([1])
    let closed = false
    const closing = queue.close().then(() => { closed = true })
    expect(queue.enqueue(a, 3, 3)).toBe(false)
    expect(queue.close()).toBe(queue.close())
    await drain()
    expect(signals.get(1)?.aborted).toBe(true)
    expect(closed).toBe(false)
    gates.get(1)?.resolve()
    await closing
    expect(closed).toBe(true)
    expect(started).toEqual([1])
  })

  it('rejects non-positive capacities and concurrency limits', () => {
    const noop = async (): Promise<void> => {}
    expect(() => new ConflictWrites(0, 1, noop, () => {})).toThrow(RangeError)
    expect(() => new ConflictWrites(1, 0, noop, () => {})).toThrow(RangeError)
    expect(() => new ConflictWrites(1.5, 1, noop, () => {})).toThrow(RangeError)
  })
})
