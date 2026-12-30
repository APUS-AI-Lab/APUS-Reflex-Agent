/**
 * P1 anti-cases: an active dual-function recall injects only candidates carrying settled relevance evidence, and a
 * declared dual-function deployment fails loudly instead of falling back to lexical recall when no selector is mounted.
 *
 * Expectations here are derived from the contract, not from the implementation: a candidate is eligible only when its
 * own `relevance` judgement settled with a score inside [0,1], it is not listed in `unscoredIds`, and the receipt's
 * `policy.selection` is `threshold` or `rank`. `threshold` additionally requires a finite `minRelevance` and a score
 * at or above it; `rank` keeps every candidate that carries its own score.
 */
import { Context } from '@deepseek-ai/cordis'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, onTestFinished } from 'vitest'
import { ContinuumMemoryController, MemoryId, MemoryRecordStore, installContinuumMemoryControllerContext } from '../src/index.ts'
import { Session, SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { ContinuumMemorySelection, ContinuumMemorySelector } from '../src/context.ts'

function store(): MemoryRecordStore {
  const records = new MemoryRecordStore()
  records.create({ id: MemoryId('migration'), kind: 'fact', scope: 'workspace', content: 'Migration is scheduled Friday.',
    sourceRefs: [{ sessionId: SessionId('source'), eventSeq: SessionSeq(0) }] })
  records.create({ id: MemoryId('budget'), kind: 'fact', scope: 'workspace', content: 'Zebra xylophone basket.',
    sourceRefs: [{ sessionId: SessionId('source'), eventSeq: SessionSeq(1) }] })
  return records
}

const user = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'When is the migration scheduled?' }] })

function controller(): ContinuumMemoryController {
  return new ContinuumMemoryController(store(), { enabled: true, mode: 'active', reflexMounted: true })
}

function install(
  ctx: Context,
  options: {
    readonly selector?: ContinuumMemorySelector
    readonly requireSelector?: boolean
  },
): void {
  installContinuumMemoryControllerContext(
    ctx,
    () => controller(),
    () => ({ scopes: ['workspace'] }),
    {
      maxCandidates: 2, maxExcerptBytes: 100, maxTotalBytes: 512,
      ...(options.requireSelector === undefined ? {} : { requireSelector: options.requireSelector }),
    },
    () => options.selector,
  )
}

async function recall(
  ctx: Context,
  session: Session,
): Promise<{ readonly messages: readonly { readonly source: { readonly kind: string; readonly recordIds?: readonly string[] } }[]
  readonly decisions: readonly SessionEvent<'continuum/memory-recall-decision'>['data'][] }> {
  const result = await agentEvents(ctx, { session } as Agent).waterfall('agent/pre-step', {
    messages: [user], turn: 1, step: 1, signal: new AbortController().signal,
  }, () => Promise.resolve({ kind: 'enter' as const, messages: [user] }))
  const decisions = session.snapshotEvents()
    .filter(event => event.type === 'continuum/memory-recall-decision')
    .map(event => event.data)
  return { messages: result.kind === 'enter' ? result.messages : [], decisions }
}

/** One settled threshold evaluation naming the given candidates, each scored at the given probabilities. */
function settled(ids: readonly string[], overrides: {
  readonly policySelection?: 'threshold' | 'rank'
  readonly omitUnscored?: boolean
  readonly omitPolicy?: boolean
  readonly scores?: readonly number[]
} = {}): NonNullable<ContinuumMemorySelection['evaluation']> {
  const questionBindings = ids.map((candidateId, index) => ({ key: `m${index}`, candidateId, stage: 'relevance' as const }))
  const scores = overrides.scores ?? ids.map(() => 0.9)
  const evaluation: NonNullable<ContinuumMemorySelection['evaluation']> = {
    strategy: 'batch-relevance',
    phase: 'settled',
    ...(overrides.omitPolicy === true ? {} : { policy: { selection: overrides.policySelection ?? 'threshold', minRelevance: 0.75 } }),
    unscoredIds: [],
    questionBindings,
    response: { answers: Object.fromEntries(questionBindings.map(({ key }, index) => {
      const noul = scores[index]
      return [key, { type: 'noul', ...(noul === undefined ? {} : { noul }) }] as const
    })) },
  }
  // Simulate a malformed receipt that omits a required field.
  if (overrides.omitUnscored === true) Reflect.deleteProperty(evaluation, 'unscoredIds')
  return evaluation
}

function selection(
  selectedIds: readonly string[],
  evaluation: ContinuumMemorySelection['evaluation'],
  mode: ContinuumMemorySelection['mode'] = 'active',
  outcome: ContinuumMemorySelection['outcome'] = mode === 'active' ? 'jev' : 'baseline',
): ContinuumMemorySelection {
  return { mode, selectedIds, baselineIds: ['migration', 'budget'], outcome, ...(evaluation === undefined ? {} : { evaluation }) }
}

describe('dual-function active recall injects only evidenced candidates', () => {
  it('blocks unverified as-of requests before ranking, including hybrid lookup', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const session = Session.create(SessionId('no-prefix'))
    const calls: string[] = []
    const selector: ContinuumMemorySelector = { select: async () => { calls.push('rank'); return selection([], undefined) } }
    installContinuumMemoryControllerContext(ctx, controller, () => ({ scopes: ['workspace'] }), {
      maxCandidates: 1, maxExcerptBytes: 100, maxTotalBytes: 1024, candidatePool: 'all', conflict: { queryMode: 'active' },
    }, () => selector)
    const question = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'What was known as of 2023-08-31?' }] })
    const decision = await agentEvents(ctx, { session } as Agent).waterfall('agent/pre-step', {
      messages: [question], turn: 1, step: 1, signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' as const, messages: [question] }))
    expect(calls).toEqual([])
    expect(decision.kind).toBe('reject')
  })

  it.each([true, false])('requires readback before changing the order of selected records (durable: %s)', async (durable) => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const session = Session.create(SessionId('compare-confirm'))
    const selected = ['migration', 'budget']
    const selector = { select: async () => selection(selected, settled(selected)) }
    const reads: string[] = []
    installContinuumMemoryControllerContext(ctx, controller, () => ({ scopes: ['workspace'] }), {
      maxCandidates: 2, maxExcerptBytes: 100, maxTotalBytes: 1024, candidatePool: 'all', conflict: { queryMode: 'active' },
    }, () => selector, undefined, undefined, undefined, undefined, async (_agent, _query, _id, candidates) => ({
      ordered: [...candidates].reverse(),
      confirm: async (text) => { reads.push(text); return durable },
    }))
    const { messages } = await recall(ctx, session)
    expect(reads).toHaveLength(1)
    expect(reads[0]!.indexOf('Zebra')).toBeLessThan(reads[0]!.indexOf('Migration'))
    expect(messages[1]?.source.recordIds).toEqual(durable ? ['budget', 'migration'] : selected)
  })

  it.each(['off', 'shadow'] as const)('does not use a %s receipt from a selector configured as active', async (mode) => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const session = Session.create(SessionId(`active-reported-${mode}`))
    install(ctx, { requireSelector: true, selector: {
      runtimeConfiguration: () => ({ mode: 'active', selection: 'threshold', minRelevance: 0.75 }),
      select: async () => selection(['migration'], undefined, mode),
    } })
    const { messages, decisions } = await recall(ctx, session)
    expect(messages).toHaveLength(1)
    expect(decisions.at(-1)).toMatchObject({ outcome: 'skipped', reason: 'selection-empty' })
  })

  it('injects nothing when a mounted active selector returns a proposal without an evaluation', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const session = Session.create(SessionId('active-without-evaluation'))
    install(ctx, { selector: { select: async () => selection(['migration'], undefined) } })
    const { messages, decisions } = await recall(ctx, session)
    expect(messages).toHaveLength(1)
    expect(decisions.at(-1)).toMatchObject({ outcome: 'skipped', reason: 'selection-empty' })
  })

  it('injects nothing when the receipt policy is neither threshold nor rank', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const session = Session.create(SessionId('active-unknown-policy'))
    const evaluation = { ...settled(['migration']), policy: { selection: 'top-k', minRelevance: 0.75 } }
    install(ctx, { selector: { select: async () => selection(['migration'], evaluation) } })
    const { messages } = await recall(ctx, session)
    expect(messages).toHaveLength(1)
  })

  it('injects a rank-selected candidate that carries its own settled score', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const session = Session.create(SessionId('active-rank-receipt-scored'))
    install(ctx, { selector: { select: async () =>
      selection(['migration'], settled(['migration'], { policySelection: 'rank', scores: [0.2] })) } })
    const { messages } = await recall(ctx, session)
    expect(messages).toHaveLength(2)
    expect(messages[1]?.source).toMatchObject({ recordIds: ['migration'] })
  })

  it('injects nothing from a rank receipt whose candidate was never scored', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const session = Session.create(SessionId('active-rank-unscored'))
    const evaluation = { ...settled(['migration'], { policySelection: 'rank' }), unscoredIds: ['migration'] }
    install(ctx, { selector: { select: async () => selection(['migration'], evaluation) } })
    const { messages } = await recall(ctx, session)
    expect(messages).toHaveLength(1)
  })

  it('injects nothing from a proposal whose evaluation omits unscoredIds', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const session = Session.create(SessionId('active-no-unscored'))
    install(ctx, { selector: { select: async () =>
      selection(['migration'], settled(['migration'], { omitUnscored: true })) } })
    const { messages } = await recall(ctx, session)
    expect(messages).toHaveLength(1)
  })

  it('injects nothing from a proposal whose evaluation omits policy', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const session = Session.create(SessionId('active-no-policy'))
    install(ctx, { selector: { select: async () =>
      selection(['migration'], settled(['migration'], { omitPolicy: true })) } })
    const { messages } = await recall(ctx, session)
    expect(messages).toHaveLength(1)
  })

  it('injects nothing when a scored candidate falls below the threshold', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const session = Session.create(SessionId('active-below-threshold'))
    install(ctx, { selector: { select: async () =>
      selection(['migration'], settled(['migration'], { scores: [0.1] })) } })
    const { messages } = await recall(ctx, session)
    expect(messages).toHaveLength(1)
  })

  it('injects the candidate at an exact threshold equality', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const session = Session.create(SessionId('active-exact-threshold'))
    install(ctx, { selector: { select: async () =>
      selection(['migration'], settled(['migration'], { scores: [0.75] })) } })
    const { messages } = await recall(ctx, session)
    expect(messages).toHaveLength(2)
    expect(messages[1]?.source).toMatchObject({ recordIds: ['migration'] })
  })

  it('injects nothing when a scored candidate is listed as unscored', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const session = Session.create(SessionId('active-listed-unscored'))
    const evaluation = { ...settled(['migration']), unscoredIds: ['migration'] }
    install(ctx, { selector: { select: async () => selection(['migration'], evaluation) } })
    const { messages } = await recall(ctx, session)
    expect(messages).toHaveLength(1)
  })

  it('injects nothing when an evidence score is outside [0,1]', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const session = Session.create(SessionId('active-out-of-range'))
    install(ctx, { selector: { select: async () =>
      selection(['migration'], settled(['migration'], { scores: [1.5] })) } })
    const { messages } = await recall(ctx, session)
    expect(messages).toHaveLength(1)
  })

  it('injects only candidates with their own settled evidence in a seventeen-candidate batch', async () => {
    const records = new MemoryRecordStore()
    const ids = Array.from({ length: 17 }, (_, index) => MemoryId(`m${index}`))
    for (const [index, id] of ids.entries()) {
      records.create({ id, kind: 'fact', scope: 'workspace', content: `migration fact ${index}`,
        sourceRefs: [{ sessionId: SessionId('source'), eventSeq: SessionSeq(index) }] })
    }
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const session = Session.create(SessionId('active-seventeen'))
    installContinuumMemoryControllerContext(
      ctx, () => new ContinuumMemoryController(records, { enabled: true, mode: 'active', reflexMounted: true }),
      () => ({ scopes: ['workspace'] }),
      { maxCandidates: 17, maxExcerptBytes: 100, maxTotalBytes: 4096, candidatePool: 'all', maxPool: 17 },
      () => ({ select: async () => selection(
        ids.map(String),
        settled(['m0', 'm1'], { scores: [0.9, 0.9] }),
      ) }),
    )
    const { messages } = await recall(ctx, session)
    expect(messages).toHaveLength(2)
    expect(messages[1]?.source).toMatchObject({ recordIds: ['m0', 'm1'] })
  })
})

describe('declared dual-function recall never falls back to lexical injection', () => {
  it('fails at the first pre-step with a stable reason when requireSelector is set and no selector is mounted', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const session = Session.create(SessionId('required-selector-missing'))
    install(ctx, { requireSelector: true })
    await expect(recall(ctx, session)).rejects.toThrow(/selector/)
    const decisions = session.snapshotEvents()
      .filter(event => event.type === 'continuum/memory-recall-decision')
      .map(event => event.data)
    expect(decisions).toHaveLength(1)
    expect(decisions[0]).toMatchObject({ outcome: 'failed', reason: 'error', failureCode: 'selector-required' })
  })

  it('keeps lexical recall for a single-function profile that does not require a selector', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const session = Session.create(SessionId('single-function-lexical'))
    install(ctx, {})
    const { messages } = await recall(ctx, session)
    expect(messages).toHaveLength(2)
    expect(messages[1]?.source).toMatchObject({ recordIds: ['migration'] })
  })

  it('keeps the lexical baseline for a shadow selector', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const session = Session.create(SessionId('shadow-selector'))
    // A real shadow selector returns the deterministic baseline order, not its own advice.
    install(ctx, { selector: { select: async () => selection(['migration'], undefined, 'shadow', 'baseline') } })
    const { messages } = await recall(ctx, session)
    expect(messages).toHaveLength(2)
    expect(messages[1]?.source).toMatchObject({ recordIds: ['migration'] })
  })
})

it.each([true, false])('reconstructs only complete tiered group witnesses from stored distributions (valid=%s)', async (valid) => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const session = Session.create(SessionId('tiered-group-replay'))
  const records = store()
  records.create({ id: MemoryId('alternate'), kind: 'fact', scope: 'workspace', content: 'Another migration notice.',
    sourceRefs: [{ sessionId: SessionId('source'), eventSeq: SessionSeq(2) }] })
  const memory = new ContinuumMemoryController(records, { enabled: true, mode: 'active', reflexMounted: true })
  const ids = ['migration', 'budget', 'alternate']
  const options = ['keep', 'basis_0_1_2', 'basis_1_0_2', 'basis_2_0_1', 'drop', 'uncertain']
  const group = 'joint_m0_m1_m2'
  const probabilities = Object.fromEntries(options.map(key => [`${group}__${key}`, key === 'basis_0_1_2' ? 0.95 : 0.01]))
  const selector: ContinuumMemorySelector = {
    select: async () => selection(ids.slice(0, 2), {
      ...settled(ids), policy: { selection: 'rank', evidenceSelection: true, minRelevance: 0.7, evidenceRanking: 'tiered-v1' },
      batches: [{ response: { answers: { fine_m0: { type: 'choice', probabilities: Object.fromEntries(ids.flatMap((_, i) =>
        ['keep', 'drop', 'exclude'].map(name => [`m${i}__${name}`, name === 'drop' ? 0.32 : 1 / 150]))) } } } }],
      annotations: [{ target: 0, kind: group, ids: ids.slice(0, 2) }],
      response: { answers: { [`groups_${group}`]: { type: 'choice', probabilities: valid ? probabilities : { bad: 1 } } } },
    }),
  }
  installContinuumMemoryControllerContext(ctx, () => memory, () => ({ scopes: ['workspace'] }), {
    maxCandidates: 3, candidatePool: 'all', maxExcerptBytes: 100, maxTotalBytes: 512,
    evidencePlan: { mode: 'active', groupedEvidence: true },
  }, () => selector)
  const { messages } = await recall(ctx, session)
  const source = messages.find(m => m.source.kind === 'continuum-memory')?.source
  expect(source?.recordIds ?? []).toEqual(valid ? ['migration', 'budget'] : [])
})
