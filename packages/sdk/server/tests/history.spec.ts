import { describe, expect, it } from 'vitest'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { buildHistorySeed, HistoryReplayWriter, type StandardHistoryMessage } from '../src/history.ts'

const history: StandardHistoryMessage[] = [
  { role: 'user', content: 'My brother is 28.' },
  { role: 'assistant', content: 'I will remember that.' },
  { role: 'user', content: 'How old is my brother?' },
]

function textOf(session: Session): string {
  return session.deriveMessages().flatMap(message => message.content)
    .map(block => block.type === 'text' ? block.text : '').join('\n')
}

describe('standard history replay', () => {
  it('seeds the native path with the same roles, text and order', () => {
    const session = Session.create(SessionId('control-history'), buildHistorySeed(history))
    expect(session.deriveMessages().map(message => message.role)).toEqual(['user', 'assistant', 'user'])
    expect(textOf(session)).toContain('My brother is 28.')
    expect(textOf(session)).toContain('I will remember that.')
    expect(textOf(session)).toContain('How old is my brother?')
    expect(textOf(session)).not.toContain('历史已导入 Continuum')
  })

  it('replays each user turn with its recorded assistant response when present', () => {
    const session = Session.create(SessionId('turned-history'), buildHistorySeed(history))

    const turns = session.snapshotEvents().filter(event => event.type === 'turn/start')
    const assistants = session.snapshotEvents().filter(event => event.type === 'assistant/message')
    expect(turns.map(event => event.data.turn)).toEqual([1, 2])
    expect(assistants.map(event => event.data.turn)).toEqual([1])
    expect(session.deriveMessages().map(message => message.role)).toEqual(['user', 'assistant', 'user'])
  })

  it('pairs at most two fresh windows before publishing ordered progress and falls back on a byte limit', async () => {
    for (const budget of [8192, 1, 0]) {
      const session = Session.create(SessionId(`pair-${budget}`))
      const messages = Array.from({ length: 5 }, (_, i) => ({ role: 'user' as const, content: `row ${i}` }))
      const order: string[] = []
      await new HistoryReplayWriter('paired', messages).write(session, [], async (n) => {
        order.push(`point-${n}`)
      }, undefined, undefined, async (write, _after, next) => {
        await write()
        order.push('first')
        if (next) {
          await next()
          order.push('second')
        }
      }, 2, budget)
      expect(order).toEqual(budget === 8192
        ? ['first', 'second', 'point-1', 'point-2', 'point-3', 'point-4', 'first', 'point-5']
        : ['first', 'point-1', 'point-2', 'first', 'point-3', 'point-4', 'first', 'point-5'])
      expect(session.deriveMessages().map(m => m.role)).toEqual(messages.map(m => m.role))
    }
  })

  it('refills a released judgement slot before an earlier index completes and checkpoints in source order', async () => {
    const session = Session.create(SessionId('rolling'))
    const messages = Array.from({ length: 6 }, (_, i) => ({ role: 'user' as const, content: `row ${i}` }))
    const held = Promise.withResolvers<undefined>()
    const slow = Promise.withResolvers<undefined>()
    const started: number[] = []
    const published: number[] = []
    let active = 0
    let peak = 0
    const result = new HistoryReplayWriter('rolling', messages).write(session, [], async (n) => {
      published.push(n)
    }, undefined, undefined, async (write, _after, next) => { await write(); await next?.() }, 2, 8192, async (write) => {
      const id = started.push(started.length + 1)
      peak = Math.max(peak, ++active)
      await write()
      if (id === 1) await slow.promise
      active--
      return { indexed: id === 1 ? held.promise : Promise.resolve() }
    })
    try {
      await new Promise(resolve => setImmediate(resolve))
      expect(started).toEqual([1, 2, 3, 4])
      expect(peak).toBe(2)
      expect(published).toEqual([])
      slow.resolve(undefined)
      await new Promise(resolve => setImmediate(resolve))
      expect(published).toEqual([])
    } finally {
      slow.resolve(undefined)
      held.resolve(undefined)
      await result
    }
    expect(published).toEqual([1, 2, 3, 4, 5, 6])
    expect(started).toEqual(published)
    expect(textOf(session)).toBe(messages.map(row => row.content).join('\n'))
  })

  it('shares the two durability barriers only across the contiguous ready prefix', async () => {
    const session = Session.create(SessionId('rolling-prefix'))
    const messages = Array.from({ length: 4 }, (_, i) => ({ role: 'user' as const, content: `row ${i}` }))
    const first = Promise.withResolvers<undefined>()
    const third = Promise.withResolvers<undefined>()
    const points: string[] = []
    let calls = 0
    const work = new HistoryReplayWriter('prefix', messages).write(session, [], async (index, seq, turn, group) => {
      expect(session.snapshotEvents()[seq]).toMatchObject({ type: 'turn/end', data: { turn } })
      if (!group || group.first) points.push('sources')
      points.push(`turn-${index}`)
      if (!group || group.last) points.push('progress')
    }, undefined, undefined, undefined, 4, 8192, async (write) => {
      const n = ++calls
      await write()
      return { indexed: n === 1 ? first.promise : n === 3 ? third.promise : Promise.resolve() }
    })
    try {
      await new Promise(resolve => setImmediate(resolve))
      expect(calls).toBe(4)
      expect(points).toEqual([])
      first.resolve(undefined)
      await new Promise(resolve => setImmediate(resolve))
      expect(points).toEqual(['sources', 'turn-1', 'turn-2', 'progress'])
    } finally {
      first.resolve(undefined)
      third.resolve(undefined)
      await work
    }
    expect(points).toEqual(['sources', 'turn-1', 'turn-2', 'progress', 'sources', 'turn-3', 'turn-4', 'progress'])
  })

  it('limits queued bytes and does not report failed or later indexes as durable', async () => {
    const session = Session.create(SessionId('rolling-failure'))
    const held = Promise.withResolvers<undefined>()
    const messages = Array.from({ length: 6 }, () => ({ role: 'user' as const, content: '界'.repeat(120) }))
    const progress: number[] = []
    let started = 0
    const result = new HistoryReplayWriter('rolling', messages).write(session, [], async (n) => {
      progress.push(n)
    }, undefined, undefined, undefined, 4, 900, async (write) => {
      await write()
      started++
      return { indexed: started === 1 ? held.promise : Promise.reject(new Error('unconfirmed document')) }
    })
    await new Promise(resolve => setImmediate(resolve))
    expect(started).toBe(1)
    held.resolve(undefined)
    await expect(result).rejects.toThrow('unconfirmed document')
    expect(started).toBe(2)
    expect(progress).toEqual([1])
  })

  it('keeps a repairable index failure out of progress while preserving every source for final reconciliation', async () => {
    const session = Session.create(SessionId('rolling-missing'))
    const messages = Array.from({ length: 6 }, (_, i) => ({ role: 'user' as const, content: `source ${i}` }))
    const progress: number[] = []
    let calls = 0
    await new HistoryReplayWriter('rolling', messages).write(session, [], async (n) => {
      progress.push(n)
    }, undefined, undefined, undefined, 2, 8192, async (write) => {
      await write()
      return { indexed: ++calls === 2 ? Promise.resolve(false as const) : Promise.resolve() }
    })
    expect(calls).toBe(6)
    expect(progress).toEqual([1])
    expect(textOf(session)).toBe(messages.map(row => row.content).join('\n'))
  })

  it.each(['second gap', 'unconfirmed', 'cancelled'] as const)(
    'never crosses a missing prefix when the deferred readback is blocked: %s', async (scenario) => {
      const session = Session.create(SessionId('readback'))
      const messages = Array.from({ length: 10 }, (_, i) => ({ role: 'user' as const, content: `row ${i}` }))
      const progress: number[] = []
      let calls = 0
      let checks = 0
      const recheck = async () => {
        checks++
        if (scenario === 'cancelled') throw new DOMException('cancelled', 'AbortError')
        return scenario === 'second gap'
      }
      const work = new HistoryReplayWriter('readback', messages).write(session, [], async (n) => {
        progress.push(n)
      }, undefined, undefined, undefined, 2, 8192, async (write) => {
        await write()
        calls++
        const blocked = calls === 2 || (calls === 3 && scenario === 'second gap')
        return { indexed: Promise.resolve(blocked ? recheck : undefined) }
      })
      if (scenario === 'cancelled') await expect(work).rejects.toMatchObject({ name: 'AbortError' })
      else await work
      expect(progress).toEqual([1])
      expect(checks).toBe(scenario === 'second gap' ? 0 : 1)
    },
  )

  it('preserves empty historical text without generating replacement content', () => {
    const withEmpty = [
      { role: 'user' as const, content: 'Session Date: 2023/05/20\nhello' },
      { role: 'assistant' as const, content: '' },
      { role: 'user' as const, content: 'How are you?' },
    ]
    const session = Session.create(SessionId('empty-history'), buildHistorySeed(withEmpty))

    expect(session.deriveMessages().map(message => message.role)).toEqual(['user', 'assistant', 'user'])
    expect(session.snapshotEvents().filter(event => event.type === 'turn/start')).toHaveLength(2)
    expect(textOf(session)).toContain('hello')
    expect(textOf(session)).toContain('How are you?')
  })
})
