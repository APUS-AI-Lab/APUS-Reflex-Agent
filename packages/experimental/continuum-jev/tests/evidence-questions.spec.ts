import { MemoryId } from '@deepseek-ai/dsh-continuum'
import { describe, expect, it } from 'vitest'
import { directionQuestions, evidenceQuestions } from '../src/evidence-questions.ts'

describe('original-query retrieval point nominations', () => {
  it('uses only spare direction decisions and keeps the original question when none are available', () => {
    const source = 'Which Cedar Lake rate applies, and which Blue River rate applies?'
    const old = directionQuestions(source)
    const full = directionQuestions(source, source.length, 16)
    expect(Object.keys(full.request.questions)).toHaveLength(16)
    expect(Object.keys(old.request.questions)).toEqual(Object.keys(full.request.questions))
    const spare = directionQuestions('Which Cedar Lake rate applies?', 500, 16)
    const keys = Object.keys(spare.request.questions)
    expect(keys).toContain('d0_fact')
    expect(keys.some(key => key.startsWith('n0_'))).toBe(true)
    expect(keys.length).toBeGreaterThan(8)
    expect(keys.length).toBeLessThanOrEqual(16)
    expect(directionQuestions('Which Cedar Lake rate applies?', 500, 9).request.questions).toHaveProperty('n0_0')
    const selected = spare.decode(new Set(keys.filter(key => key.startsWith('n0_'))))
    expect(selected[0]?.text).toBe('Which Cedar Lake rate applies?')
    expect(selected.slice(1).some(target => target.text === 'Cedar Lake rate')).toBe(true)
    expect(selected.every(target => 'Which Cedar Lake rate applies?'.includes(target.text))).toBe(true)
    expect(directionQuestions(source, source.length, 16).decode(new Set()).map(target => target.text))
      .toEqual(old.decode(new Set()).map(target => target.text))
  })

  it('gives equivalent noun phrases the same nomination opportunity without a subject-specific word list', () => {
    const spans = (noun: string) => {
      const question = directionQuestions(`Which Cedar Lake ${noun} applies?`, 500, 16)
      return Object.entries(question.request.questions).filter(([key]) => key.startsWith('n'))
        .map(([, value]) => /原文位置 (\d+:\d+)/u.exec(value.instructions)?.[1])
    }
    expect(spans('path')).toEqual(spans('rate'))
  })

  it('recovers only source spans and leaves a restrictive clause attached to every narrower point', () => {
    const source = 'Which North Ridge records exclude deleted entries?'
    const direction = directionQuestions(source, 500, 16)
    const keys = Object.keys(direction.request.questions)
    const answers = new Set(keys.filter(key => key.startsWith('n0_') || key.startsWith('a0_')))
    const targets = direction.decode(answers)
    expect(targets[0]?.text).toBe(source)
    expect(targets.slice(1).every(target => target.text.includes('exclude deleted entries'))).toBe(true)
    expect(targets.every(target => source.includes(target.text))).toBe(true)
  })

  it('keeps Unicode graphemes intact and never manufactures a missing comparison premise', () => {
    const source = '东区👩🏽‍🔬本季用水量是多少，哪个区降幅更大？'
    const direction = directionQuestions(source, 500, 16)
    const nominations = Object.entries(direction.request.questions).filter(([key]) => key.startsWith('n'))
    expect(nominations.length).toBeGreaterThan(0)
    for (const [, item] of nominations) {
      const span = /原文位置 (\d+):(\d+)：«([^»]+)»/u.exec(item.instructions)
      expect(span).not.toBeNull()
      if (!span) continue
      const start = Number(span[1])
      const end = Number(span[2])
      expect(source.slice(start, end)).toBe(span[3])
      expect(source[start - 1] ?? '').not.toMatch(/[\uD800-\uDBFF]/u)
      expect(source[end] ?? '').not.toMatch(/[\uDC00-\uDFFF\p{M}\u200D]/u)
    }
    const targets = direction.decode(new Set(Object.keys(direction.request.questions).filter(key => key.startsWith('n'))))
    expect(targets.every(target => source.includes(target.text))).toBe(true)
    expect(targets.every(target => !target.text.includes('上季'))).toBe(true)
  })
})

it.each([
  ['Would it be a good idea for me to join the orchestra?', 'preference'],
  ['Any ideas on how I can get started?', 'preference'],
  ['How many credits do I still need to earn to qualify?', 'compare'],
  ['Which library did I visit two months ago?', 'time'],
  ['Put the three launches in order from earliest to latest.', 'collection'],
  ['我还差多少才能达到目标？', 'compare'],
  ['三周前我参加了哪场讲座？', 'time'],
])('retains the original goal and restores missing prerequisites: %s', (text, purpose) => {
  const goal = directionQuestions(text, 500, 16).decode(new Set(['d0_interaction']))[0]!
  expect(goal.text).toBe(text)
  expect(goal.purposes).toContain('interaction')
  expect(goal.inferredPurposes).toContain(purpose)
})

it.each([
  ['How many subscribers do I have now?', 'current'],
  ['What is the last confirmed balance?', 'exact'],
  ['我现在的订阅数是多少？', 'current'],
  ['我最后一次确认的余额是多少？', 'exact'],
  ['How many workshops did I attend last week?', 'collection'],
  ['What is my total across all accounts now?', 'collection'],
  ['How many events have I attended so far?', 'collection'],
  ['截至目前我一共参加了多少次活动？', 'collection'],
])('disambiguates a reported quantity and an aggregate: %s', (text, expected) => {
  const input = directionQuestions(text, 500, 16)
  const [target] = input.decode(new Set(['d0_collection', 'd0_time']))
  expect(target?.purposes).toContain(expected)
  if (expected === 'collection') return
  expect(target?.purposes).not.toContain('collection')
  const rows = ['The balance was 36.', 'Now it is about 42.'].map((excerpt, i) => ({
    id: MemoryId(`source-${i}`), excerpt, label: 'fact', score: 1, tags: [], role: 'user' as const, date: `2030-01-0${i + 1}`,
  }))
  const request = evidenceQuestions(rows, [target!], 2, true)
  expect(Object.keys(request.questions)).toContain('q0_effective0_1')
  expect(Object.keys(request.questions).some(key => /_(?:add|includes|average|interval)/u.test(key))).toBe(false)
})

it.each([
  ['How much commission did I earn?', 'fact', 'applicable rate'],
  ['How many days between my two visits?', 'time', 'both event endpoints'],
  ['How many repairs were completed?', 'collection', 'complete set'],
  ['Which seat would suit me?', 'preference', 'first-hand'],
])('distinguishes a prerequisite from the whole answer in grouped replay: %s', (text, purpose, criterion) => {
  const rows = [{ id: MemoryId('item'), label: 'fact', score: 1, tags: [], excerpt: 'I paid $44.' }]
  const goal = { text, purposes: [purpose] }
  const active = evidenceQuestions(rows, [goal], 1, true, false, true)
  expect(active.questions.q0_direct0?.instructions).toContain(criterion)
  expect(active.questions.q0_supplement0?.instructions).toContain('not the complete answer')
  expect(Object.keys(active.questions)).toEqual(Object.keys(evidenceQuestions(rows, [goal], 1, true, false).questions))
})

it('retains the original goal and role questions without supplemental cues', () => {
  const goal = directionQuestions('How many applicants do we have now?', 500, 16, false)
  expect(Object.keys(goal.request.questions)).toContain('n0_0')
  const targets = goal.decode(new Set(['d0_time', 'd0_collection']))
  expect(targets[0]?.purposes).toEqual(['time', 'collection'])
  const request = evidenceQuestions([{ id: MemoryId('item'), label: 'fact', score: 1, tags: [], excerpt: 'Two applicants.' }],
    targets, 1, true, false)
  expect(request.questions.q0_direct0?.instructions).toContain('Directly establishes the requested fact')
  expect(request.questions.q0_supplement0?.instructions).toContain('Supplies a needed partial value or premise')
})

it.each([
  ['How many subscribers do I have now?', 'current'],
  ['What is my last confirmed balance?', 'exact'],
  ['How many deliveries have I completed this month?', 'collection'],
  ['How many units do I have now across all branches?', 'collection'],
  ['How many sessions do I have left this week?', 'collection'],
  ['How many hours do I have now?', 'collection'],
])('restricts the snapshot correction to an explicit state question: %s', (query, kind) => {
  const assigned = new Set(['d0_time', 'd0_collection'])
  const control = directionQuestions(query, 500, 16, false)
  const revised = directionQuestions(query, 500, 16, false, true)
  expect(revised.request).toEqual(control.request)
  const [goal] = revised.decode(assigned)
  expect(goal?.purposes).toContain(kind)
  if (kind === 'collection') expect(revised.decode(assigned)).toEqual(control.decode(assigned))
  else expect(goal?.purposes).not.toContain('collection')
})

it('distinguishes an inferred count from a confirmed time vote for a reported quantity', () => {
  const q = 'How many active licenses do we have now?'
  const votes = new Set(['d0_time'])
  expect(directionQuestions(q, 500, 16, false).decode(votes)[0]?.purposes).toEqual(['time', 'collection'])
  expect(directionQuestions(q, 500, 16, false, true).decode(votes)[0]?.purposes).toEqual(['time', 'current'])
  const total = 'How many active licenses do we have now across all offices?'
  expect(directionQuestions(total, 500, 16, false, true).decode(votes)[0]?.purposes).toEqual(['time', 'collection'])
})
