import { chmod, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '@deepseek-ai/dsh-app-boot'
import type { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import ContinuumMemory, { type ContinuumMemoryAdmitter, type ContinuumMemorySelector } from '@deepseek-ai/dsh-continuum'
import { RecentRounds } from '../../../context/continuum/src/round-history.ts'
import { thresholdEvidence } from '../../../context/continuum/tests/threshold-evidence.ts'
import ContinuumNormalization from '@deepseek-ai/dsh-continuum-normalization'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import SqliteSessionQueryEngine from '@deepseek-ai/dsh-session-query-sqlite'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import Monitor from '@deepseek-ai/dsh-session-telemetry-autoeval'
import { parseDebugHistoryReplayResult } from '@deepseek-ai/dsh-sdk-protocol'
import { pythonLauncher } from '../../../context/continuum-normalization/tests/python-launcher.ts'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { describe, expect, it, vi } from 'vitest'
import { HarnessSdkJsonRpcServer } from '../src/index.ts'

const history = [
  { role: 'user' as const, content: 'My brother is 28.' },
  { role: 'assistant' as const, content: 'I will remember that.' },
  { role: 'user' as const, content: 'He moved to Paris.' },
]
const nativeHistory = history.map(({ role, content }) => ({ role, content: [{ type: 'text' as const, text: content }] }))

describe('verified settled history reuse through the SDK server', () => {
  it.each(['events', 'reference', 'snapshot'] as const)('uses a nonzero replay prefix via %s without repeating historical judgements', async (source) => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-sdk-history-reuse-'))
    const indexPath = join(root, 'memory.sqlite')
    const snapshot = source === 'snapshot'
    const optIn = snapshot ? { historySnapshot: true } : {}
    const tokenize = vi.spyOn(ContinuumNormalization.prototype, 'indexDocument')
    const monitorContext = { version: 1, rootSessionId: 'monitored', runId: 'fork-run', traceUserId: 'test', triggerKind: 'debug-replay' }
    const installMonitor = async (ctx: Context) => {
      const storage = new JsonStorageBackend(join(root, 'outbox'))
      ctx.effect(() => () => storage.close())
      await ctx.plugin(Monitor, { kv: storage.kv, limits: { maxBytes: 65536, batchItems: 32 }, pendingHandoffs: 128,
        send: async batch => ({ status: 'accepted', durable: true, count: batch.length }),
      })
    }
    let context: Context | undefined
    try {
      const configPath = join(root, 'cordis.yml')
      await writeFile(configPath, JSON.stringify([
        { id: 'projection', name: 'cordis:projection' },
        { id: 'llm', name: 'cordis:llm' },
        { id: 'sessions', name: 'cordis:sessions' },
        { id: 'persistence', name: 'cordis:persistence', config: { root: join(root, 'sessions'), compression: 'none' } },
        ...(snapshot ? [
          { id: 'subprocess', name: 'cordis:subprocess' },
          { id: 'normalization', name: 'cordis:normalization', config: {
            python: await pythonLauncher(root), maxPendingRequests: 128, timeoutMs: 10_000, workerCount: 2,
          } },
          { id: 'query', name: 'cordis:query', config: { path: ':memory:', openAt: 'never' } },
        ] : []),
        { id: 'prompt', name: 'cordis:prompt', config: {
          personaPrefix: '', personaSuffix: '', includeHarnessIdentity: false, includeRuntimeContext: false,
        } },
        { id: 'tools', name: 'cordis:tools' },
        { id: 'agents', name: 'cordis:agents' },
        { id: 'loop', name: 'cordis:loop', config: { agents: [] } },
        { id: 'memory', name: 'cordis:memory', config: {
          enabled: true, mode: 'active', admission: 'user-message', executionAdmission: 'verified',
          scopes: ['workspace'], sharing: snapshot ? 'session' : 'scoped', userPartition: 'reuse-test-user',
          ...(snapshot ? { candidatePool: 'hybrid', indexPath, sessionIndexPool: { maxOpen: 4, maxReaders: 2, maxWriters: 2 } } : {}),
          maxCandidates: 8, maxExcerptBytes: 2048, maxTotalBytes: 8192, historyReplayConcurrency: 32,
        } },
      ]))
      const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(async (_agent, input) =>
        input.candidates.map(candidate => ({ id: candidate.id, tags: ['history'] })))
      const classify = vi.fn<NonNullable<ContinuumMemoryAdmitter['classifyStoredMessage']>>(async (_agent, candidate) => ({
        id: candidate.id, tags: ['history'], taxonomy: { version: 'test', sha256: '1'.repeat(64) },
      }))
      const launch = () => boot('sdk-history-reuse-test', configPath, [], (rootContext) => {
        Object.assign(rootContext.loader.builtins, {
          projection: SessionProjectionRegistry, query: SqliteSessionQueryEngine,
          normalization: ContinuumNormalization, subprocess: LocalSubprocessRuntime,
          llm: LlmRuntime,
          sessions: SessionStore,
          persistence: JsonlSessionPersistence,
          prompt: SystemPrompt,
          tools: ToolRuntime,
          agents: AgentRegistry,
          loop: AgentLoop,
          memory: ContinuumMemory,
        })
        rootContext.provide('jev', {})
        if (snapshot) rootContext.provide('continuumMemorySelector', {
          runtimeConfiguration: () => ({ mode: 'active', selection: 'rank', minRelevance: 0,
            taxonomy: { version: 'test', sha256: '1'.repeat(64) } }),
          async select(_agent, input) {
            const expanded = await input.expandL1?.({ taxonomy: { version: 'test', sha256: '1'.repeat(64) }, tags: ['history'] })
            const ids = (expanded?.candidates ?? input.candidates).map(candidate => candidate.id)
            return { mode: 'active', selectedIds: ids, baselineIds: ids, outcome: 'jev',
              evaluation: { ...thresholdEvidence(ids), rankedIds: ids, policy: { selection: 'rank', minRelevance: 0 } } }
          },
        } satisfies ContinuumMemorySelector)
        rootContext.provide('continuumMemoryAdmitter', {
          admit: async () => ({ admitted: [] }),
          classifyStoredMessage: classify, judgeExecution: judge,
        } satisfies ContinuumMemoryAdmitter)
      })
      context = await launch()
      const adapter = new MockAdapter(Array.from({ length: 20 }, (_, i) => textResponse(`branch-answer-${i}`)))
      context.llm.registerAdapter(['recording'], adapter)
      const server = new HarnessSdkJsonRpcServer(context, {
        request: async () => { throw new Error('unexpected host request') },
        notify: () => {},
      }, { recordLlmDispatch: true, debugHistoryReplay: true, approvalPolicy: 'never' })
      const initialized = await server.initialize({ cwd: root, provider: 'recording', model: 'recording' })
      expect(initialized.capabilities).toContain('history-reuse-v1')
      const oldSessionId = 'old-replay-session'
      const oldReplayId = 'old-replay-id'
      vi.stubEnv('DSH_MAX_HISTORY_REPLAY_CONCURRENCY', '32')
      await expect(server.handleRequest('debug/session/replay-history', {
        sessionId: oldSessionId, replayId: oldReplayId, historyMessages: nativeHistory, historyReplayConcurrency: 33,
      })).rejects.toThrow(/historyReplayConcurrency/)
      if (snapshot) expect(initialized.capabilities).toContain('history-snapshot-v1')
      const enabled = optIn
      const evaluate = async (id: string) => {
        const agent = context!.agents.get(SessionId(id))!
        const memory = context!.continuumMemory
        const ticket = memory.controller(agent).beginRead({ userPartition: 'reuse-test-user', scopes: ['workspace'] })!
        const signal = AbortSignal.timeout(10_000)
        const stage = await memory.beginHybridRecall(agent, ticket, 'brother', 3, 1, signal)
        if (!stage) throw new Error('Missing history recall')
        const ranked = await memory.completeHybridRecall(agent, stage, {
          taxonomy: { version: 'test', sha256: '1'.repeat(64) }, tags: ['history'],
        }, signal)
        return ranked.candidates.map(item => [item.id, item.record.content, item.fusedRank])
      }
      const oldResult = await server.handleRequest('debug/session/replay-history', {
        ...enabled, sessionId: oldSessionId, replayId: oldReplayId, historyMessages: nativeHistory, historyReplayConcurrency: 32,
      })
      const indexed = tokenize.mock.calls.length
      expect(oldResult).toMatchObject({ canPrompt: true })
      expect(initialized.capabilities).toContain('history-seed-v1')
      const callsAfterOldReplay = { judge: judge.mock.calls.length, classify: classify.mock.calls.length }
      await using oldHandle = await context.sessionPersistence.open(SessionId(oldSessionId), 'read')
      const oldEvents = (await oldHandle.read()).events
      const start = oldEvents.findIndex(event => event.type === 'debug/history-replay-intent')
      const end = oldEvents.findLastIndex(event => event.type === 'debug/history-replay'
        && event.data.receipt.canPrompt)
      expect(start).toBeGreaterThan(0)
      expect(end).toBeGreaterThan(start)
      const baseline = snapshot ? await evaluate(oldSessionId) : []
      if (snapshot) {
        expect(baseline[0]?.[1]).toBe(history[0]?.content)
        await server.release({ sessionId: oldSessionId })
        expect(context.agents.get(SessionId(oldSessionId))).toBeUndefined()
      }
      const newSessionId = 'new-replay-session'
      const newReplayId = 'new-replay-id'
      expect(oldResult).toMatchObject({ receiptSeq: oldEvents[end]?.seq })
      const newResult = await server.handleRequest('debug/session/replay-history', {
        ...enabled, sessionId: newSessionId, replayId: newReplayId, historyMessages: history,
        settledReuse: {
          sourceSessionId: oldSessionId, sourceReplayId: oldReplayId,
          ...(source === 'events' ? { sourceEvents: oldEvents.slice(start, end + 1) } : { sourceThroughSeq: oldEvents[end]?.seq }),
        },
      })
      if (snapshot) {
        expect(indexed).toBeGreaterThan(0)
        expect(tokenize).toHaveBeenCalledTimes(indexed)
      }
      expect(newResult).toMatchObject({ canPrompt: true, sessionId: newSessionId, replayId: newReplayId })
      if (snapshot) {
        const sealed = parseDebugHistoryReplayResult(oldResult, { sessionId: oldSessionId, replayId: oldReplayId })
        expect(sealed.snapshotId).toMatch(/^[a-f0-9]{64}$/u)
        expect(newResult).toMatchObject({ snapshotId: sealed.snapshotId })
      }
      if (source !== 'events') {
        await expect(server.handleRequest('debug/session/replay-history', {
          ...enabled, sessionId: 'wrong-boundary', replayId: 'wrong-boundary', historyMessages: history,
          settledReuse: { sourceSessionId: oldSessionId, sourceReplayId: oldReplayId, sourceThroughSeq: 0 },
        })).rejects.toThrow(/source reference/)
        const children = await Promise.all(Array.from({ length: 19 }, (_, i) => server.handleRequest('debug/session/replay-history', {
          ...enabled, sessionId: `branch-${i}`, replayId: `child-${i}`, historyMessages: history,
          settledReuse: { sourceSessionId: oldSessionId, sourceReplayId: oldReplayId, sourceThroughSeq: oldEvents[end]?.seq },
        })))
        expect(children).toHaveLength(19)
        children.forEach((child, i) => { expect(child).toMatchObject({ sessionId: `branch-${i}`, canPrompt: true }) })
      }
      expect(judge).toHaveBeenCalledTimes(callsAfterOldReplay.judge)
      expect(classify).toHaveBeenCalledTimes(callsAfterOldReplay.classify)
      expect(adapter.requests).toEqual([])
      await using newHandle = await context.sessionPersistence.open(SessionId(newSessionId), 'read')
      const newEvents = (await newHandle.read()).events
      expect(newEvents.some(event => event.type === 'llm/dispatch')).toBe(false)
      if (snapshot) {
        expect(tokenize).toHaveBeenCalledTimes(indexed)
        expect(newHandle.inheritedEventCount).toBe(end + 1)
        expect(newEvents.slice(0, end + 1)).toEqual(oldEvents.slice(0, end + 1))
        const rounds = new RecentRounds(true).read(SessionId(oldSessionId), oldEvents)
        expect(rounds).toHaveLength(2)
        expect(new RecentRounds(true).read(SessionId(newSessionId), newEvents, newHandle.inheritedEventCount)).toEqual(rounds)
        const files = (await readdir(`${indexPath}.sessions`)).filter(name => name.endsWith('.sqlite'))
        const count = files.map((name) => {
          const db = new DatabaseSync(join(`${indexPath}.sessions`, name), { readOnly: true })
          try { return db.prepare('SELECT count(*) AS n FROM bm25_documents').get()?.n } finally { db.close() }
        })
        expect(count.filter(n => n !== 0)).toEqual([indexed])
        const keys = oldEvents.flatMap(event => event.type === 'continuum/memory-record'
          ? [{ recordId: event.data.record.id, revision: event.data.record.revision }] : [])
        for (const id of [newSessionId, 'branch-0', 'branch-18']) {
          expect(await evaluate(id)).toEqual(baseline)
          const agent = context.agents.get(SessionId(id))!
          const read = await context.continuumMemory.resolveRecordKeys(agent, keys, AbortSignal.timeout(5000))
          expect(read.map(row => row.record?.id)).toEqual(keys.map(key => key.recordId))
          expect(read[0]?.record?.content).toBe(history[0]?.content)
          expect(read[0]?.record?.sourceRefs[0].sessionId).toBe(id)
        }
      }
      for (const event of newEvents.slice(newHandle.inheritedEventCount)) {
        if (event.type !== 'continuum/memory-record') continue
        expect(event.data.record.sourceRefs.every(ref => ref.sessionId === newSessionId)).toBe(true)
      }
      if (source !== 'events') {
        const ids = [newSessionId, ...Array.from({ length: 19 }, (_, i) => `branch-${i}`)]
        const agents = context.agents
        await Promise.all(ids.map(async (sessionId, i) => {
          await server.prompt({ sessionId, contentBlocks: [{ type: 'text', text: `private-probe-${i}!` }] })
          await agents.get(SessionId(sessionId))!.whenIdle()
        }))
        expect(adapter.requests).toHaveLength(20)
        const seen = new Set<string>()
        for (const request of adapter.requests) {
          const text = JSON.stringify(request.messages)
          const questions = text.match(/private-probe-\d+!/g) ?? []
          expect(questions).toHaveLength(1)
          expect(text).not.toContain('branch-answer-')
          for (const question of questions) seen.add(question)
        }
        expect(seen.size).toBe(20)
        if (!snapshot) expect((await oldHandle.read()).events).toEqual(oldEvents)
        else {
          await Promise.all(ids.map(id => context!.continuumMemory.whenSettled(agents.get(SessionId(id))!)))
          const own = (await newHandle.read()).events.slice(end + 1)
          const probe = own.find(event => event.type === 'continuum/memory-record' && event.data.record.content === 'private-probe-0!')
          if (probe?.type !== 'continuum/memory-record') throw new Error('Missing branch memory')
          const key = { recordId: probe.data.record.id, revision: probe.data.record.revision }
          const read = async (id: string) => (await context!.continuumMemory.resolveRecordKeys(
            agents.get(SessionId(id))!, [key], AbortSignal.timeout(5000)))[0]
          expect((await read(newSessionId))?.record?.content).toBe('private-probe-0!')
          expect(await read('branch-0')).toMatchObject({ unresolved: 'missing-source' })
          const sealed = parseDebugHistoryReplayResult(oldResult, { sessionId: oldSessionId, replayId: oldReplayId })
          const path = join(`${indexPath}.history`, `${sealed.snapshotId}.sqlite`)
          const ordinary = await server.handleRequest('debug/session/replay-history', {
            sessionId: 'ordinary', replayId: 'no-opt-in', historyMessages: nativeHistory, historyReplayConcurrency: 32,
          })
          expect(ordinary).toMatchObject({ canPrompt: true, indexPersistence: 'durable' })
          expect(ordinary).not.toHaveProperty('snapshotId')
          expect((await evaluate('ordinary')).map(row => row.slice(1))).toEqual(baseline.map(row => row.slice(1)))
          expect(await readdir(`${indexPath}.history`)).toEqual([`${sealed.snapshotId}.sqlite`])
          const legacy = parseDebugHistoryReplayResult(ordinary, { sessionId: 'ordinary', replayId: 'no-opt-in' })
          await expect(server.handleRequest('debug/session/replay-history', {
            sessionId: 'blocked', replayId: 'must-not-mount', historyMessages: nativeHistory, historySnapshot: true,
            settledReuse: { sourceSessionId: 'ordinary', sourceReplayId: 'no-opt-in', sourceThroughSeq: legacy.receiptSeq },
          })).rejects.toThrow(/no matching sealed/)
          expect(await context.sessionPersistence.stat(SessionId('blocked'))).toBeUndefined()
          await installMonitor(context)
          const monitored = await server.handleRequest('debug/session/replay-history', {
            sessionId: 'monitored', replayId: 'monitored-id', historyMessages: history, historySnapshot: true, monitorContext,
            settledReuse: { sourceSessionId: oldSessionId, sourceReplayId: oldReplayId, sourceThroughSeq: end },
          })
          expect(monitored).toMatchObject({ canPrompt: true, snapshotId: sealed.snapshotId })
          await server.shutdown()
          await context.fiber.dispose()
          context = await launch()
          await installMonitor(context)
          const after = new MockAdapter([textResponse('resumed'), textResponse('monitored-answer')])
          context.llm.registerAdapter(['recording'], after)
          const reopened = new HarnessSdkJsonRpcServer(context, {
            request: async () => { throw new Error('unexpected host request') }, notify: () => {},
          }, { recordLlmDispatch: true, debugHistoryReplay: true, approvalPolicy: 'never' })
          await reopened.initialize({ cwd: root, provider: 'recording', model: 'recording' })
          const retry = { historySnapshot: true, replayId: newReplayId, sessionId: newSessionId, historyMessages: history,
            settledReuse: { sourceSessionId: oldSessionId, sourceReplayId: oldReplayId, sourceThroughSeq: end } }
          const prior = tokenize.mock.calls.length
          expect(await reopened.handleRequest('debug/session/replay-history', retry)).toEqual(newResult)
          expect(tokenize).toHaveBeenCalledTimes(prior)
          await expect(reopened.handleRequest('session/prompt', { sessionId: 'missing-branch',
            historySnapshotId: sealed.snapshotId, contentBlocks: [{ type: 'text', text: 'do not dispatch' }] }))
            .rejects.toThrow(/snapshot/i)
          expect(await context.sessionPersistence.stat(SessionId('missing-branch'))).toBeUndefined()
          await expect(reopened.handleRequest('session/prompt', { sessionId: newSessionId,
            historySnapshotId: '0'.repeat(64), contentBlocks: [{ type: 'text', text: 'wrong base' }] }))
            .rejects.toThrow(/snapshot/i)
          await reopened.prompt({ sessionId: newSessionId, historySnapshotId: sealed.snapshotId!,
            contentBlocks: [{ type: 'text', text: 'after restart' }] })
          const restored = context.agents.get(SessionId(newSessionId))!
          await restored.whenIdle()
          expect(after.requests).toHaveLength(1)
          expect(JSON.stringify(after.requests[0]?.messages)).toContain('private-probe-0!')
          expect(JSON.stringify(after.requests[0]?.messages)).not.toContain('private-probe-1!')
          await context.continuumMemory.whenSettled(restored)
          const records = await context.continuumMemory.resolveRecordKeys(restored, [key], AbortSignal.timeout(5000))
          expect(records[0]?.record?.content).toBe('private-probe-0!')
          await reopened.handleRequest('session/prompt', { sessionId: 'monitored', monitorContext,
            contentBlocks: [{ type: 'text', text: 'prompt after monitored fork restart' }] })
          await context.agents.get(SessionId('monitored'))!.whenIdle()
          expect(after.requests).toHaveLength(2)
          expect(JSON.stringify(after.requests[1]?.messages)).not.toContain('private-probe-')
          await chmod(path, 0o600)
          await expect(reopened.prompt({ sessionId: newSessionId, contentBlocks: [{ type: 'text', text: 'blocked' }] }))
            .rejects.toThrow(/read-only/)
          expect(after.requests).toHaveLength(2)
          await reopened.shutdown()
        }
      }
    } finally {
      tokenize.mockRestore()
      vi.unstubAllEnvs()
      await context?.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)
})
