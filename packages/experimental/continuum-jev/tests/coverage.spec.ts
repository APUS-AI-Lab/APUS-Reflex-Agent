import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeAll, expect, it } from 'vitest'
import { boot } from '@deepseek-ai/dsh-app-boot'
import type { ContinuumMemorySelector } from '@deepseek-ai/dsh-continuum'
import ContinuumJev from '../src/index.ts'

let selector: ContinuumMemorySelector
beforeAll(async () => {
  const root = await mkdtemp(join(tmpdir(), 'continuum-coverage-'))
  const path = join(root, 'cordis.yml')
  await writeFile(path, JSON.stringify([{ id: 'selection', name: 'cordis:selection', config: { mode: 'active' } }]))
  const ctx = await boot('coverage', path, [], (context) => { context.loader.builtins.selection = ContinuumJev })
  selector = ctx.get('continuumMemorySelector')!
  return async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it('requests the missing object rather than assigning the name of a similar object', () => {
  const query = 'Current Date: 2025/09/20 12:00\nQuestion: What is the name of my sailboat?\nAnswer:'
  const related = { id: 'related', role: 'user', excerpt: 'My motorboat is named Magnolia.' } as const
  const incomplete = selector.assessCoverage?.(query, [related])
  expect(incomplete?.missing).toEqual(['sailboat'])
  expect(incomplete?.blocked).toEqual(['related'])
  expect(incomplete?.notes.get(related.id)).toContain('not established')
  const checked = selector.assessCoverage!(query, [related, { id: 'name', role: 'user', excerpt: 'My sailboat is named Rose.' }])
  expect(checked.missing).toEqual([])
  expect(checked.order).toEqual(['name', 'related'])
})

it('distinguishes user constraints from an assistant suggestion and uses the requested speaker', () => {
  const offer = { id: 'offer', role: 'assistant', excerpt: 'You could try coffee.' } as const
  const refusal = { id: 'refusal', role: 'user', excerpt: 'I avoid coffee.' } as const
  const query = 'Can you recommend coffee for me?'
  const recommendation = selector.assessCoverage!(query, [offer, refusal])
  expect(recommendation.order).toEqual(['refusal', 'offer'])
  expect(recommendation.notes.get('refusal')).toContain('exclusion')
  expect(selector.assessCoverage!(query, [offer]).missing).toContain('coffee')
  const history = selector.assessCoverage!('What coffee did you suggest?', [refusal, offer])
  expect(history.order).toEqual(['offer', 'refusal'])
  expect(history.missing).toEqual([])
  expect(selector.assessCoverage!('What coffee did I buy?', [
    { id: 'plan', role: 'user', excerpt: 'I might buy coffee.' },
  ]).missing).toContain('coffee')
})

it('binds durations to the requested place and person rather than borrowing a date from another clause', () => {
  const query = 'How long have I been living in my current flat in Bristol?'
  const vague = { id: 'vague', role: 'user', excerpt: 'I moved into my new flat in March. I work in Bristol.' } as const
  const wrong = { id: 'other', role: 'user', excerpt: 'I lived in a flat in Bath for two years.' } as const
  const friend = { id: 'peer', role: 'user', excerpt: 'Sam moved into his flat in Bristol last January.' } as const
  const related = { id: 'tips', role: 'assistant', excerpt: 'Bristol has good trains.' } as const
  const gap = selector.assessCoverage!(query, [vague, wrong, friend, related])
  expect(gap.blocked).toEqual(['vague', 'other', 'peer'])
  expect(gap.missing).toContain('bristol')
  expect(gap.advice).toMatch(/do not.*duration/iu)
  const valid = { id: 'valid', role: 'user', excerpt: 'I moved into my flat in Bristol last May.' } as const
  const accepted = selector.assessCoverage!(query, [vague, valid])
  expect(accepted.blocked).toEqual(['vague'])
  expect(accepted.order[0]).toBe('valid')
  expect(accepted.missing).toEqual([])
  expect(selector.assessCoverage!('How long have I been living in my flat?', [vague]).blocked).toBeUndefined()
})

it('does not join different residences, similar names, or people mentioned in one excerpt', () => {
  const query = 'How long have I lived in my apartment in Brighton?'
  const input = [
    'I lived in Bath for three years and now live in Brighton.',
    'I lived in Brighton Heights for three years.',
    'I moved to Leeds in April, and my brother moved to Brighton in May.',
    'My recent move to my apartment in June was stressful. My sister lives in Brighton.',
    'I lived in an apartment in Brighton for two months.',
  ].map((excerpt, i) => ({ id: String(i), role: 'user' as const, excerpt }))
  const report = selector.assessCoverage!(query, input)
  expect(report.blocked).toEqual(['0', '1', '2', '3'])
  expect(report.order[0]).toBe('4')
  const named = selector.assessCoverage!('How long has Mara lived in Brighton?', [
    { id: 'wrong', role: 'user', excerpt: 'Mara told me I have lived in Brighton for two years.' },
    { id: 'right', role: 'user', excerpt: 'Mara has lived in Brighton for a month.' },
  ])
  expect(named.blocked).toEqual(['wrong'])
  expect(named.order[0]).toBe('right')
})

it('does not treat a nearby place or a longer city name as the requested residence', () => {
  const local = selector.assessCoverage!('我在杭州住了多久？', [
    { id: 'bay', role: 'user', excerpt: '我在杭州湾住了三个月。' },
    { id: 'city', role: 'user', excerpt: '我在杭州住了两年。' },
  ])
  expect(local.blocked).toEqual(['bay'])
  expect(local.order[0]).toBe('city')
  const remote = selector.assessCoverage!('How long have I lived in Lisbon?', [
    { id: 'outside', role: 'user', excerpt: 'I lived near Lisbon for six months.' },
    { id: 'inside', role: 'user', excerpt: 'I lived in Lisbon for two years.' },
  ])
  expect(remote.blocked).toEqual(['outside'])
  expect(remote.order[0]).toBe('inside')
})

it('keeps completed clauses despite a future plan or negative claim elsewhere in the message', () => {
  const query = 'What instrument did I buy?'
  const mixed = { id: 'mixed', role: 'user', excerpt: 'I never tried brass, but I did buy a violin. Could I rent a piano?' } as const
  const pending = { id: 'pending', role: 'user', excerpt: 'I might buy an instrument. I work downtown.' } as const
  const facts = selector.assessCoverage!(query, [pending, mixed])
  expect(facts.order[0]).toBe('mixed')
  expect(facts.missing).not.toContain('buy')
  expect(facts.notes.get('mixed') ?? '').not.toContain('not necessarily completed')
  const blocked = selector.assessCoverage!('Did I buy a piano?', [mixed])
  expect(blocked.missing).toContain('piano')
  const direct = selector.assessCoverage!('What time did I visit the gallery?', [
    { id: 'visit', role: 'user', excerpt: 'I plan to visit Paris. I visited the gallery at noon.' },
  ])
  expect(direct.missing).not.toContain('gallery')
  const plan = selector.assessCoverage!('Can you recommend furniture?', [
    { id: 'plan', role: 'user', excerpt: 'I plan to replace the furniture in my study.' },
  ])
  expect(plan.preference).toBe(true)
  expect(plan.missing).not.toContain('furniture')
  expect(plan.notes.get('plan')).toContain('planned')
  expect(selector.assessCoverage!('What furniture did I order?', []).preference).toBeUndefined()
})

it('lists only separately supported item amounts and does not equate list size with coverage', () => {
  const query = 'How much did I spend in total on pens, paper and labels?'
  const pens = { id: 'p', role: 'user', excerpt: 'I paid $4.10 for pens.' } as const
  const paper = { id: 's', role: 'user', excerpt: 'I spent $4.10 on paper.' } as const
  const labels = { id: 'l', role: 'user', excerpt: 'I paid $6 for labels.' } as const
  const partial = selector.assessCoverage!(query, [pens, paper, { ...labels, excerpt: 'I was thinking about labels.' }])
  expect(partial.missing).toEqual(['labels'])
  const full = selector.assessCoverage!(query, [pens, { ...pens, id: 'copy' }, paper, labels])
  expect(full.missing).toEqual([])
  expect(full.order).toEqual(['p', 's', 'l', 'copy'])
  expect(full.notes.get('p')).toContain('pens: $4.10; paper: $4.10; labels: $6')
  expect(full.notes.get('p')).not.toContain('$14.20')
  for (const excerpt of ['I paid €6 for labels.', 'I spent $6 on paper and labels.', 'Labels cost $6 per month.', 'I never paid $6 for labels.', 'I almost paid $6 for labels.']) {
    const uncertain = selector.assessCoverage!(query, [pens, paper, { ...labels, excerpt }])
    expect([...uncertain.notes.values()].join(' ')).not.toContain(' = ')
    expect(uncertain.missing.length).toBeGreaterThan(0)
  }
})

it('flags the missing side of a personal price comparison without turning old estimates into quotes', () => {
  const query = 'How much will I save by using the ferry from the port to the island instead of a flight?'
  const quote = { id: 'a', role: 'user', excerpt: 'The flight would cost $85. I am also considering the ferry.' } as const
  const suggestion = { id: 'b', role: 'assistant', excerpt: 'The ferry typically costs $20 to $40.' } as const
  const gap = selector.assessCoverage!(query, [quote, suggestion])
  expect(gap.missing).toContain('ferry')
  expect(gap.advice).toContain('first option')
  expect(gap.advice).toContain('general estimate')
  expect(gap.blocked).toBeUndefined()
  const price = { id: 'c', role: 'user', excerpt: 'My ferry ticket costs $24.' } as const
  expect(selector.assessCoverage!(query, [price, suggestion]).advice).toContain('second option')
  expect(selector.assessCoverage!(query, [price, quote]).advice).toBeUndefined()
  expect(selector.assessCoverage!(query, [quote, { ...price, excerpt: 'I have no quote for the ferry. The tour costs $24.' }]).advice)
    .toContain('first option')
  for (const request of ['What fare did you suggest for the ferry?', 'Estimate how much I could save using a ferry instead of a flight.',
    'How much will I save by using the ferry at $30 instead of a flight?', 'How much time will I save by using the ferry instead of a flight?']) {
    expect(selector.assessCoverage!(request, [quote, suggestion]).advice).toBeUndefined()
  }
})

it('flags a repeated charge inside a longer message without adding unrelated purchases of the same price', () => {
  const evidence = [
    'I bought my pass for $15. I also got a new set of seat covers installed, which were $40.',
    'By the way, I recently got a new set of seat covers installed, which were $40. They look great!',
    'I bought my car mats for $40.',
    'Correction: the store refunded the $15 for the pass.',
  ].map((excerpt, i) => ({ id: String(i), role: 'user' as const, excerpt }))
  const report = selector.assessCoverage!('How much total money have I spent on my car this year?', evidence)
  expect(report.notes.get('1')).toContain('same purchase')
  expect(report.notes.get('2') ?? '').not.toContain('same purchase')
  expect(report.notes.get('3')).toContain('refund')
  expect(report.missing.length).toBeGreaterThan(0)
  expect(report.order.toSorted()).toEqual(['0', '1', '2', '3'])
  expect([...report.notes.values()].join(' ')).not.toContain(' = ')
})

it('binds stated relative dates to the original session, not to the latest question', () => {
  const query = 'Current Date: 2026/05/12 (Tue) 08:43\nQuestion: How many days since I adopted Milo?\nAnswer:'
  const event = { id: 'milo', role: 'user', date: '2026-05-04T18:30', excerpt: 'I adopted Milo yesterday.' } as const
  const checked = selector.assessCoverage!(query, [event])
  expect(checked.notes.get('milo')).toContain('2026-05-03')
  expect(checked.notes.get('milo')).toContain('2026-05-12')
  expect(checked.notes.get('milo')).not.toContain('9 days')
  expect(checked.missing).toEqual([])
  for (const date of ['2026-02-31', '2026-05-16', 'unknown']) {
    const ambiguous = selector.assessCoverage!(query, [{ ...event, date }])
    expect(ambiguous.missing.length).toBeGreaterThan(0)
    expect(ambiguous.notes.get('milo')).not.toContain('9 days')
  }
})

it('uses the requested version of a fact and does not treat a full page as an exhaustive count', () => {
  const then = { id: 'then', role: 'user', date: '2024-01-10', excerpt: 'I keep my notebooks at home.' } as const
  const now = { id: 'now', role: 'user', date: '2025-09-23', excerpt: 'I keep my notebooks at school now.' } as const
  expect(selector.assessCoverage!('Where do I currently keep my notebooks?', [then, now]).order).toEqual(['now', 'then'])
  expect(selector.assessCoverage!('Where did I originally keep my notebooks?', [now, then]).order).toEqual(['then', 'now'])
  const reminders = Array.from({ length: 8 }, (_, i) => ({ ...now, id: String(i), excerpt: 'I own two notebooks.' }))
  const count = selector.assessCoverage!('How many notebooks do I own?', reminders)
  expect(count.missing).toContain('notebooks')
  expect(count.notes.get('0')).toContain('distinct events')
})


it('prioritizes distinct user events, preserves role uncertainty and avoids a guessed total', () => {
  const question = 'How many projects have I directed?'
  const evidence = [
    { id: 'design', role: 'user', excerpt: 'I directed the design project.' },
    { id: 'repeat', role: 'user', excerpt: 'I directed the design project.' },
    { id: 'team', role: 'user', excerpt: 'I am directing eight people on the new product.' },
    { id: 'outreach', role: 'user', excerpt: 'I directed the outreach project.' },
    { id: 'offer', role: 'assistant', excerpt: 'You could direct a sales project.' },
  ] as const
  const totals = selector.assessCoverage!(question, evidence)
  expect(totals.order.indexOf('repeat')).toBeGreaterThan(totals.order.indexOf('outreach'))
  expect(totals.notes.get('repeat')).toContain('Repeated')
  expect(totals.advice).toContain('conditional')
  expect(totals.advice).not.toMatch(/\d/u)
  expect(totals.missing.length).toBeGreaterThan(0)
  const dated = selector.assessCoverage!(question, [
    { ...evidence[0], date: '2024-05-01' }, { ...evidence[1], date: '2024-10-05' },
  ])
  expect(dated.notes.get('repeat') ?? '').not.toContain('Repeated')
  expect(selector.assessCoverage!(question, [evidence[4]]).advice).toBeUndefined()
})

it('requires the requested attribute in the same claim, not scattered subject words', () => {
  const query = 'What is the name of my pet rabbit?'
  const pet = { id: 'pet', role: 'user', excerpt: 'I have a pet rabbit. My cat is named Miro.' } as const
  const gap = selector.assessCoverage!(query, [pet])
  expect(gap.missing.length).toBeGreaterThan(0)
  expect(gap.notes.get('pet')).toContain('not established')
  expect(selector.assessCoverage!(query, [{ ...pet, excerpt: 'My pet rabbit is named Birch.' }]).missing).toEqual([])
})

it('retains contradictory user claims instead of declaring either one established', () => {
  const records = [{ id: 'a', role: 'user', excerpt: 'My rabbit is named Holly.' },
    { id: 'b', role: 'user', excerpt: 'My rabbit is named Maple.' }] as const
  const report = selector.assessCoverage!('What is the name of my rabbit?', records)
  expect(report.missing.length).toBeGreaterThan(0)
  expect(report.notes.get('a')).toMatch(/conflict/iu)
})
