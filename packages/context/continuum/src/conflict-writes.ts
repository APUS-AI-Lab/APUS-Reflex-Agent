/** One queued or in-flight write, identified within its owner by the session event sequence. */
interface WriteEntry<Item> {
  readonly seq: number
  readonly item: Item
  ready: boolean
  running: boolean
  abort: AbortController | undefined
}

/** Pending writes of one owner; `confirmedThrough` is the highest flushed sequence. */
interface OwnerWrites<Item> {
  readonly entries: WriteEntry<Item>[]
  confirmedThrough: number
}

/**
 * Bounded write queue that runs at most one write per owner at a time and at most
 * `concurrency` writes across owners. Entries wait until `flush` confirms their
 * sequence, duplicates by owner and sequence are rejected, and a full queue rejects
 * new entries instead of overwriting pending ones.
 */
export class ConflictWrites<Owner extends object, Item> {
  private readonly capacity: number
  private readonly concurrency: number
  private readonly run: (owner: Owner, item: Item, signal: AbortSignal) => Promise<void>
  private readonly onFailure: (error: unknown) => void
  private readonly owners = new Map<Owner, OwnerWrites<Item>>()
  private readonly active = new Set<Promise<void>>()
  private size = 0
  private running = 0
  private closed = false
  private closing: Promise<void> | undefined

  /**
   * @param capacity - Maximum number of queued and in-flight entries across all owners; a positive safe integer.
   * @param concurrency - Maximum number of entries running at once across all owners; a positive safe integer.
   * @param run - Executes one entry; receives an abort signal cancelled by `cancel` or `close`.
   * @param onFailure - Receives each rejection from `run`; a throwing callback does not stall the queue.
   */
  constructor(
    capacity: number,
    concurrency: number,
    run: (owner: Owner, item: Item, signal: AbortSignal) => Promise<void>,
    onFailure: (error: unknown) => void,
  ) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError('capacity must be a positive safe integer')
    if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new RangeError('concurrency must be a positive safe integer')
    this.capacity = capacity
    this.concurrency = concurrency
    this.run = run
    this.onFailure = onFailure
  }

  /**
   * Queue an item for `owner`. A sequence already queued or in-flight for the same owner,
   * a full queue, and a closed queue are rejected without changing queued entries.
   * @param owner - Owner whose writes run serially.
   * @param seq - Session event sequence identifying the item within the owner.
   * @param item - Value passed to `run` when the entry is released and dispatched.
   * @returns whether the entry was queued.
   */
  enqueue(owner: Owner, seq: number, item: Item): boolean {
    if (this.closed || this.size >= this.capacity) return false
    const existing = this.owners.get(owner)
    if (existing?.entries.some(entry => entry.seq === seq) === true) return false
    let state = existing
    if (state === undefined) {
      state = { entries: [], confirmedThrough: Number.NEGATIVE_INFINITY }
      this.owners.set(owner, state)
    }
    state.entries.push({ seq, item, ready: seq <= state.confirmedThrough, running: false, abort: undefined })
    this.size += 1
    this.pump()
    return true
  }

  /**
   * Confirm all entries of `owner` whose sequence is at most `through`. Only the leading
   * contiguous prefix of entries up to `through` becomes eligible for dispatch.
   * @param owner - Owner whose durable prefix was flushed.
   * @param through - Highest confirmed session event sequence.
   */
  flush(owner: Owner, through: number): void {
    const state = this.owners.get(owner)
    if (state === undefined) return
    if (through > state.confirmedThrough) state.confirmedThrough = through
    for (const entry of state.entries) {
      if (entry.seq > state.confirmedThrough) break
      entry.ready = true
    }
    this.pump()
  }

  /**
   * Drop every undispatched entry of `owner` and abort its in-flight entry.
   * An aborted in-flight entry keeps its concurrency slot until `run` settles.
   * @param owner - Owner whose pending writes are cancelled.
   */
  cancel(owner: Owner): void {
    const state = this.owners.get(owner)
    if (state === undefined) return
    state.confirmedThrough = Number.NEGATIVE_INFINITY
    const kept: WriteEntry<Item>[] = []
    for (const entry of state.entries) {
      if (entry.running) {
        kept.push(entry)
        entry.abort?.abort()
      } else {
        this.size -= 1
      }
    }
    state.entries.splice(0, state.entries.length, ...kept)
    if (state.entries.length === 0) this.owners.delete(owner)
  }

  /**
   * Stop accepting entries, cancel every owner, and wait for all in-flight writes to settle.
   * @returns a promise that resolves once every cancelled in-flight write has settled.
   */
  close(): Promise<void> {
    this.closed = true
    this.closing ??= (async () => {
      for (const owner of [...this.owners.keys()]) this.cancel(owner)
      while (this.active.size > 0) await Promise.all([...this.active])
    })()
    return this.closing
  }

  private pump(): void {
    while (!this.closed && this.running < this.concurrency) {
      let dispatched = false
      for (const [owner, state] of this.owners) {
        if (state.entries.some(entry => entry.running)) continue
        const next = state.entries[0]
        if (next === undefined || !next.ready) continue
        this.start(owner, state, next)
        dispatched = true
        break
      }
      if (!dispatched) return
    }
  }

  private start(owner: Owner, state: OwnerWrites<Item>, entry: WriteEntry<Item>): void {
    entry.running = true
    const abort = new AbortController()
    entry.abort = abort
    this.running += 1
    const result = new Promise<void>((resolve) => {
      resolve(this.run(owner, entry.item, abort.signal))
    })
    const tracked = result.then(
      () => undefined,
      (error: unknown) => { this.report(error) },
    ).then(() => {
      this.active.delete(tracked)
      this.settle(owner, state, entry)
    })
    this.active.add(tracked)
  }

  private settle(owner: Owner, state: OwnerWrites<Item>, entry: WriteEntry<Item>): void {
    const index = state.entries.indexOf(entry)
    if (index >= 0) {
      state.entries.splice(index, 1)
      this.size -= 1
    }
    this.running -= 1
    if (state.entries.length === 0 && this.owners.get(owner) === state) this.owners.delete(owner)
    this.pump()
  }

  private report(error: unknown): void {
    try {
      this.onFailure(error)
    } catch (callbackError: unknown) {
      // A failing failure reporter must not stall the queue or skip later entries.
      void callbackError
    }
  }
}
