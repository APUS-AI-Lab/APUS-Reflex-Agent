import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import Jev from '../src/index.ts'

const decision = (prefix: string, count: number) => ({
  providerId: 'probe', state: { prefix },
  questions: Object.fromEntries(Array.from({ length: count }, (_, i) => [`${prefix}${i}`, { type: 'noul' as const }])),
})

it('shares the request limit across split and unsplit decisions and preserves answer order', async () => {
  const ctx = new Context()
  await ctx.plugin(Jev, { endpoint: 'http://localhost', model: 'default', questionsPerRequest: 2, maxConcurrentRequests: 2 })
  let active = 0
  let peak = 0
  const seen: string[] = []
  const dispose = ctx.jev.register({ info: { id: 'probe', model: 'test', endpoint: 'http://localhost' }, decide: async (request) => {
    const keys = Object.keys(request.questions)
    seen.push(...keys)
    active++
    peak = Math.max(active, peak)
    await new Promise(resolve => setTimeout(resolve, keys[0] === 'a0' ? 18 : 2))
    active--
    return { model: 'test', answers: Object.fromEntries(keys.map(key => [key, { type: 'noul' as const, noul: 0.9 }])) }
  } })
  try {
    const results = await Promise.all([ctx.jev.decide(decision('a', 5)), ctx.jev.decide(decision('b', 1))])
    expect(peak).toBe(2)
    expect(active).toBe(0)
    expect(seen.sort()).toEqual(['a0','a1','a2','a3','a4','b0'])
    expect(results.map(r => r.kind === 'ok' && Object.keys(r.response.answers))).toEqual([['a0','a1','a2','a3','a4'],['b0']])
  } finally { dispose(); await ctx.fiber.dispose() }
})

it('admits a foreground query before a queued split background decision without starving it', async () => {
  const ctx = new Context()
  await ctx.plugin(Jev, { questionsPerRequest: 1, maxConcurrentRequests: 1, maxConcurrentPerSession: 1 })
  const ready = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const seen: string[] = []
  const dispose = ctx.jev.register({ info: { id: 'probe', model: 'test', endpoint: 'http://localhost' }, decide: async (request) => {
    const key = Object.keys(request.questions)[0]!
    seen.push(key)
    if (key === 'active0') { ready.resolve(undefined); await release.promise }
    return { model: 'test', answers: { [key]: { type: 'noul' as const, noul: 1 } } }
  } })
  try {
    const owner = {}
    const active = ctx.jev.decide(decision('active', 1), undefined, owner)
    await ready.promise
    const indexing = ctx.jev.decide(decision('index', 2), undefined, owner, true)
    const online = ctx.jev.decide(decision('query', 1), undefined, owner)
    release.resolve(undefined)
    const results = await Promise.all([active, indexing, online])
    expect(results.map(r => r.kind)).toEqual(['ok', 'ok', 'ok'])
    expect(seen).toEqual(['active0', 'query0', 'index0', 'index1'])
  } finally { release.resolve(undefined); dispose(); await ctx.fiber.dispose() }
})

it('removes a cancelled group from the waiting list and releases permits after errors', async () => {
  const ctx = new Context()
  await ctx.plugin(Jev, { endpoint: 'http://localhost', model: 'default', questionsPerRequest: 1, maxConcurrentRequests: 1 })
  const ready = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const seen: string[] = []
  const dispose = ctx.jev.register({ info: { id: 'probe', model: 'test', endpoint: 'http://localhost' }, decide: async (request) => {
    const key = Object.keys(request.questions)[0]!
    seen.push(key)
    if (key === 'a0') { ready.resolve(undefined); await release.promise; throw new Error('simulated failure') }
    return { model: 'test', answers: { [key]: { type: 'noul' as const, noul: 1 } } }
  } })
  try {
    const first = ctx.jev.decide(decision('a', 2))
    await ready.promise
    const cancel = new AbortController()
    const queued = ctx.jev.decide(decision('b', 1), cancel.signal)
    const next = ctx.jev.decide(decision('c', 1))
    cancel.abort()
    release.resolve(undefined)
    const result = await Promise.allSettled([first, queued, next])
    expect(seen).toEqual(['a0', 'c0'])
    expect(result).toMatchObject([{ value: { kind: 'unknown' } }, { status: 'rejected' }, { value: { kind: 'ok' } }])
  } finally { release.resolve(undefined); dispose(); await ctx.fiber.dispose() }
})

it('rechecks a queued provider registration before sending the pinned request', async () => {
  const ctx = new Context()
  await ctx.plugin(Jev, { maxConcurrentRequests: 1 })
  const gate = Promise.withResolvers<undefined>()
  const ready = Promise.withResolvers<undefined>()
  const seen: string[] = []
  const dispose = ctx.jev.register({ info: { id: 'probe', model: 'test', endpoint: 'http://localhost' }, decide: async (request) => {
    seen.push(...Object.keys(request.questions))
    ready.resolve(undefined)
    await gate.promise
    return { model: 'test', answers: {} }
  } })
  try {
    const active = ctx.jev.decide(decision('first', 1))
    await ready.promise
    const pending = ctx.jev.decide(decision('next', 1))
    dispose()
    gate.resolve(undefined)
    await active
    await expect(pending).resolves.toMatchObject({ kind: 'unknown' })
    expect(seen).toEqual(['first0'])
  } finally { gate.resolve(undefined); dispose(); await ctx.fiber.dispose() }
})

it.each([16, 64])('bounds the native waiting queue at %i independently of its single HTTP permit', async (capacity) => {
  const ctx = new Context()
  const release = Promise.withResolvers<undefined>()
  const ready = Promise.withResolvers<undefined>()
  let active = 0
  let peak = 0
  let sent = 0
  vi.stubGlobal('fetch', async () => {
    peak = Math.max(peak, ++active)
    sent++
    ready.resolve(undefined)
    await release.promise
    active--
    return Response.json({ object: 'structured_decision', model: 'test', usage: { input_tokens: 2, output_tokens: 0 },
      answers: { check: { type: 'noul', noul: 0.9, probabilities: { yes: 0.9, no: 0.1 } } } })
  })
  try {
    await ctx.plugin(Jev, { endpoint: 'http://localhost', model: 'test', strictStructuredDecision: true,
      maxConcurrentRequests: 1, maxConcurrentPerSession: 1, ...(capacity === 64 ? { maxQueuedRequests: 64 } : {}) })
    const sessions = [{}, {}, {}, {}]
    const ask = (i: number) => ctx.jev.scoreNoulBatch({ model: 'test', state: { i },
      questions: { check: { type: 'noul', instructions: 'Does the source support the claim?' } } }, undefined, sessions[i % 4])
    const first = ask(0)
    await ready.promise
    const queued = Promise.allSettled(Array.from({ length: capacity + 1 }, (_, i) => ask(i + 1)))
    expect(sent).toBe(1)
    release.resolve(undefined)
    await first
    const results = await queued
    expect(results.at(-1)).toMatchObject({ status: 'rejected', reason: { failure: { code: 'rate-limited' } } })
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(capacity)
    expect(sent).toBe(capacity + 1)
    expect(peak).toBe(1)
  } finally {
    release.resolve(undefined)
    vi.unstubAllGlobals()
    await ctx.fiber.dispose()
  }
})

it('bounds unconfigured request pool concurrency by default below overload level', async () => {
  const ctx = new Context()
  await ctx.plugin(Jev, { endpoint: 'http://localhost', model: 'default', questionsPerRequest: 1 })
  let active = 0
  let peak = 0
  const dispose = ctx.jev.register({ info: { id: 'probe', model: 'test', endpoint: 'http://localhost' }, decide: async (request) => {
    active++
    peak = Math.max(active, peak)
    await new Promise(resolve => setTimeout(resolve, 5))
    active--
    return { model: 'test', answers: { [Object.keys(request.questions)[0]!]: { type: 'noul' as const, noul: 0.9 } } }
  } })
  try {
    await Promise.all(Array.from({ length: 80 }, (_, i) => ctx.jev.decide(decision('d' + i, 1))))
    expect(peak).toBeGreaterThan(1)
    expect(peak).toBeLessThanOrEqual(48)
  } finally { dispose(); await ctx.fiber.dispose() }
})
