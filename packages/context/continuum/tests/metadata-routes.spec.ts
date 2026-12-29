import { describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { metadataRequest, type MetadataRequestContext } from '../src/metadata-routes.ts'

const currentSessionId = SessionId('session-current')
const rootSessionId = SessionId('session-root')
const now = Date.UTC(2026, 11, 14, 3, 0, 0)

function context(overrides: { [K in keyof MetadataRequestContext]?: MetadataRequestContext[K] | undefined } = {}): MetadataRequestContext {
  return { now, maxPool: 8, currentSessionId, rootSessionId, turn: 5, step: 2, partition: 'longmemeval', ...overrides } as MetadataRequestContext
}

describe('metadataRequest condition mapping', () => {
  it('maps decision and task intents to their own kind groups without excluding facts', () => {
    expect(metadataRequest('我们之前决定过什么', context()).groups).toEqual([{ kinds: ['decision'] }])
    expect(metadataRequest('还有哪些未完成事项', context()).groups).toEqual([{ kinds: ['task'] }])
    expect(metadataRequest('普通问题', context()).groups).toEqual([])
  })

  it('unions several recognized conditions instead of intersecting them', () => {
    const request = metadataRequest('最近的决策和待办', context())
    expect(request.groups).toEqual([{ kinds: ['decision'] }, { kinds: ['task'] }, { recentBy: 'time' }])
    expect(request.recognized).toEqual(['kind:decision', 'kind:task', 'recent'])
  })

  it('limits the previous turn and step to the current Session', () => {
    const request = metadataRequest('刚才那一轮和上一个步骤', context())
    expect(request.groups).toEqual([
      { sessionId: currentSessionId, turn: 4 },
      { sessionId: currentSessionId, step: 1 },
    ])
    const missing = metadataRequest('刚才那一轮', context({ turn: undefined }))
    expect(missing.groups).toEqual([])
    expect(missing.unrecognized).toEqual(['previous-turn'])
  })

  it('uses eventSeq only inside one Session and source time otherwise', () => {
    expect(metadataRequest('最近三轮说了什么', context()).groups).toEqual([
      { sessionId: currentSessionId, recentBy: 'eventSeq' },
    ])
    expect(metadataRequest('近期有什么', context()).groups).toEqual([{ recentBy: 'time' }])
    expect(metadataRequest('近期有什么', context()).recentLimit).toBe(8)
  })

  it('bounds a recent time condition with the turn clock', () => {
    const request = metadataRequest('近期决定', context({ recentWindowMs: 3_600_000 }))
    expect(request.groups).toContainEqual({ recentBy: 'time', timeFrom: now - 3_600_000, timeTo: now })
    expect(metadataRequest('近期决定', context()).groups).toEqual([{ kinds: ['decision'] }, { recentBy: 'time' }])
  })

  it('maps source intents to origins', () => {
    const request = metadataRequest('用户原话里怎么说的，还有执行结果', context())
    expect(request.groups).toEqual([{ origins: ['user-message'] }, { origins: ['execution'] }])
    expect(metadataRequest('显式记忆和压缩摘要', context()).groups).toEqual([
      { origins: ['compaction'] }, { origins: ['explicit'] },
    ])
  })

  it('reads a date-only range in UTC and keeps an explicit offset verbatim', () => {
    const request = metadataRequest('2026-03-01 说了什么', context())
    expect(request.groups).toEqual([{ timeFrom: Date.UTC(2026, 2, 1), timeTo: Date.UTC(2026, 2, 1) + 86_399_999 }])
    const offset = metadataRequest('2026-03-01T08:30:00+08:00 之后', context())
    expect(offset.groups).toEqual([{
      timeFrom: Date.parse('2026-03-01T08:30:00+08:00'), timeTo: Date.parse('2026-03-01T08:30:00+08:00'),
    }])
  })

  it('reports an unresolvable time without excluding on it', () => {
    const request = metadataRequest('2026-02-30 和上周的讨论', context())
    expect(request.groups).toEqual([])
    expect(request.unrecognized).toEqual(['2026-02-30'])
    const local = metadataRequest('2026-03-01T08:30:00', context())
    expect(local.groups).toEqual([])
    expect(local.unrecognized).toEqual(['2026-03-01T08:30:00'])
  })

  it('requires the current and root Session to exist before adding them', () => {
    expect(metadataRequest('当前会话的结论', context()).groups).toEqual([{ sessionId: currentSessionId }])
    expect(metadataRequest('root session 的结论', context()).groups).toEqual([{ rootSessionId }])
    const missing = metadataRequest('root session 的结论', context({ rootSessionId: undefined }))
    expect(missing.groups).toEqual([])
    expect(missing.unrecognized).toEqual(['root-session'])
  })

  it('does not add a condition for kind, tags or supersedes intents', () => {
    expect(metadataRequest('之前那条事实和旧版本纠正', context()).groups).toEqual([])
  })

  it('rejects an invalid turn clock or capacity', () => {
    expect(() => metadataRequest('近期', context({ now: Number.NaN }))).toThrow(TypeError)
    expect(() => metadataRequest('近期', context({ maxPool: 0 }))).toThrow(TypeError)
    expect(() => metadataRequest('近期', context({ recentWindowMs: 0 }))).toThrow(TypeError)
  })
})
