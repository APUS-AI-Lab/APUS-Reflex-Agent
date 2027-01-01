import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { MemoryId } from '@deepseek-ai/dsh-continuum'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import ContinuumJevPlugin, { type ContinuumJev, type ContinuumJevConfig } from '../src/index.ts'
import type { JevRequest } from '@deepseek-ai/dsh-experimental-apus-dsh-jev-plugin'

const candidates = [
  { id: MemoryId('a'), label: 'A', excerpt: 'alpha', score: 0.8, tags: [] },
  { id: MemoryId('b'), label: 'B', excerpt: 'beta', score: 0.4, tags: [] },
] as const
const input = { isCurrent: () => true, query: 'which memory?', candidates }
const config = {
  mode: 'active', selection: 'threshold', timeoutMs: 2000, maxRequestBytes: 131_072, sessionDataClasses: ['workspace'],
  privacyPolicy: { mode: 'controlled', approvedRemoteIds: ['fake'], approvedRemoteDataClasses: ['workspace'] },
} satisfies ContinuumJevConfig
const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())) })

function provider(): ContinuumJev & { calls: JevRequest[] } {
  const calls: JevRequest[] = []
  return {
    calls,
    resolve: request => ({ ...request, providerId: 'fake', model: 'fake-model', effort: 'high' }),
    providerInfo: () => undefined,
    decide: async (request) => {
      calls.push(request)
      return { kind: 'ok', spec: { ...request, providerId: 'fake', model: 'fake-model' }, response: {
        model: 'fake-model', answers: Object.fromEntries(Object.keys(request.questions).map((key, index) =>
          [key, { type: 'noul', noul: index === 0 ? 0.1 : 0.9 }])),
      } }
    },
  }
}

function reverseKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseKeys)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reverseKeys(item)]))
}

describe('prepared-receipt durability checkpoint', () => {
  it.each(['elapsed', 'active-time'] as const)('checks the %s budget again after a long tool run', async (recallClock) => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('tool-interval'))
    const jev = provider()
    ctx.provide('jev', jev as never)
    ctx.provide('sessionPersistence', { open: async () => ({
      read: async (offset: number, length: number) => ({ events: session.snapshotEvents().slice(offset, offset + length) }),
      [Symbol.asyncDispose]: async () => {},
    }) } as never)
    await ctx.plugin(ContinuumJevPlugin, { ...config, recallClock, maxRecallQuestions: 4, recallTimeoutMs: 30000 })
    const selector = ctx.get('continuumMemorySelector')!
    const agent = { session } as Agent
    const read = async () => {
      const close = selector.beginRecall?.(agent, 1)
      try { return await selector.select(agent, input, new AbortController().signal) } finally { close?.() }
    }
    let now = 0
    const timer = vi.spyOn(performance, 'now').mockImplementation(() => now)
    try {
      session.append('turn/start', { turn: 1 })
      expect((await read()).selectedIds).toEqual(['b'])
      now += 90000
      if (recallClock === 'elapsed') {
        expect((await read()).failure).toBe('deadline')
        expect(jev.calls).toHaveLength(1)
      } else {
        expect((await read()).selectedIds).toEqual(['b'])
        expect((await read()).failure).toBe('question-budget')
        expect(jev.calls).toHaveLength(2)
      }
    } finally { timer.mockRestore() }
  })

  it.each([undefined, 30_000])('accounts for routing and expansion once with an explicit or inherited deadline (%s)', async (recallTimeoutMs) => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const jev = provider()
    const decide = jev.decide
    jev.decide = async (request) => {
      if (!request.questions.m0) return decide(request)
      jev.calls.push(request)
      const answers = Object.fromEntries(Object.keys(request.questions).map(key => [key, {
        type: 'choice' as const, choice: 'keep', confidence: 0.9, probabilities: { keep: 0.9, drop: 0.1 },
      }]))
      return { kind: 'ok', spec: jev.resolve(request), response: { model: 'fake-model', answers } }
    }
    ctx.provide('jev', jev as never)
    const session = ctx.sessions.create(SessionId('deadline'))
    ctx.provide('sessionPersistence', {
      open: async () => ({
        read: async (offset: number, length: number) => ({ events: session.snapshotEvents().slice(offset, offset + length) }),
        [Symbol.asyncDispose]: async () => {},
      }),
    } as never)
    await ctx.plugin(ContinuumJevPlugin, { ...config, timeoutMs: 180_000, selection: 'rank', evidenceSelection: true,
      ...(recallTimeoutMs ? { recallTimeoutMs } : {}) })
    let now = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    try {
      const result = await ctx.get('continuumMemorySelector')!.select({ session } as Agent, {
        ...input, targets: [{ text: input.query, purposes: ['fact'] }],
        expandL1: async () => {
          now = 41_000
          return { candidates: [], evidence: { status: 'ranked', offered: 0, matched: 0, compensated: 0, rows: [] } }
        },
      }, new AbortController().signal)
      if (recallTimeoutMs) {
        expect(result).toMatchObject({ failure: 'deadline', selectedIds: [] })
        expect(jev.calls.some(call => call.questions.m0)).toBe(false)
      } else {
        expect(result.selectedIds).toEqual(['a', 'b'])
        expect(jev.calls.filter(call => call.questions.m0)).toHaveLength(1)
      }
    } finally { clock.mockRestore() }
  })

  it('runs independent relevance pages under one allowance and merges reversed responses in candidate order', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('parallel-selection'))
    const jev = provider()
    const first = Promise.withResolvers<undefined>()
    const pages: string[][] = []
    const reads: number[] = []
    ctx.provide('sessionPersistence', { open: async () => ({
      read: async (offset: number, length: number) => {
        reads.push(length)
        return { events: session.snapshotEvents().slice(offset, offset + length) }
      },
      [Symbol.asyncDispose]: async () => {},
    }) } as never)
    jev.decide = async (request) => {
      const keys = Object.keys(request.questions)
      pages.push(keys)
      if (request.questions.m0) await first.promise
      const answers = Object.fromEntries(keys.map(key => [key, { type: 'choice' as const, choice: 'keep', confidence: 0.9,
        probabilities: { keep: 0.9, drop: 0.1 } }]))
      return { kind: 'ok', spec: jev.resolve(request), response: { model: 'fake-model', answers } }
    }
    ctx.provide('jev', { ...jev, sessionScheduling: true } as never)
    await ctx.plugin(ContinuumJevPlugin, { ...config, selection: 'rank', evidenceSelection: true,
      relevanceConcurrency: 2, maxRecallQuestions: 32, maxCandidates: 32, maxRerankCandidates: 32 })
    const rows = Array.from({ length: 34 }, (_, i) => ({ ...candidates[0], id: MemoryId(`row-${i}`) }))
    const result = ctx.get('continuumMemorySelector')!.select({ session } as Agent, {
      ...input, candidates: rows, targets: [{ text: 'test', purposes: ['fact'] }],
    }, new AbortController().signal)
    try {
      await vi.waitFor(() => { expect(pages).toHaveLength(2) })
    } finally { first.resolve(undefined) }
    const selection = await result
    expect(pages.map(page => page.length)).toEqual([16, 16])
    expect(reads).toEqual([2])
    expect(selection.selectedIds).toEqual(rows.slice(0, 32).map(row => row.id))
  })

  it.each([['m0', 'success'], ['m16', 'success'], ['m0', 'retention'], ['m0', 'failed'], ['m0', 'cancelled']] as const)(
    'bounds refills behind slow page %s and commits only the confirmed prefix (%s)', async (slow, status) => {
      const ctx = new Context()
      contexts.push(ctx)
      await ctx.plugin(SessionStore)
      const session = ctx.sessions.create(SessionId('rolling-selection'))
      const jev = provider()
      const release = Promise.withResolvers<undefined>()
      const controller = new AbortController()
      const pages: string[][] = []
      const verified = new Set<string>()
      let running = 0
      let peak = 0
      ctx.provide('sessionPersistence', { open: async () => ({
        read: async (offset: number, length: number) => {
          const events = session.snapshotEvents().slice(offset, offset + length)
          for (const event of events) {
            if (event.type !== 'continuum/memory-decision') continue
            for (const key of Object.keys(event.data.evaluation?.request?.questions ?? {})) verified.add(key)
          }
          return { events }
        },
        [Symbol.asyncDispose]: async () => {},
      }) } as never)
      jev.decide = async (request) => {
        const keys = Object.keys(request.questions)
        if (!keys[0]?.startsWith('m')) return { kind: 'ok', spec: jev.resolve(request), response: { model: 'fake-model',
          answers: Object.fromEntries(keys.map(key => [key, { type: 'noul' as const, noul: 0.05 }])) } }
        expect(keys.every(key => verified.has(key))).toBe(true)
        pages.push(keys)
        peak = Math.max(peak, ++running)
        try {
          if (request.questions[slow]) {
            await release.promise
            if (status === 'failed') return { kind: 'unknown', spec: jev.resolve(request),
              failure: { code: 'transport', message: 'offline' } }
          }
          const answers = Object.fromEntries(keys.map(key => [key, { type: 'choice' as const, choice: 'keep', confidence: 0.9,
            probabilities: { keep: 0.9, drop: 0.1 } }]))
          return { kind: 'ok', spec: jev.resolve(request), response: { model: 'fake-model', answers } }
        } finally { running-- }
      }
      ctx.provide('jev', { ...jev, sessionScheduling: true } as never)
      await ctx.plugin(ContinuumJevPlugin, { ...config, selection: 'rank', evidenceSelection: true,
        relevanceConcurrency: 2, maxRecallQuestions: status === 'failed' || status === 'cancelled' ? 80 : 48 })
      const rows = Array.from({ length: 81 }, (_, i) => ({ ...candidates[0], id: MemoryId(`item-${i}`), excerpt: `item ${i}` }))
      const selector = ctx.get('continuumMemorySelector')!
      const agent = { session } as Agent
      const retentionLimit = status === 'retention' ? 34 : 80
      const result = selector.select(agent, { ...input, evidencePlan: true, retentionLimit,
        candidates: rows, targets: [{ text: input.query, purposes: ['fact'] }] }, controller.signal)
      let startedBeforeRelease: string[] = []
      try {
        await vi.waitFor(() => { expect(pages).toHaveLength(3) }, { timeout: 600, interval: 5 })
        startedBeforeRelease = pages.map(page => page[0]!)
        if (status === 'cancelled') controller.abort(new Error('cancel pending ranking'))
      } finally {
        release.resolve(undefined)
        await Promise.allSettled([result])
      }
      expect(startedBeforeRelease).toEqual(['m0', 'm16', 'm32'])
      expect(peak).toBe(2)
      expect(running).toBe(0)
      expect(pages.flat()).toEqual(rows.slice(0, Math.min(retentionLimit, 48)).map((_, i) => `m${i}`))
      if (status === 'cancelled') {
        await expect(result).rejects.toThrow('cancel pending ranking')
        return
      }
      const selected = await result
      if (status === 'failed') expect(selected.failure).toBe('transport')
      if (status === 'retention') expect(selected.failure).toBe('retention-limit')
      const completed = status === 'failed' ? 0 : Math.min(retentionLimit, 48)
      expect(selected.selectedIds).toEqual(rows.slice(0, completed).map(row => row.id))
      expect(selected.evaluation?.unscoredIds).toEqual(rows.slice(completed).map(row => row.id))
      if (status === 'success') expect((await selector.select(agent, input, new AbortController().signal)).failure).toBe('question-budget')
      expect(pages).toHaveLength(3)
    })

  it('stops a rolling refill still waiting for durable confirmation when the preceding request fails', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('rolling-refusal'))
    const jev = provider()
    const release = Promise.withResolvers<undefined>()
    const reads: number[] = []
    const sent: string[] = []
    ctx.provide('sessionPersistence', { open: async () => ({
      read: async (offset: number, length: number) => {
        reads.push(length)
        if (reads.length === 2) {
          release.resolve(undefined)
          await new Promise<void>(resolve => setImmediate(resolve))
        }
        return { events: session.snapshotEvents().slice(offset, offset + length) }
      },
      [Symbol.asyncDispose]: async () => {},
    }) } as never)
    jev.decide = async (request) => {
      const keys = Object.keys(request.questions)
      sent.push(keys[0]!)
      if (request.questions.m16) {
        await release.promise
        return { kind: 'unknown', spec: jev.resolve(request), failure: { code: 'transport', message: 'offline' } }
      }
      const answers = Object.fromEntries(keys.map(key => [key, { type: 'choice' as const, choice: 'keep', confidence: 0.9,
        probabilities: { keep: 0.9, drop: 0.1 } }]))
      return { kind: 'ok', spec: jev.resolve(request), response: { model: 'fake-model', answers } }
    }
    ctx.provide('jev', { ...jev, sessionScheduling: true } as never)
    await ctx.plugin(ContinuumJevPlugin, { ...config, selection: 'rank', evidenceSelection: true,
      relevanceConcurrency: 2, maxRecallQuestions: 64 })
    const rows = Array.from({ length: 64 }, (_, i) => ({ ...candidates[0], id: MemoryId(`row-${i}`), excerpt: `row ${i}` }))
    const selector = ctx.get('continuumMemorySelector')!
    const result = await selector.select({ session } as Agent, { ...input, evidencePlan: true, candidates: rows,
      targets: [{ text: input.query, purposes: ['fact'] }] }, new AbortController().signal)
    expect(reads).toEqual([2, 1])
    expect(sent).toEqual(['m0', 'm16'])
    expect(result.failure).toBe('transport')
    expect(result.selectedIds).toEqual(rows.slice(0, 16).map(row => row.id))
    expect(result.evaluation?.unscoredIds).toEqual(rows.slice(16).map(row => row.id))
  })

  it('never ranks a later page past a failed one or starts a third page on failure', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('failed-page'))
    const jev = provider()
    const seen: string[] = []
    const later = Promise.withResolvers<undefined>()
    jev.decide = async (request) => {
      seen.push(Object.keys(request.questions)[0]!)
      if (request.questions.m0) {
        await later.promise
        return { kind: 'unknown', spec: jev.resolve(request), failure: { code: 'transport', message: 'offline' } }
      }
      later.resolve(undefined)
      const answers = Object.fromEntries(Object.keys(request.questions).map(key => [key, {
        type: 'choice' as const, choice: 'keep', confidence: 0.9, probabilities: { keep: 0.9, drop: 0.1 },
      }]))
      return { kind: 'ok', spec: jev.resolve(request), response: { model: 'fake-model', answers } }
    }
    ctx.provide('jev', { ...jev, sessionScheduling: true } as never)
    ctx.provide('sessionPersistence', { open: async () => ({
      read: async (offset: number, length: number) => ({ events: session.snapshotEvents().slice(offset, offset + length) }),
      [Symbol.asyncDispose]: async () => {},
    }) } as never)
    await ctx.plugin(ContinuumJevPlugin, { ...config, selection: 'rank', evidenceSelection: true, relevanceConcurrency: 2 })
    const result = await ctx.get('continuumMemorySelector')!.select({ session } as Agent, {
      ...input, candidates: Array.from({ length: 33 }, (_, i) => ({ ...candidates[0], id: MemoryId(`row-${i}`) })),
      targets: [{ text: 'test', purposes: ['fact'] }],
    }, new AbortController().signal)
    expect(result).toMatchObject({ failure: 'transport', selectedIds: [] })
    expect(seen).toEqual(['m0', 'm16'])
  })

  it('sends neither relevance page when the durable readback changed one prepared request', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('corrupt-page'))
    const jev = provider()
    ctx.provide('jev', { ...jev, sessionScheduling: true } as never)
    ctx.provide('sessionPersistence', { open: async () => ({
      read: async (offset: number, length: number) => ({
        events: session.snapshotEvents().slice(offset, offset + length).map((event, i) =>
          i || event.type !== 'continuum/memory-decision' ? event : {
            ...event, data: { ...event.data, evaluation: { ...event.data.evaluation, request: null } },
          }),
      }),
      [Symbol.asyncDispose]: async () => {},
    }) } as never)
    await ctx.plugin(ContinuumJevPlugin, { ...config, selection: 'rank', evidenceSelection: true, relevanceConcurrency: 2 })
    const result = await ctx.get('continuumMemorySelector')!.select({ session } as Agent, {
      ...input, candidates: Array.from({ length: 20 }, (_, i) => ({ ...candidates[0], id: MemoryId(`row-${i}`) })),
      targets: [{ text: 'test', purposes: ['fact'] }],
    }, new AbortController().signal)
    expect(jev.calls).toEqual([])
    expect(result.selectedIds).toEqual([])
    expect(result.failure).toBe('persistence-unavailable')
  })

  it.each([false, true])('charges native threshold labels by question and checks their readback (corrupt: %s)', async (corrupt) => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('native-classification'))
    const pages: string[][] = []
    const jev: ContinuumJev = {
      ...provider(), sessionScheduling: true, nativeNoulBatch: true, nativeNoulParity: true,
      providerInfo: () => ({ id: 'fake', model: 'fake-model', endpoint: 'http://localhost' }),
      fitsNoulBatch: () => true,
      async scoreNoulBatch(request) {
        const keys = Object.keys(request.questions)
        pages.push(keys)
        const scores = keys.map(id => ({ id, yes: id === 'q0_direct0' ? 0.9 : 0.1, no: id === 'q0_direct0' ? 0.1 : 0.9 }))
        return { model: request.model, scores, usage: { inputTokens: 28, outputTokens: 0 } }
      },
    }
    ctx.provide('jev', jev as never)
    ctx.provide('sessionPersistence', { open: async () => ({
      read: async (offset: number, length: number) => ({
        events: session.snapshotEvents().slice(offset, offset + length).map(event => corrupt
          && event.type === 'continuum/memory-decision' && event.data.evaluation?.stage === 'classification'
          ? { ...event, data: { ...event.data, evaluation: { ...event.data.evaluation, request: null } } } : event),
      }),
      [Symbol.asyncDispose]: async () => {},
    }) } as never)
    await ctx.plugin(ContinuumJevPlugin, { ...config, evidenceSelection: true, nativeEvidenceClassification: true, maxRecallQuestions: 7 })
    const select = () => ctx.get('continuumMemorySelector')!.select({ session } as Agent,
      { ...input, targets: [{ text: input.query, purposes: ['fact'] }] }, new AbortController().signal)
    const result = await select()
    expect(result.selectedIds).toEqual(['b'])
    if (corrupt) {
      expect(result.evaluation?.classification).toMatchObject({ kind: 'fallback', failure: 'persistence-unavailable' })
      expect(pages).toEqual([])
    } else {
      expect(pages).toEqual([['q0_direct0', 'q0_supplement0', 'q0_condition0', 'q0_counter0', 'q0_background0']])
      expect(result.evaluation?.annotations).toContainEqual({ target: 0, kind: 'direct', ids: ['b'] })
      expect((await select()).failure).toBe('question-budget')
    }
  })

  it('keeps the remaining turn allowance for a smaller search after a local refusal', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const jev = provider()
    ctx.provide('jev', jev as never)
    const session = ctx.sessions.create(SessionId('remaining'))
    ctx.provide('sessionPersistence', {
      open: async () => ({
        read: async (offset: number, length: number) => ({ events: session.snapshotEvents().slice(offset, offset + length) }),
        [Symbol.asyncDispose]: async () => {},
      }),
    } as never)
    await ctx.plugin(ContinuumJevPlugin, { ...config, routeAbove: 1, maxRecallQuestions: 1 })
    const agent = { session } as Agent
    const select = (rows: typeof input.candidates | [typeof candidates[0]]) =>
      ctx.get('continuumMemorySelector')!.select(agent, { ...input, candidates: rows }, new AbortController().signal)
    expect((await select(candidates)).failure).toBe('question-budget')
    expect((await select([candidates[0]])).outcome).toBe('jev')
    expect((await select([candidates[0]])).failure).toBe('question-budget')
    expect(jev.calls).toHaveLength(1)
  })

  it('accepts a receipt that becomes visible only after the first read', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const jev = provider()
    ctx.provide('jev', jev as never)
    const session = ctx.sessions.create(SessionId('checkpoint-retry'))
    let reads = 0
    ctx.provide('sessionPersistence', {
      open: async () => ({
        read: async (offset: number, length: number) => {
          reads += 1
          if (reads === 1) return { events: [] }
          return { events: session.snapshotEvents().slice(offset, offset + length) }
        },
        close: async () => {},
        [Symbol.asyncDispose]: async () => {},
      }),
    } as never)
    await ctx.plugin(ContinuumJevPlugin, config)

    const result = await ctx.get('continuumMemorySelector')!.select({ session } as Agent, input, new AbortController().signal)

    expect(result.outcome).toBe('jev')
    expect(jev.calls).toHaveLength(1)
    expect(reads).toBeGreaterThan(1)
  })

  it('accepts the same receipt identity when the durable copy has a different field order', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const jev = provider()
    ctx.provide('jev', jev as never)
    const session = ctx.sessions.create(SessionId('checkpoint-field-order'))
    ctx.provide('sessionPersistence', {
      open: async () => ({
        read: async (offset: number, length: number) => ({
          events: session.snapshotEvents().slice(offset, offset + length).map(event => reverseKeys(event)),
        }),
        close: async () => {},
        [Symbol.asyncDispose]: async () => {},
      }),
    } as never)
    await ctx.plugin(ContinuumJevPlugin, config)

    const result = await ctx.get('continuumMemorySelector')!.select({ session } as Agent, input, new AbortController().signal)

    expect(result.outcome).toBe('jev')
    expect(jev.calls).toHaveLength(1)
  })

  it('still refuses to dispatch when the durable event has a different identity', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const jev = provider()
    ctx.provide('jev', jev as never)
    const session = ctx.sessions.create(SessionId('checkpoint-mismatch'))
    ctx.provide('sessionPersistence', {
      open: async () => ({
        read: async (offset: number, length: number) => ({
          events: session.snapshotEvents().slice(offset, offset + length).map(event => ({
            ...event,
            data: { ...event.data, phase: 'settled', evaluation: { ...(event.data as { evaluation?: object }).evaluation, phase: 'settled' } },
          })),
        }),
        close: async () => {},
        [Symbol.asyncDispose]: async () => {},
      }),
    } as never)
    await ctx.plugin(ContinuumJevPlugin, config)

    const result = await ctx.get('continuumMemorySelector')!.select({ session } as Agent, input, new AbortController().signal)

    expect(result).toMatchObject({ outcome: 'unknown', failure: 'persistence-unavailable' })
    expect(jev.calls).toEqual([])
  })
})
