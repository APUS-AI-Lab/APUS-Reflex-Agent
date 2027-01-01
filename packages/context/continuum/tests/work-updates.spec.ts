import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { expect, it, onTestFinished, vi } from 'vitest'
import { WorkChain } from '../src/work-chain.ts'
import { WorkJournal } from '../src/work-persistence.ts'

async function openWork() {
  const root = await mkdtemp(join(tmpdir(), 'task-rounds-'))
  const ctx = new Context()
  const session = new SessionStore(ctx).create(SessionId('ordered-turns'))
  const journal = new WorkJournal(root, 'private', session)
  const chain = new WorkChain(session.id, journal, 2)
  onTestFinished(async () => {
    journal.close()
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  function start(turn: number, taskId: string, text: string) {
    chain.observe(session.append('turn/start', { turn }))
    chain.observe(session.append('step/start', { turn, step: 1 }))
    const user = session.append('user/message', createUserMessage({ source: { kind: 'user' },
      content: [{ type: 'text', text }] }), { surfaceOp: 'append' })
    chain.observe(user, { taskId, objectives: [text], constraints: ['Read only.'], acceptance: ['List the readings.'] })
  }
  function finish(turn: number) {
    chain.observe(session.append('step/end', { turn, step: 1 }))
    chain.observe(session.append('turn/end', { turn, reason: { kind: 'completed' } }))
  }
  return { chain, journal, session, start, finish, root }
}

it('protects user fields, keeps corrections and refuses stale, late or ungrounded model updates', async () => {
  const { chain, start, finish } = await openWork()
  start(1, 'A', 'Inspect temperature.')
  const current = chain.snapshot()[1]!
  expect(current.summary.constraints).toEqual(['Read only.'])
  const update = { turn: 1, step: 1, version: current.version }
  expect(() => chain.propose(update, { constraints: ['Write freely.'] })).toThrow()
  expect(() => chain.propose(update, { achievements: ['All checks passed.'] })).toThrow()
  expect(chain.snapshot()[1]).toEqual(current)
  chain.propose(update, { hypotheses: ['Check the probe.'], nextActions: ['Inspect the probe.'] })
  expect(() => chain.propose(update, { nextActions: [] })).toThrow(/stale/i)
  const revision = chain.snapshot()[1]!.version
  chain.propose({ ...update, version: revision }, { nextActions: ['Read the log.'], lessons: ['Recheck the units.'] })
  finish(1)
  const sealed = chain.snapshot()[1]!
  expect(sealed.summary).toMatchObject({ nextActions: ['Read the log.'], hypotheses: ['Check the probe.'], lessons: ['Recheck the units.'] })
  expect(() => chain.propose({ ...update, version: sealed.version }, { lessons: ['late'] })).toThrow(/sealed/i)
  sealed.summary.requirements.length = 0
  expect(chain.snapshot()[1]?.summary.requirements).toEqual(['Inspect temperature.'])
})

it('keeps authorized achievements distinct from assumptions, invalidates a rejected hypothesis and preserves its history', async () => {
  const { chain, start, finish, journal } = await openWork()
  start(1, 'A', 'Check the sensor.')
  const current = chain.snapshot()[1]!
  chain.propose({ turn: 1, step: 1, version: current.version }, { hypotheses: ['The probe failed.'],
    openIssues: ['Check calibration.'], blockers: ['Check calibration.'], nextActions: ['Check calibration.'] })
  const before = chain.snapshot()[1]!
  expect(before.summary.hypotheses).toEqual(['The probe failed.'])
  const position = { turn: 1, step: 1, version: before.version }
  chain.confirm(position, { basis: 'Calibration report #24', facts: ['The probe passed calibration.'],
    conclusions: ['The fault lies elsewhere.'], ruledOut: ['The probe failed.'], completed: ['Check calibration.'],
    achievements: ['Probe verified.'] })
  const next = chain.snapshot()[1]!
  expect(next.summary).toMatchObject({ hypotheses: [], ruledOut: ['The probe failed.'], achievements: ['Probe verified.'] })
  expect(next.summary).toMatchObject({ openIssues: [], blockers: [], nextActions: [] })
  expect(next.summary.revisions.join(' ')).toContain('Calibration report #24')
  expect(journal.read()[0]).toEqual(next)
  expect(() => chain.confirm(position, { basis: 'Late duplicate', facts: ['Stale'] })).toThrow(/stale/i)
  finish(1)
  expect(() => chain.confirm({ ...position, version: next.version + 1 }, { basis: 'Late', facts: ['Stale'] })).toThrow(/sealed/i)
})

it('recognizes a repeated durable revision and refuses divergent or concurrent writers without replacing it', async () => {
  const { chain, start, finish, journal, root, session } = await openWork()
  start(1, 'A', 'Inspect the sample.')
  finish(1)
  const sealed = chain.snapshot()[1]!
  const stale = new WorkJournal(root, 'private', session)
  try {
    expect(() => { journal.save(sealed) }).not.toThrow()
    expect(() => { journal.save({ ...sealed, taskId: 'B' }) }).toThrow(/conflict/i)
    start(2, 'A', 'Review the result.')
    expect(() => { stale.save({ ...sealed, version: sealed.version + 1 }) }).toThrow()
    expect(journal.read()[0]).toEqual(sealed)
    expect(journal.read()[1]?.summary.requirements).toEqual(['Review the result.'])
  } finally { stale.close() }
})

it('keeps a changed overall goal out of local turns and remembers authorization and scope after restart', async () => {
  const { chain, start, finish, root, session } = await openWork()
  start(1, 'A', 'Inspect temperature.')
  finish(1)
  start(2, 'B', 'Plan travel.')
  finish(2)
  chain.observe(session.append('turn/start', { turn: 3 }))
  chain.observe(session.append('step/start', { turn: 3, step: 1 }))
  const user = session.append('user/message', createUserMessage({ source: { kind: 'user' },
    content: [{ type: 'text', text: 'Add humidity.' }] }), { surfaceOp: 'append' })
  chain.observe(user, { taskId: 'A', directive: { currentObjectives: ['Review both sensors.'],
    sessionConstraints: ['Use metric units.'], decisions: ['Include humidity.'], basis: 'user clarification' } })
  finish(3)
  const view = chain.snapshot()
  expect(view[0].tasks[0]).toMatchObject({ originalObjectives: ['Inspect temperature.'],
    currentObjectives: ['Review both sensors.'], decisions: ['Include humidity.'] })
  expect(chain.goals().find(task => task.taskId === 'A')?.currentObjectives).toEqual(['Review both sensors.'])
  expect(view[0].sessionConstraints).toEqual(['Use metric units.'])
  expect(JSON.stringify(view[0].tasks[1])).not.toContain('humidity')
  expect(view[2]?.summary.objectives).toEqual(['Add humidity.'])
  expect(JSON.stringify(view[2])).not.toContain('Review both sensors.')
  const restored = new WorkJournal(root, 'private', session, true)
  try { expect(new WorkChain(session.id, restored, 2).snapshot()).toEqual(view) } finally { restored.close() }
})

it('integrates only the oldest turns by task, keeping equal occurrences and exact recent memories across reopen', async () => {
  const { chain, start, finish, root, session } = await openWork()
  start(1, 'A', 'Inspect the sample.')
  finish(1)
  start(2, 'B', 'Other work.')
  finish(2)
  const initial = chain.snapshot()
  expect(initial).toHaveLength(3)
  start(3, 'A', 'Inspect the sample.')
  expect(chain.snapshot()).toHaveLength(3)
  expect(chain.snapshot()[1]).toEqual(initial[2])
  finish(3)
  start(4, 'C', 'Travel.')
  finish(4)
  start(5, 'A', 'Compare samples.')
  const view = chain.snapshot()
  expect(view).toMatchObject([{ currentTurn: 5 }, { turn: 4 }, { turn: 5 }])
  const tasks = view[0].tasks
  expect(tasks.map(task => [task.taskId, task.earlierTurns])).toEqual([['A', [1, 3]], ['B', [2]], ['C', []]])
  expect(tasks[0]?.integrated.filter(row => row.field === 'requirements')).toEqual([
    { field: 'requirements', text: 'Inspect the sample.', sources: [{ turn: 1, item: 0 }, { turn: 3, item: 0 }] },
  ])
  expect(JSON.stringify(tasks[0])).not.toContain('Other work.')
  expect(view[2]?.summary.requirements).toEqual(['Compare samples.'])
  const restored = new WorkJournal(root, 'private', session, true)
  try {
    expect(new WorkChain(session.id, restored, 2).snapshot()).toEqual(view)
  } finally { restored.close() }
})

it('keeps a resolved issue closed and distinguishes identical reports from separate observations', async () => {
  const { chain, start, journal } = await openWork()
  start(1, 'A', 'Count two trips.')
  const pos = () => ({ turn: 1, step: 1, version: chain.snapshot()[1]!.version })
  const issue = 'Was the first trip confirmed?'
  const line = 'The trip lasted three days.'
  chain.propose(pos(), { openIssues: [issue], nextActions: [issue], interpretations: [line] }, [10])
  chain.propose(pos(), { resolvedIssues: [issue], interpretations: ['The first report identifies the dates.'] }, [11])
  chain.propose(pos(), { openIssues: [issue], nextActions: [issue], interpretations: [line] }, [12])
  chain.propose(pos(), { interpretations: [line] }, [12])
  const latest = journal.read()[0]!
  expect(latest.summary.openIssues).toEqual([])
  expect(latest.summary.nextActions).toEqual([])
  expect(latest.summary.interpretations.filter(text => text === line)).toHaveLength(2)
  expect(latest.readingSources?.map(source => source.events)).toEqual([[10], [11], [12]])
  expect(latest.summary.facts).toEqual([])
  expect(latest.summary.completed).toEqual([])
})

it('retains two identical trip descriptions in the same batch without doubling a retry', async () => {
  const { chain, start, journal } = await openWork()
  start(1, 'A', 'Compare the trips.')
  const trip = 'The trip lasted three days.'
  const delta = { interpretations: [trip, trip] }
  const pos = () => ({ turn: 1, step: 1, version: chain.snapshot()[1]!.version })
  chain.propose(pos(), delta, [10, 11])
  chain.propose(pos(), delta, [10, 11])
  const latest = journal.read()[0]!
  expect(latest.summary.interpretations).toEqual([trip, trip])
  expect(latest.readingSources).toEqual([{ index: 0, events: [10, 11] }, { index: 1, events: [10, 11] }])
  expect(latest.summary.facts).toEqual([])
})

it('retires only a unique prior interpretation with a replacement and preserves the recorded view', async () => {
  const { chain, journal, start, finish } = await openWork()
  start(1, 'A', 'Check the scale.')
  const pos = () => ({ turn: 1, step: 1, version: chain.snapshot()[1]!.version })
  const earlier = 'The scale appears to be Celsius.'
  const later = 'A calibration label indicates Kelvin.'
  chain.propose(pos(), { interpretations: [earlier] }, [14])
  const old = journal.input(1, 1, 4096, 2)!
  expect(JSON.stringify(old.message)).toContain(earlier)
  expect(() => chain.propose(pos(), { superseded: [earlier] })).toThrow()
  expect(() => chain.propose(pos(), { superseded: [earlier, later], sources: [[1]] }, [16])).toThrow()
  expect(journal.read()[0]?.summary.superseded).toEqual([])
  expect(() => chain.propose(pos(), { superseded: ['Unknown'], interpretations: [later] }, [16])).toThrow()
  chain.propose(pos(), { superseded: [earlier], interpretations: [later] }, [16])
  finish(1)
  start(2, 'A', 'Resume calibration.')
  const resumed = JSON.stringify(journal.input(2, 1, 4096, 2)?.message)
  expect(resumed).toContain(later)
  expect(resumed).not.toContain(earlier)
  expect(resumed).toContain('source not in view')
  expect(journal.read()[0]?.summary.interpretations).toEqual([earlier, later])
  expect(journal.input(1, 1, 4096, 2, old.ref)).toEqual(old)
})

it('binds each interpretation to its own observations and rejects missing or foreign references atomically', async () => {
  const { chain, start, journal } = await openWork()
  start(1, 'A', 'Check two reports.')
  const pos = () => ({ turn: 1, step: 1, version: chain.snapshot()[1]!.version })
  const readings = { interpretations: ['The early report is provisional.', 'The later report confirms the date.'] }
  const before = journal.read()
  for (const sources of [[[1]], [[0], [1]], [[1], [3]], [[1], []]]) {
    expect(() => chain.propose(pos(), { ...readings, sources }, [11, 27])).toThrow()
    expect(journal.read()).toEqual(before)
  }
  chain.propose(pos(), { ...readings, sources: [[1], [2]] }, [11, 27])
  expect(journal.read()[0]?.readingSources).toEqual([{ index: 0, events: [11] }, { index: 1, events: [27] }])
  expect(journal.read()[0]?.summary.facts).toEqual([])
})

it('offers an undelivered finding again without reviving the previous step plan', async () => {
  const { chain, start, journal, session } = await openWork()
  start(1, 'A', 'Inspect a sample.')
  chain.confirm({ turn: 1, step: 1, version: chain.snapshot()[1]!.version }, { facts: ['The scale is Kelvin.'], basis: 'Calibration' })
  chain.propose({ turn: 1, step: 1, version: chain.snapshot()[1]!.version }, { nextActions: ['Check the old scale.'] })
  chain.observe(session.append('step/start', { turn: 1, step: 2 }))
  expect(journal.input(1, 2, 4096, 2)).toBeDefined()
  chain.observe(session.append('step/start', { turn: 1, step: 3 }))
  const next = JSON.stringify(journal.input(1, 3, 4096, 2)?.message ?? null)
  expect(next).toContain('The scale is Kelvin.')
  expect(next).not.toContain('Check the old scale.')
})

it('retires an earlier tentative reading only within its originating task and keeps the old request', async () => {
  const { chain, start, finish, journal } = await openWork()
  const old = 'The fault appears to be in storage.'
  const replacement = 'A cache entry is inconsistent.'
  start(1, 'A', 'Inspect the fault.')
  chain.propose({ turn: 1, step: 1, version: chain.snapshot()[1]!.version }, { interpretations: [old] }, [4])
  const saved = journal.input(1, 1, 4096, 2)!
  finish(1)
  start(2, 'B', 'Inspect the other service.')
  const correction = { superseded: [old], interpretations: [replacement] }
  expect(() => chain.propose({ turn: 2, step: 1, version: journal.read()[1]!.version }, correction, [9])).toThrow()
  finish(2)
  start(3, 'A', 'Revise diagnosis.')
  chain.propose({ turn: 3, step: 1, version: journal.read()[2]!.version }, correction, [14])
  finish(3)
  start(4, 'A', 'Resume.')
  const current = JSON.stringify(journal.input(4, 1, 4096, 2)?.message)
  expect(current).not.toContain(old)
  expect(current).toContain(replacement)
  expect(journal.read()[0]?.summary.interpretations).toEqual([old])
  expect(journal.input(1, 1, 4096, 2, saved.ref)).toEqual(saved)
})

it('reads only the active turn on later steps without losing task directives or old revisions', async () => {
  const { chain, start, finish, journal, session } = await openWork()
  for (let i = 1; i <= 12; i++) { start(i, 'A', `Inspect ${i}.`); finish(i) }
  start(13, 'A', 'Check scale.')
  chain.confirm({ turn: 13, step: 1, version: journal.read().at(-1)!.version }, { facts: ['Kelvin'], basis: 'Label' })
  chain.observe(session.append('step/start', { turn: 13, step: 2 }))
  const reads = vi.spyOn(journal, 'read')
  const input = journal.input(13, 2, 4096, 2)!
  expect(JSON.stringify(input.message)).toContain('Kelvin')
  expect(journal.input(13, 2, 4096, 2, input.ref)).toEqual(input)
  expect(reads).not.toHaveBeenCalled()
  reads.mockRestore()
  expect(journal.read()).toHaveLength(13)
})

it('projects an early task and the session suffix without decoding unrelated journals again', async () => {
  const { chain, start, finish, journal } = await openWork()
  start(1, 'A', 'Inspect A.')
  chain.confirm({ turn: 1, step: 1, version: chain.snapshot()[1]!.version }, { facts: ['A is calibrated.'], basis: 'Report' })
  finish(1)
  for (let i = 2; i < 18; i++) { start(i, `unrelated-${i}`, `Private ${i}`); finish(i) }
  start(18, 'A', 'Resume A.')
  expect(chain.goals().find(task => task.taskId === 'A')).toMatchObject({ firstTurn: 1, latestTurn: 18,
    currentObjectives: ['Inspect A.'] })
  expect(chain.goals()).toHaveLength(17)
  const reads = vi.spyOn(journal, 'read')
  const note = journal.input(18, 1, 4096, 2)!
  expect(JSON.stringify(note.message)).toContain('A is calibrated.')
  expect(JSON.stringify(note.message)).not.toContain('Private')
  expect(reads).not.toHaveBeenCalled()
  reads.mockRestore()
  expect(journal.input(18, 1, 4096, 2, note.ref)).toEqual(note)
})
