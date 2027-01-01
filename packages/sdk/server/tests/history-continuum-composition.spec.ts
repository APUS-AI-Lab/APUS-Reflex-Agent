import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import Jev from '../../../experimental/apus-dsh-jev-plugin/src/index.ts'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '@deepseek-ai/dsh-app-boot'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEventNotification } from '@deepseek-ai/dsh-sdk-protocol'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local'
import ContinuumMemory, { type ContinuumMemoryAdmitter } from '@deepseek-ai/dsh-continuum'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { HarnessSdkJsonRpcServer } from '../src/index.ts'
import ContinuumJev from '../../../experimental/continuum-jev/src/index.ts'

const history = [
  { role: 'user' as const, content: 'My brother is 28.' },
  { role: 'assistant' as const, content: 'I will remember that.' },
  { role: 'user' as const, content: 'He moved to Paris.' },
]
const query = 'How old is my brother?'
const archivedTime = {
  raw: '2023/08/11 (Fri) 00:01', value: '2023-08-11T00:01', precision: 'minute', granularity: 'session', zone: 'unspecified',
}
const timeline = {
  version: 1, basis: 'session', source: 'fixture', messageCount: 3,
  historySha256: '724bce1f9cc71cc44368a13b0274d3a80db5cb28ac66fabf22a7cbc7765d24da',
  sha256: '17a27c47929fab2a068a854b42cd359eea0bebd544dfc83fe87385817c8c8894',
  segments: [
    { start: 0, end: 2, sourceSessionIndex: 0, rawMessageCount: 3, omittedMessageIndices: [1], statementTime: archivedTime },
    { start: 2, end: 3, sourceSessionIndex: 1, rawMessageCount: 1, omittedMessageIndices: [], statementTime: null },
  ],
}

function textBlocks(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((block: unknown): string[] => {
    if (typeof block === 'object' && block !== null && 'type' in block && block.type === 'text'
      && 'text' in block && typeof block.text === 'string') return [block.text]
    return []
  })
}

interface ReplayScenario {
  name: string
  memoryEnabled: boolean
  indexConfirmed: boolean
  indexPending: boolean
  parallel?: boolean
  cancelReplay?: boolean
  slots?: number
  interruptAppend?: boolean
  requestLimits?: boolean
  rollingHybrid?: boolean
  gap?: number | 'invalid'
  midGap?: boolean
  lostWorker?: boolean
  requested?: number
  nativeBatch?: boolean
  singleQuestion?: boolean
  noMatchTags?: boolean
  paired?: boolean
  longBatch?: boolean
  batchScoring?: boolean
  lookup?: string
}

describe('two-phase history through a real Loader composition', () => {
  it.each<ReplayScenario>([
    { name: 'native history', memoryEnabled: false, indexConfirmed: true, indexPending: false },
    { name: 'indexed Continuum', memoryEnabled: true, indexConfirmed: true, indexPending: false },
    { name: 'overlapping first replay', memoryEnabled: true, indexConfirmed: true, indexPending: false, parallel: true },
    { name: 'rolling SQLite replay', memoryEnabled: true, indexConfirmed: true, indexPending: false,
      rollingHybrid: true, parallel: true, requestLimits: true },
    { name: 'rolling retry before checkpoint', memoryEnabled: true, indexConfirmed: true, indexPending: false,
      rollingHybrid: true, parallel: true, requestLimits: true, gap: 1 },
    { name: 'rolling catch-up after final repair', memoryEnabled: true, indexConfirmed: true, indexPending: false,
      rollingHybrid: true, parallel: true, requestLimits: true, gap: 2 },
    { name: 'rolling bounded final retry', memoryEnabled: true, indexConfirmed: true, indexPending: false,
      rollingHybrid: true, parallel: true, requestLimits: true, gap: 3 },
    { name: 'rolling persistent index timeout', memoryEnabled: true, indexConfirmed: false, indexPending: true,
      rollingHybrid: true, parallel: true, requestLimits: true, gap: 4 },
    { name: 'rolling permanent rejection', memoryEnabled: true, indexConfirmed: false, indexPending: true,
      rollingHybrid: true, parallel: true, requestLimits: true, gap: 'invalid' },
    { name: 'rolling mid-replay recovery before the final check', memoryEnabled: true, indexConfirmed: true, indexPending: false,
      rollingHybrid: true, parallel: true, requestLimits: true, gap: 2, midGap: true, slots: 8 },
    { name: 'rolling mid-replay gap cannot exhaust a second retry budget', memoryEnabled: true, indexConfirmed: false,
      indexPending: true, rollingHybrid: true, parallel: true, requestLimits: true, gap: 4, midGap: true, slots: 8 },
    { name: 'rolling recovery after a local indexing worker exits in a multi-reply turn', memoryEnabled: true,
      indexConfirmed: true, indexPending: false, rollingHybrid: true, parallel: true, requestLimits: true, slots: 8, lostWorker: true },
    { name: 'per-request concurrency', memoryEnabled: true, indexConfirmed: true, indexPending: false, parallel: true, requestLimits: true },
    ...['no match', 'paging', 'errors', 'ignores final', 'new sources', 'restored blocks'].map(lookup => ({
      name: `bounded lookup: ${lookup}`, memoryEnabled: true, indexConfirmed: true, indexPending: false, lookup,
    })),
    { name: 'one question per message', memoryEnabled: true, indexConfirmed: true, indexPending: false,
      batchScoring: true, nativeBatch: true, singleQuestion: true },
    { name: 'two isolated questions per batch', memoryEnabled: true, indexConfirmed: true, indexPending: false,
      batchScoring: true, nativeBatch: true, singleQuestion: true, paired: true },
    { name: 'no-match classification with one record', memoryEnabled: true, indexConfirmed: true, indexPending: false,
      batchScoring: true, nativeBatch: true, singleQuestion: true, noMatchTags: true },
    { name: 'no-match classification with coalesced records', memoryEnabled: true, indexConfirmed: true, indexPending: false,
      batchScoring: true, nativeBatch: true, singleQuestion: true, noMatchTags: true, paired: true },
    { name: 'paired compact', memoryEnabled: true, indexConfirmed: true, indexPending: false,
      batchScoring: true, nativeBatch: true, paired: true },
    { name: 'bounded compact', memoryEnabled: true, indexConfirmed: true, indexPending: false,
      batchScoring: true, nativeBatch: true, paired: true, longBatch: true },
    { name: 'long native binary batch', memoryEnabled: true, indexConfirmed: true, indexPending: false,
      batchScoring: true, nativeBatch: true, longBatch: true },
    { name: 'native binary batch', memoryEnabled: true, indexConfirmed: true, indexPending: false, batchScoring: true, nativeBatch: true },
    { name: 'selective replay', memoryEnabled: true, indexConfirmed: true, indexPending: false, batchScoring: true },
    { name: 'interrupted source append', memoryEnabled: true, indexConfirmed: true, indexPending: false, interruptAppend: true },
    { name: 'cancelled first replay', memoryEnabled: true, indexConfirmed: true, indexPending: false, parallel: true, cancelReplay: true },
    { name: 'cancelled request window', memoryEnabled: true, indexConfirmed: true, indexPending: false,
      parallel: true, cancelReplay: true, requested: 3 },
    { name: 'one admission slot', memoryEnabled: true, indexConfirmed: true, indexPending: false, parallel: true, slots: 1 },
    { name: 'unconfirmed Continuum index', memoryEnabled: true, indexConfirmed: false, indexPending: false },
    { name: 'pending Continuum index', memoryEnabled: true, indexConfirmed: false, indexPending: true },
  ])('uses the APUS memory configuration for $name', async ({
    memoryEnabled, indexConfirmed, indexPending, parallel = false, cancelReplay = false,
    slots = 4, interruptAppend = false, requestLimits = false, rollingHybrid = false, gap = 0, midGap = false, lostWorker = false,
    requested, batchScoring = false, nativeBatch = false, longBatch = false, paired = false, singleQuestion = false,
    noMatchTags = false, lookup,
  }) => {
    const bounded = lookup !== undefined
    const root = await mkdtemp(join(tmpdir(), 'dsh-sdk-history-continuum-'))
    let context: Context | undefined
    let server: HarnessSdkJsonRpcServer | undefined
    try {
      const nativeCalls: { path: string | undefined; body: { model: string; questions: Record<string, object> } }[] = []
      let endpoint: string | undefined
      if (nativeBatch) {
        const listener = createServer((req, res) => {
          let raw = ''
          req.setEncoding('utf8').on('data', (part: string) => { raw += part })
          req.on('end', () => {
            const body = JSON.parse(raw) as typeof nativeCalls[number]['body']
            nativeCalls.push({ path: req.url, body })
            const answers = Object.fromEntries(Object.keys(body.questions).map((key, index): [string, object] => {
              if (singleQuestion && Object.hasOwn(body.questions[key]!, 'criteria')) {
                const winner = key === 'm0' ? 5 : 9
                const weights: (readonly [string, number])[] = Array.from({ length: 25 }, (_, i) => [
                  [`t${i}_yes`, i === 23 ? 128 : i === winner ? 256 : 1] as const, [`t${i}_no`, 1] as const,
                ]).flat()
                const hasNone = Object.hasOwn((body.questions[key] as { criteria: object }).criteria, 'no_match')
                if (hasNone) weights.push(['no_match', 1])
                const total = hasNone ? 433 : 432
                const probabilities = Object.fromEntries(weights.reverse().map(([id, w]) => [id, w / total] as const))
                return [key, { type: 'choice', probabilities, choice: `t${winner}_yes`, confidence: 256 / total }]
              }
              const yes = index % 25 === 0 ? 0.97 : 0.03
              return [key, { type: 'noul', noul: yes, probabilities: { yes, no: 1 - yes } }]
            }))
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ object: 'structured_decision', model: body.model, answers, usage: { input_tokens: 2345, output_tokens: 0 } }))
          })
        })
        await new Promise<void>((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve))
        onTestFinished(async () => { await listener[Symbol.asyncDispose]() })
        const address = listener.address()
        if (!address || typeof address === 'string') throw new Error('Missing test listener')
        endpoint = `http://127.0.0.1:${address.port}/v1`
      }
      const configPath = join(root, 'cordis.yml')
      await writeFile(configPath, JSON.stringify([
        { id: 'projection', name: 'cordis:projection' },
        { id: 'llm', name: 'cordis:llm' },
        { id: 'sessions', name: 'cordis:sessions' },
        { id: 'persistence', name: 'cordis:persistence', config: { root: join(root, 'sessions'), compression: 'none' } },
        { id: 'prompt', name: 'cordis:prompt', config: {
          personaPrefix: '', personaSuffix: '', includeHarnessIdentity: false, includeRuntimeContext: false,
        } },
        { id: 'tools', name: 'cordis:tools' },
        { id: 'tokenMeter', name: 'cordis:token-meter' },
        ...(nativeBatch ? [{ id: 'native', name: 'cordis:native', config: {
          ...(paired || singleQuestion ? { strictStructuredDecision: true, maxConcurrentRequests: 8, maxInFlightBytes: 131072,
            maxConcurrentPerSession: 2, maxBatchTokens: 131072, maxInputTokens: 65536 } : {}),
          endpoint, model: 'native-fixture', providerId: 'fixture', protocol: 'openjev',
          questionsPerRequest: singleQuestion ? 1 : 4, stopOnProviderFailure: true,
        } }] : []),
        ...(batchScoring ? [{ id: 'decision', name: 'cordis:decision', config: {
          ...(paired ? { compactNativeTags: true, compactBatchRows: 2 } : {}),
          ...(singleQuestion ? { compactNativeTags: true, singleQuestionTags: true, noMatchTags } : {}),
          mode: 'active', batchTagScoring: true, sessionDataClasses: ['workspace'], ...(nativeBatch ? { maxRequestBytes: 131072 } : {}),
          tagsPath: new URL('../../../experimental/continuum-jev/config/l1-memory-tags-interface-children.json', import.meta.url).pathname,
          privacyPolicy: { mode: 'controlled', approvedRemoteIds: ['fixture'], approvedRemoteDataClasses: ['workspace'] },
        } }] : []),
        { id: 'agents', name: 'cordis:agents' },
        { id: 'loop', name: 'cordis:loop', config: { agents: [] } },
        { id: 'memory', name: 'cordis:memory', config: {
          enabled: memoryEnabled,
          mode: memoryEnabled ? 'active' : 'off',
          admission: 'user-message',
          executionAdmission: memoryEnabled ? 'verified' : 'off',
          scopes: ['workspace'],
          maxCandidates: 8,
          maxExcerptBytes: 200,
          maxTotalBytes: 2048,
          historyRetainTokens: 1,
          historyReplayConcurrency: slots,
          ...(rollingHybrid ? { candidatePool: 'hybrid', sharing: 'session', userPartition: 'sdk-local', indexPath: join(root, 'index.sqlite') } : {}),
          ...(bounded ? { sharing: 'session', evidenceCoverageMode: 'active', maxHistoryLookupSteps: 6, historyRetainTokens: 2048 } : {}),
        } },
      ]))
      const started = Promise.withResolvers<undefined>()
      const release = Promise.withResolvers<undefined>()
      const judging = new Set<string>()
      const aborted = new Set<string>()
      let inProgress = 0
      let maximum = 0
      const overlap = async (kind: string, signal: AbortSignal): Promise<void> => {
        if (requestLimits) {
          signal.throwIfAborted()
          maximum = Math.max(maximum, ++inProgress)
          await new Promise<void>(resolve => setImmediate(resolve))
          inProgress--
          return
        }
        if (!parallel) return
        judging.add(kind)
        started.resolve(undefined)
        const cancelled = Promise.withResolvers<never>()
        const abort = () => { aborted.add(kind); cancelled.reject(signal.reason) }
        signal.addEventListener('abort', abort, { once: true })
        try {
          signal.throwIfAborted()
          await Promise.race([release.promise, cancelled.promise])
        } finally {
          signal.removeEventListener('abort', abort)
        }
      }
      const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(
        async (_agent, input, signal) => {
          await overlap('execution', signal)
          return input.candidates.map(candidate => ({ id: candidate.id, tags: ['history'] }))
        },
      )
      let userDecisions = 0
      const classify: NonNullable<ContinuumMemoryAdmitter['classifyStoredMessage']> = async (_agent, candidate, _writeId, _isCurrent, signal) => {
        userDecisions++
        await overlap(candidate.content, signal)
        return { id: candidate.id, tags: ['history'], taxonomy: { version: 'test', sha256: '1'.repeat(64) } }
      }
      const positions: number[] = []
      const attempts = new Map<string, number>()
      context = await boot('sdk-history-test', configPath, [], (rootContext) => {
        Object.assign(rootContext.loader.builtins, {
          native: Jev,
          decision: ContinuumJev,
          projection: SessionProjectionRegistry,
          llm: LlmRuntime,
          sessions: SessionStore,
          persistence: JsonlSessionPersistence,
          prompt: SystemPrompt,
          tools: ToolRuntime,
          'token-meter': TokenMeter,
          agents: AgentRegistry,
          loop: AgentLoop,
          memory: ContinuumMemory,
        })
        // Continuum's feature switch requires the Reflex service to be present.
        // The history write path does not call Jev; this test keeps that boundary local.
        if (!nativeBatch) rootContext.provide('jev', batchScoring ? {
          isEnabled: () => true,
          providerInfo: () => ({ id: 'fixture', endpoint: 'https://fake.invalid', model: 'fixture' }),
          async scorePositions({ count }: { count: number }) {
            positions.push(count)
            const offsets = Array.from({ length: count }, (_, i) => 20 + i * 5)
            return { model: 'fixture', usage: { inputTokens: 2048, outputTokens: 1 }, jev_scores: {
              version: 1, yes_id: 7179, no_id: 2233, positions: offsets,
              yes: offsets.map((_, i) => i % 25 ? -6 : -0.5), no: offsets.map(() => -1),
            } }
          },
        } : {})
        if (rollingHybrid) rootContext.provide('continuumTextRanker', {
          untaggedLimit: 0,
          rank: async () => [],
          rankStored: async () => { throw new Error('Unexpected query during replay') },
          fuse: async () => { throw new Error('Unexpected fusion during replay') },
          indexDocument: async (record: { id: string; content: string }) => {
            const count = (attempts.get(record.id) ?? 0) + 1
            attempts.set(record.id, count)
            if (attempts.keys().next().value === record.id && gap === 'invalid') {
              throw Object.assign(new Error('untrusted response body'), { indexFailure: { phase: 'decode', kind: 'invalid' } })
            }
            if (lostWorker && record.content.startsWith('worker input ') && count <= 2) {
              throw Object.assign(new Error('local stream closed'), {
                indexFailure: { phase: 'execution', kind: 'transport', inputBytes: 11_372, elapsedMs: 13 },
              })
            }
            const target = midGap ? record.content.startsWith('long input ') : attempts.keys().next().value === record.id
            if (target && typeof gap === 'number' && count <= gap) {
              throw Object.assign(new DOMException('private source must not leak', 'TimeoutError'), {
                indexFailure: { phase: 'response', kind: 'timeout', inputBytes: 7, outputBytes: 2048, elapsedMs: 4123, secret: 'private' },
              })
            }
            return {
              algorithmVersion: 'bm25-rrf-v1', unicodeVersion: '15.1.0', regexVersion: '2026.12.2',
              lengths: { 2: 1, 3: 1, 4: 1, 5: 1, 6: 1, 7: 1, 8: 1 },
              postings: [{ order: 2, term: 'sample', tf: 1, spans: [{ start: 0, end: 1 }] }], complete: true, unexamined: [],
            }
          },
        })
        if (!batchScoring) rootContext.provide('continuumMemoryAdmitter', {
          admit: async () => ({ admitted: [] }),
          judgeExecution: judge,
          ...(parallel || interruptAppend ? { classifyStoredMessage: classify } : {}),
        } satisfies ContinuumMemoryAdmitter)
        rootContext.provide('sessionQuery', {
          observeSession: async (id: SessionId) => {
            const persistence = rootContext.get('sessionPersistence')
            if (persistence === undefined) throw new Error('session persistence is unavailable')
            const handle = await persistence.open(id, 'read').catch((error: unknown) => {
              if (error instanceof Error && error.name === 'SessionPersistenceNotFoundError') {
                throw Object.assign(new Error('session not found', { cause: error }), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
              }
              throw error
            })
            await using reader = handle
            return { header: reader.header, [Symbol.dispose]: () => {} }
          },
        })
      })
      let executions = 0
      if (bounded) {
        for (const name of ['history_search', 'history_read', 'reflex_memory']) context.tools.register(defineContentToolFixture({
          name, description: 'Read source history.', parameters: {},
          async execute() {
            executions++
            if (lookup === 'errors') throw new Error('Source event is not a readable message')
            if (lookup === 'restored blocks') {
              const reference = `1:${Math.min(executions, 2)}`
              return [{ type: 'text', text: JSON.stringify({ matches: [{ reference, excerpt: `Source ${reference}` }], more: false }) }]
            }
            if (lookup === 'paging' || lookup === 'new sources') {
              const start = lookup === 'paging' ? Math.min(executions, 2) : executions
              return [{ type: 'text', text: `Source event #1, characters ${start}–${start + 1} of 32:\n\n${start}\n\n[more]` }]
            }
            return [{ type: 'text', text: 'No match (scanned 3 message(s), matched 0).' }]
          },
        }))
      }
      const limit = lookup === 'paging' || lookup === 'restored blocks' ? 5 : lookup === 'new sources' ? 6 : 3
      const lookupTool = (index: number) => {
        if (lookup === 'restored blocks') return 'reflex_memory'
        return lookup === 'paging' || lookup === 'new sources' || index % 2 ? 'history_read' : 'history_search'
      }
      const adapter = new MockAdapter(bounded ? [
        ...Array.from({ length: limit }, (_, i) => toolCallResponse(`lookup-${i}`, lookupTool(i), {})),
        lookup === 'ignores final' ? toolCallResponse('rogue', 'history_search', {}) : textResponse('One value is missing.'),
        textResponse('Next turn.'),
      ] : [textResponse('28'), textResponse('28 again')])
      context.llm.registerAdapter(['recording'], adapter)
      const notifications: { method: string; params?: object }[] = []
      server = new HarnessSdkJsonRpcServer(context, {
        request: async () => { throw new Error('unexpected host JSON-RPC request') },
        notify: (method, params) => {
          notifications.push(params === undefined ? { method } : { method, params })
        },
      }, { recordLlmDispatch: true, debugHistoryReplay: memoryEnabled, ...(requestLimits ? { debugHistoryCaseConcurrency: 4 } : {}) })
      const initialized = await server.initialize({ cwd: root, provider: 'recording', model: 'recording' })
      expect(initialized.capabilities?.includes('native-history/open-v1') ?? false).toBe(!memoryEnabled)
      expect(initialized.capabilities).toContain('history-timeline-v1')
      if (bounded) {
        const id = 'bounded-lookup'
        await expect(server.handleRequest('debug/session/replay-history', {
          sessionId: id, replayId: id, historyMessages: history,
        })).resolves.toMatchObject({ canPrompt: true })
        const agent = context.agents.get(SessionId(id))!
        const prompt = async (text: string) => {
          await server!.prompt({ sessionId: id, contentBlocks: [{ type: 'text', text }] })
          await agent.whenIdle()
        }
        await prompt('How many days did we spend in both towns?')
        expect(adapter.requests[0]?.tools?.length).toBeGreaterThan(0)
        expect(executions).toBe(limit)
        expect(adapter.requests).toHaveLength(limit + 1)
        expect(adapter.requests[limit - 1]?.tools?.length).toBeGreaterThan(0)
        expect(adapter.requests[limit]?.tools ?? []).toEqual([])
        expect(JSON.stringify(adapter.requests[limit]?.messages)).toContain('Do not infer a total')
        await prompt('Check another source.')
        expect(adapter.requests[limit + 1]?.tools?.length).toBeGreaterThan(0)
        expect(JSON.stringify(adapter.requests[limit + 1]?.messages)).not.toContain('Do not infer a total')
        return
      }
      if (batchScoring) {
        const messages = Array.from({ length: 16 }, (_, i) => [
          { role: 'user', content: longBatch ? `订单${i}${'甲'.repeat(596)}` : `I ordered item ${i}.` },
          { role: 'assistant', content: longBatch ? `回执${i}${'乙'.repeat(596)}` : `Item ${i} is ready.` },
        ]).flat()
        const params = { sessionId: 'selective-replay', replayId: 'grouped', historyMessages: messages, historyReplayConcurrency: 4 }
        const result = await server.handleRequest('debug/session/replay-history', params)
        expect(result).toMatchObject({ canPrompt: true, replayedMessages: 32, replayedTurns: 16, admittedRecords: 32 })
        await using handle = await context.sessionPersistence.open(SessionId(params.sessionId), 'read')
        const { events } = await handle.read()
        const prepared = events.flatMap(e => e.type === 'continuum/memory-admission' && e.data.phase === 'prepared' ? [e.seq] : [])
        const completed = events.flatMap(e => e.type === 'continuum/memory-admission' && e.data.phase === 'settled' ? [e.data.preparedSeq] : [])
        expect(prepared).toHaveLength(32)
        expect(completed.toSorted()).toEqual(prepared.toSorted())
        expect(events.flatMap(e => e.type === 'debug/history-replay-progress' ? [e.data.nextMessageIndex] : []))
          .toEqual(Array.from({ length: 16 }, (_, i) => 2 * (i + 1)))
        if (singleQuestion) {
          const count = paired ? 16 : 32
          expect(nativeCalls).toHaveLength(count)
          for (const { path, body } of nativeCalls) {
            expect(path).toBe('/v1/systemone')
            expect(Object.keys(body.questions)).toEqual(paired ? ['m0', 'm1'] : ['m0'])
            expect(body).toHaveProperty('state.topics.length', 25)
            expect(body).not.toHaveProperty('single')
            for (const question of Object.values(body.questions)) {
              expect(question).toHaveProperty('type', 'choice')
              const keys = Array.from({ length: 25 }, (_, i) => noMatchTags
                ? [`t${i}_no`, `t${i}_yes`] : [`t${i}_yes`, `t${i}_no`]).flat()
              if (noMatchTags) keys.push('no_match')
              expect(Object.keys((question as { criteria: object }).criteria)).toEqual(keys)
            }
            if (paired) {
              const first = JSON.stringify(body.questions.m0)
              const next = JSON.stringify(body.questions.m1)
              const pattern = /I ordered item \d+|Item \d+ is ready/gu
              expect(first.match(pattern)).toHaveLength(1)
              expect(next.match(pattern)).toHaveLength(1)
              expect(first.match(pattern)).not.toEqual(next.match(pattern))
            }
          }
          const settled = events.flatMap(e => e.type === 'continuum/memory-admission' && e.data.phase === 'settled' ? [e.data] : [])
          expect(settled.filter(r => r.response?.usage)).toHaveLength(count)
          for (const row of settled) {
            const state = row.request?.state
            const position = typeof state === 'object' && state && 'rowOffset' in state ? state.rowOffset : undefined
            if (typeof position !== 'number') throw new Error('Missing record offset')
            expect(paired ? [0, 1] : [0]).toContain(position)
            const tag = position === 0 ? 'library:education-sports' : 'library:history-geography'
            expect(row.admittedTags).toEqual([[tag, 'library:computing-information', 'library:interface-properties']])
            expect(Object.keys(row.response?.answers ?? {})).toEqual([`m${String(position)}`])
            expect(row.request?.state).toMatchObject({
              protocol: noMatchTags ? 'systemone_choice_no_match_v2' : 'systemone_choice_pairs_v1', count: paired ? 2 : 1,
            })
            if (noMatchTags) {
              expect(state).toMatchObject({ policy: { vetoAbove: 0.45, protectAtLeast: 0.1, cuts: { length: 25 } } })
              expect(state).not.toHaveProperty('margin')
              expect(row.response?.answers[`m${position}`]).toHaveProperty('probabilities.no_match')
            }
            expect(Object.values(row.response?.answers ?? {}).map(a => a.type)).toEqual(['choice'])
          }
          expect(await server.handleRequest('debug/session/replay-history', params)).toEqual(result)
          expect(nativeCalls).toHaveLength(count)
          return
        }
        if (paired) {
          const count = longBatch ? 32 : 16
          expect(nativeCalls).toHaveLength(count)
          for (const { body, path } of nativeCalls) {
            expect(path).toBe('/v1/systemone')
            expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(32768)
            expect(Object.keys(body.questions)).toEqual(Array.from({ length: longBatch ? 25 : 50 }, (_, i) =>
              `m${Math.floor(i / 25)}t${i % 25}`))
            if (!longBatch) {
              const row0 = JSON.stringify(body.questions.m0t0)
              const row1 = JSON.stringify(body.questions.m1t0)
              const quote = (q: string) => q.match(/I ordered item \d+|Item \d+ is ready/u)?.[0]
              expect(quote(row0)).toBeDefined()
              expect(quote(row1)).toBeDefined()
              expect(quote(row0)).not.toEqual(quote(row1))
              expect(row0).not.toContain(quote(row1))
              expect(row0.includes('I ordered')).toBe(row1.includes('I ordered'))
            }
          }
          const receipts = events.flatMap(e => e.type === 'continuum/memory-admission' && e.data.phase === 'settled' ? [e.data] : [])
          expect(receipts.filter(r => r.response?.usage)).toHaveLength(count)
          expect(receipts.every(r => r.reason === 'judged')).toBe(true)
          expect(await server.handleRequest('debug/session/replay-history', params)).toEqual(result)
          expect(nativeCalls).toHaveLength(count)
          return
        }
        if (nativeBatch) {
          expect(nativeCalls.map(c => c.path)).toEqual(Array.from({ length: 4 }, () => '/v1/systemone'))
          for (const { body } of nativeCalls) {
            expect(body.model).toBe('native-fixture')
            expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(32_768)
            if (longBatch) expect(JSON.stringify(body)).toMatch(/甲{596}|乙{596}/u)
            expect(Object.keys(body.questions)).toEqual(Array.from({ length: 200 }, (_, i) => `m${Math.floor(i / 25)}t${i % 25}`))
            expect(body).not.toHaveProperty('messages')
          }
          const receipts = events.flatMap(e => e.type === 'continuum/memory-admission' && e.data.phase === 'settled' ? [e.data] : [])
          expect(receipts.filter(row => row.response?.usage)).toHaveLength(4)
          expect(receipts.every(row => row.reason === 'judged')).toBe(true)
          expect(receipts[0]).toMatchObject({ request: { state: { protocol: 'systemone_noul_v1', count: 200 } } })
        } else expect(positions).toEqual([200, 200, 200, 200])
        const progress = events.flatMap(e => e.type === 'debug/history-replay-progress' ? [e.seq] : [])
        expect(events.filter(e => e.type === 'session/flushed' && e.seq > progress[0]! && e.seq < progress.at(-1)!)).toEqual([])
        expect(await server.handleRequest('debug/session/replay-history', params)).toEqual(result)
        expect(nativeBatch ? nativeCalls : positions).toHaveLength(4)
        return
      }
      if (requestLimits) {
        const messages = Array.from({ length: 4 }, (_, i) => [
          { role: 'user', content: `Input ${i}` }, { role: 'assistant', content: `Answer ${i}` },
        ]).flat()
        expect(initialized.capabilities).toContain('replay-concurrency-v1')
        for (const value of [0, -1, 1.5, true, '2', null, slots + 1, 17]) {
          await expect(server.handleRequest('debug/session/replay-history', {
            replayId: 'invalid', sessionId: 'invalid', historyMessages: messages, historyReplayConcurrency: value,
          })).rejects.toThrow(/historyReplayConcurrency/)
        }
        expect(context.agents.get(SessionId('invalid'))).toBeUndefined()
        if (rollingHybrid) {
          const params = { sessionId: 'sdk-rolling', replayId: 'sdk-rolling', historyMessages: messages, historyReplayConcurrency: 4 }
          const windows = vi.spyOn(context.continuumMemory, 'admitReplayWindow')
          if (lostWorker) {
            // The 79th turn starts at message 158 and contains two distinct assistant replies.
            const doubleReplies = new Set([12, 79, 96, 205, 215])
            const historyMessages = Array.from({ length: 236 }, (_, i) => [
              { role: 'user', content: i === 78 ? 'worker input ' + 'x'.repeat(11_359) : `input ${i}` },
              { role: 'assistant', content: `first ${i}` },
              ...(doubleReplies.has(i + 1) ? [{ role: 'assistant', content: `second ${i}` }] : []),
            ]).flat()
            expect(historyMessages).toHaveLength(477)
            const result = await server.handleRequest('debug/session/replay-history', {
              ...params, historyMessages, historyReplayConcurrency: slots,
            })
            await using reader = await context.sessionPersistence.open(SessionId(params.sessionId), 'read')
            const { events } = await reader.read()
            const points = events.flatMap(e => e.type === 'debug/history-replay-progress' ? [e.data.nextMessageIndex] : [])
            expect(points).toContain(157)
            expect(points.some(n => n > 157 && n < 477)).toBe(true)
            expect(points.at(-1)).toBe(477)
            expect(result).toMatchObject({ canPrompt: true, replayedMessages: 477, replayedTurns: 236, indexPersistence: 'durable' })
            expect(userDecisions).toBe(236)
            expect(judge).toHaveBeenCalledTimes(236)
            expect(windows).toHaveBeenCalledTimes(236)
            const source = events.filter(e => e.type === 'user/message')[78]!
            const recordId = `${params.sessionId}:${source.seq}`
            expect([...attempts.entries()].filter(([, n]) => n > 1)).toEqual([[recordId, 3]])
            expect(events.findLast(e => e.type === 'debug/history-replay')?.data).toMatchObject({
              indexFailures: [{ recordId, phase: 'execution', kind: 'transport', inputBytes: 11_372, recovered: true }],
            })
            const db = new DatabaseSync(join(root, 'index.sqlite'), { readOnly: true })
            try {
              expect(db.prepare(`SELECT s.event_seq, d.complete, t.complete AS tagged, c.status
                FROM bm25_documents d JOIN bm25_sources s USING (user_id, record_id, revision)
                JOIN bm25_tags t USING (user_id, record_id, revision)
                JOIN bm25_checkpoints c USING (user_id, record_id, revision) WHERE d.record_id=?`).all(recordId))
                .toEqual([{ event_seq: source.seq, complete: 1, tagged: 1, status: 'committed' }])
              expect(db.prepare('SELECT count(*) AS n FROM bm25_sources WHERE turn = 79').get()).toEqual({ n: 3 })
            } finally { db.close() }
            return
          }
          if (midGap) {
            // 81 turns end at 163. A long user message starts the next turn.
            const historyMessages = Array.from({ length: 249 }, (_, i) => [
              { role: 'user', content: i === 81 ? 'long input ' + 'x'.repeat(42_373) : `input ${i}` },
              { role: 'assistant', content: `answer ${i}` },
              ...(i === 0 || i === 200 ? [{ role: 'assistant', content: `second answer ${i}` }] : []),
            ]).flat()
            expect(historyMessages).toHaveLength(500)
            const result = await server.handleRequest('debug/session/replay-history', {
              ...params, historyMessages, historyReplayConcurrency: slots,
            })
            await using reader = await context.sessionPersistence.open(SessionId(params.sessionId), 'read')
            const { events } = await reader.read()
            const points = events.flatMap(e => e.type === 'debug/history-replay-progress' ? [e.data.nextMessageIndex] : [])
            expect(points).toContain(163)
            expect(windows).toHaveBeenCalledTimes(249)
            expect(judge).toHaveBeenCalledTimes(249)
            expect(maximum).toBe(8)
            if (gap === 4) {
              expect(result).toMatchObject({ canPrompt: false, replayedMessages: 500, indexPersistence: 'pending' })
              expect(points.at(-1)).toBe(163)
              expect([...attempts.values()].filter(n => n > 1)).toEqual([4])
              return
            }
            expect(points.some(n => n > 163 && n < historyMessages.length)).toBe(true)
            expect(points.at(-1)).toBe(historyMessages.length)
            expect(points.every((n, i) => i === 0 || n > points[i - 1]!)).toBe(true)
            expect(result).toMatchObject({ canPrompt: true, replayedMessages: historyMessages.length, indexPersistence: 'durable' })
            expect([...attempts.values()].filter(n => n > 1)).toEqual([3])
            const accepted = events.filter(e => e.type === 'continuum/memory-record' && e.data.operation === 'create')
            const db = new DatabaseSync(join(root, 'index.sqlite'), { readOnly: true })
            try {
              for (const table of ['bm25_documents', 'bm25_sources', 'bm25_checkpoints']) {
                expect(db.prepare(`SELECT COUNT(*) AS n, COUNT(DISTINCT record_id) AS ids FROM ${table}`).get())
                  .toEqual({ n: accepted.length, ids: accepted.length })
              }
            } finally { db.close() }
            return
          }
          const result = await server.handleRequest('debug/session/replay-history', params)
          if (gap) {
            await using reader = await context.sessionPersistence.open(SessionId(params.sessionId), 'read')
            const { events } = await reader.read()
            const confirmed = events.flatMap(e => e.type === 'debug/history-replay-progress' ? [e.data.nextMessageIndex] : [])
            const final = events.findLast(e => e.type === 'debug/history-replay')
            if (gap === 'invalid') {
              expect(result).toMatchObject({ canPrompt: false, indexPersistence: 'pending' })
              expect(confirmed).toEqual([])
              expect([...attempts.values()]).toEqual(Array(8).fill(1))
              expect(judge).toHaveBeenCalledTimes(4)
              expect(final?.data).toMatchObject({ indexFailures: [{ kind: 'invalid', phase: 'decode', recovered: false }] })
              expect(JSON.stringify(final?.data)).not.toContain('untrusted response')
              return
            }
            if (gap === 4) {
              expect(result).toMatchObject({ canPrompt: false, replayedMessages: 8, indexPersistence: 'pending' })
              expect(confirmed).toEqual([])
              expect([...attempts.values()]).toEqual([4, 1, 1, 1, 1, 1, 1, 1])
              expect(judge).toHaveBeenCalledTimes(4)
            }
            expect(final?.data).toMatchObject({ indexFailures: [{ recordId: [...attempts.keys()][0], revision: 1,
              phase: 'response', kind: 'timeout', inputBytes: 7, outputBytes: 2048, elapsedMs: 4123, recovered: gap < 4 }] })
            expect(JSON.stringify(final?.data)).not.toContain('private')
            expect(result).not.toHaveProperty('indexFailures')
            if (gap === 4) return
            expect(confirmed).toEqual(gap === 1 ? [2, 4, 6, 8] : [8])
            expect([...attempts.values()]).toEqual([gap + 1, 1, 1, 1, 1, 1, 1, 1])
          }
          expect(result).toMatchObject({ canPrompt: true, replayedTurns: 4, admittedRecords: 8, indexPersistence: 'durable' })
          expect(windows).toHaveBeenCalledTimes(4)
          expect(maximum).toBe(4)
          expect(inProgress).toBe(0)
          expect(await server.handleRequest('debug/session/replay-history', params)).toEqual(result)
          expect(judge).toHaveBeenCalledTimes(4)
          const db = new DatabaseSync(join(root, 'index.sqlite'), { readOnly: true })
          try {
            for (const table of ['bm25_documents', 'bm25_sources', 'bm25_checkpoints']) {
              expect(db.prepare(`SELECT COUNT(DISTINCT record_id) AS n FROM ${table}`).get()).toEqual({ n: 8 })
            }
            expect(db.prepare('SELECT COUNT(*) AS n FROM bm25_tags WHERE complete = 1').get()).toEqual({ n: 4 })
          } finally { db.close() }
          return
        }
        const capacity = vi.spyOn(context.continuumMemory, 'replayIndexOverlapBytes').mockReturnValue(8192)
        const windows = vi.spyOn(context.continuumMemory, 'admitReplayWindow')
        const reconciliation = vi.spyOn(context.continuumMemory, 'reconcileReplayIndexes')
        const rolling = await server.handleRequest('debug/session/replay-history', {
          sessionId: 'rolling-window', replayId: 'rolling-window', historyMessages: messages, historyReplayConcurrency: 4,
        })
        expect(rolling).toMatchObject({ canPrompt: true, replayedTurns: 4, admittedRecords: 8 })
        expect(windows).toHaveBeenCalledTimes(4)
        expect(reconciliation).toHaveBeenCalled()
        expect(maximum).toBe(4)
        expect(inProgress).toBe(0)
        capacity.mockRestore()
        windows.mockRestore()
        reconciliation.mockRestore()
        for (const value of [4, 1, 3, 2, undefined]) {
          maximum = 0
          judge.mockClear()
          const id = `request-window-${String(value)}`
          const request = {
            replayId: id, sessionId: id, historyMessages: messages,
            ...(value === undefined ? {} : { historyReplayConcurrency: value }),
          }
          const result = await server.handleRequest('debug/session/replay-history', request)
          expect(result).toMatchObject({ canPrompt: true, replayedTurns: 4, admittedRecords: 8 })
          expect(maximum).toBe(value ?? 4)
          expect(inProgress).toBe(0)
          expect(judge).toHaveBeenCalledTimes(4)
          expect(await server.handleRequest('debug/session/replay-history', request)).toEqual(result)
          await expect(server.handleRequest('debug/session/replay-history', { ...request, historyReplayConcurrency: value === 2 ? 3 : 2 }))
            .rejects.toThrow(/different history parameters/)
          expect(judge).toHaveBeenCalledTimes(4)
          await using reader = await context.sessionPersistence.open(SessionId(id), 'read')
          const events = (await reader.read()).events
          expect(events.flatMap(e => e.type === 'debug/history-replay-progress' ? [e.data.nextMessageIndex] : []))
            .toEqual([2, 4, 6, 8])
        }
        return
      }
      const sessionId = SessionId(`history-${memoryEnabled}`)
      let restoreIndex: (() => void) | undefined
      if (indexPending) {
        const append = Object.getOwnPropertyDescriptor(Session.prototype, 'append')?.value as Session['append']
        const interrupt = vi.spyOn(Session.prototype, 'append').mockImplementation(function (this: Session, ...args) {
          if (this.id === sessionId && args[0] === 'continuum/memory-index-rebuilt'
            && 'scope' in args[1] && args[1].scope === 'bounded') throw new Error('test interruption before index confirmation')
          return append.apply(this, args)
        })
        restoreIndex = () => { interrupt.mockRestore() }
      } else if (!indexConfirmed) {
        const memory = context.continuumMemory
        const originalController = memory.controller.bind(memory)
        const restores = new Map<ReturnType<typeof originalController>, () => void>()
        const controllerSpy = vi.spyOn(memory, 'controller').mockImplementation((agent) => {
          const controller = originalController(agent)
          if (!restores.has(controller)) {
            const observe = vi.spyOn(controller, 'observe').mockReturnValue([])
            restores.set(controller, () => { observe.mockRestore() })
          }
          return controller
        })
        restoreIndex = () => {
          controllerSpy.mockRestore()
          for (const restore of restores.values()) restore()
        }
      }
      if (memoryEnabled) {
        const replayParams = {
          replayId: `replay-${memoryEnabled}-${indexConfirmed}`,
          ...(requested === undefined ? {} : { historyReplayConcurrency: requested }),
          sessionId: String(sessionId),
          historyMessages: history,
          historyTimeline: timeline,
        }
        if (interruptAppend) {
          const append = Object.getOwnPropertyDescriptor(Session.prototype, 'append')?.value as Session['append']
          const interruption = new Error('interrupted before publishing sources')
          const fault = vi.spyOn(Session.prototype, 'append').mockImplementation(function (this: Session, ...args) {
            if (this.id === sessionId && args[0] === 'turn/start') throw interruption
            return append.apply(this, args)
          })
          try {
            await expect(server.handleRequest('debug/session/replay-history', replayParams)).rejects.toBe(interruption)
          } finally {
            fault.mockRestore()
          }
        }
        const reconcile = vi.spyOn(context.continuumMemory, 'reconcileReplayIndexes')
        let replaying = server.handleRequest('debug/session/replay-history', replayParams)
        if (parallel) {
          await started.promise
          await new Promise<void>(resolve => setImmediate(resolve))
          const inFlight = [...judging].sort()
          const earlyProgress = context.agents.get(sessionId)?.session.snapshotEvents()
            .filter(event => event.type === 'debug/history-replay-progress')
          if (cancelReplay) {
            const rejected = expect(replaying).rejects.toThrow(/cancelled/)
            try {
              await expect(server.cancel({ sessionId: String(sessionId) })).resolves.toMatchObject({ cancelled: true })
              await rejected
              expect([...aborted].sort()).toEqual(inFlight)
              expect(context.agents.get(sessionId)?.session.snapshotEvents().filter(event => event.type === 'turn/start'))
                .toHaveLength(requested === 3 ? 2 : 1)
              await expect(server.prompt({ sessionId: String(sessionId), contentBlocks: [{ type: 'text', text: query }] }))
                .rejects.toThrow(/no durable receipt/)
            } finally {
              release.resolve(undefined)
            }
            replaying = server.handleRequest('debug/session/replay-history', replayParams)
          } else {
            release.resolve(undefined)
          }
          await replaying
          const expected = requested === 3 ? ['He moved to Paris.', 'My brother is 28.', 'execution']
            : slots > 1 ? ['My brother is 28.', 'execution'] : ['execution']
          expect(inFlight).toEqual(expected)
          expect(earlyProgress).toEqual([])
          expect(judging.has('He moved to Paris.')).toBe(true)
        }
        const replay = await replaying
        expect(reconcile).toHaveBeenCalledOnce()
        expect(replay).toMatchObject({
          replayId: `replay-${memoryEnabled}-${indexConfirmed}`,
          sessionId: String(sessionId),
          replayedMessages: 3,
          replayedTurns: 2,
          admittedRecords: 3,
          deduplicatedRecords: 0,
          rejectedCandidates: 0,
          failedCandidates: 0,
          uncoveredSources: 0,
          sourcePersistence: 'durable',
          indexPersistence: indexConfirmed ? 'durable' : indexPending ? 'pending' : 'unverified',
          historyMode: 'continuum-active',
          canPrompt: indexConfirmed,
        })
        const replayedAgent = context.agents.get(sessionId)
        if (!indexConfirmed) await expect(server.handleRequest('session/prompt', {
          sessionId: String(sessionId), contentBlocks: [{ type: 'text', text: query }],
        })).rejects.toThrow(/no durable receipt/)
        restoreIndex?.()
        const judgedBefore = judge.mock.calls.length
        const retry = await server.handleRequest('debug/session/replay-history', replayParams)
        expect(judge).toHaveBeenCalledTimes(judgedBefore)
        if (indexConfirmed) expect(retry).toEqual(replay)
        else expect(retry).toMatchObject({ canPrompt: true, indexPersistence: 'durable', admittedRecords: 3 })
        expect(context.agents.get(sessionId)).toBe(replayedAgent)
        const conflictingSessionId = `${String(sessionId)}-conflict`
        await expect(server.handleRequest('debug/session/replay-history', {
          ...replayParams,
          sessionId: conflictingSessionId,
          historyMessages: [{ role: 'user', content: 'Different source text.' }],
          historyTimeline: undefined,
        })).rejects.toThrow(/different history parameters/)
        expect(context.agents.get(SessionId(conflictingSessionId))).toBeUndefined()
      } else {
        await expect(server.handleRequest('session/open-native-history', {
          sessionId: String(sessionId), historyMessages: history, historyTimeline: timeline,
        })).resolves.toEqual({ sessionId: String(sessionId) })
      }
      await using reader = await context.sessionPersistence.open(sessionId, 'read')
      const persisted = (await reader.read()).events
      const sources = persisted.filter(event => event.type === 'assistant/message' || (event.type === 'user/message' && event.data.source.kind === 'user'))
      const written = persisted.flatMap(event => event.type === 'continuum/memory-record' && event.data.operation === 'create' ? [event.data.record] : [])
      expect(sources).toHaveLength(3)
      if (memoryEnabled) {
        expect(written.flatMap(record => record.sourceTimes ?? []).sort((a, b) => a.messageIndex - b.messageIndex)).toEqual([
          { source: { sessionId, eventSeq: sources[0]!.seq }, sourceSessionIndex: 0, messageIndex: 0, rawMessageIndex: 0, role: 'user', statementTime: archivedTime },
          { source: { sessionId, eventSeq: sources[1]!.seq }, sourceSessionIndex: 0, messageIndex: 1, rawMessageIndex: 2, role: 'assistant', statementTime: archivedTime },
          { source: { sessionId, eventSeq: sources[2]!.seq }, sourceSessionIndex: 1, messageIndex: 2, rawMessageIndex: 0, role: 'user', statementTime: null },
        ])
      } else {
        expect(written).toEqual([])
        expect(persisted.some(event => event.type === 'debug/history-replay-intent')).toBe(false)
      }
      if (!indexConfirmed) {
        const agent = context.agents.get(sessionId)
        if (agent === undefined) throw new Error('the replayed Agent is missing')
        const events = agent.session.snapshotEvents()
        expect(adapter.requests).toHaveLength(0)
        expect(events.some(event => event.type === 'user/message'
          && textBlocks(event.data.content).includes(query))).toBe(false)
        expect(events.filter(event => event.type === 'continuum/memory-record' && event.data.operation === 'create')).toHaveLength(3)
        expect(events.filter(event => event.type === 'continuum/memory-index-queued')).toHaveLength(3)
        expect(events.filter(event => event.type === 'debug/history-replay').map(event => event.data.receipt.canPrompt))
          .toEqual([false, true])
        expect(events.filter(event => event.type === 'debug/history-replay-progress')).toHaveLength(2)
        expect(events.filter(event => event.type === 'assistant/message')).toHaveLength(1)
        expect(events.filter(event => event.type === 'user/message' && event.data.source.kind === 'user')).toHaveLength(2)
        await server.prompt({ sessionId: String(sessionId), contentBlocks: [{ type: 'text', text: query }] })
        await agent.whenIdle()
        expect(adapter.requests).toHaveLength(1)
        return
      }
      if (memoryEnabled) {
        // A compacted prefix exercises real recall and persisted replay without an artificial one-token cap.
        const session = context.agents.get(sessionId)!.session
        session.append('user/message', createUserMessage({ source: { kind: 'runtime-context', form: 'snapshot', sections: [] },
          content: [{ type: 'text', text: 'Earlier conversation.' }] }), {
          surfaceOp: { op: 'replace', startSeq: sources[0]!.seq, endSeq: sources[2]!.seq }, sourceEventSeqs: sources.map(e => e.seq),
        })
      }
      await server.prompt({
        sessionId: String(sessionId),
        contentBlocks: [{ type: 'text' as const, text: query }],
      })

      const agent = context.agents.get(sessionId)
      if (agent === undefined) throw new Error('the Loader-created SDK Agent is missing')
      await agent.whenIdle()
      const events = agent.session.snapshotEvents()
      const currentQuery = events.findLast(event => event.type === 'user/message'
        && textBlocks(event.data.content).includes(query))
      if (currentQuery === undefined) throw new Error('the current query was not logged')
      const queued = events.filter(event => event.type === 'continuum/memory-index-queued')
      const replayQueued = queued.filter(event => Number(event.seq) < Number(currentQuery.seq))
      const appliedRecords = events.flatMap((event) => {
        if (event.type !== 'continuum/memory-index-rebuilt' || event.data.scope !== 'bounded') return []
        return (event.data.appliedRecords ?? []).map(record => ({ seq: event.seq, recordId: record.recordId }))
      })
      expect(adapter.requests).toHaveLength(1)
      const historyIndexes = notifications.flatMap((notification, index) => {
        if (notification.method !== 'session.event') return []
        const payload = notification.params as SessionEventNotification
        return payload.sourcePhase === 'history_replay' ? [index] : []
      })
      expect(historyIndexes).toHaveLength(12)
      const firstMemoryIndex = notifications.findIndex((notification) => {
        if (notification.method !== 'session.event') return false
        const payload = notification.params as SessionEventNotification
        return payload.event.type.startsWith('continuum/')
      })
      if (memoryEnabled) {
        const firstHistoricalUser = notifications.findIndex((notification) => {
          if (notification.method !== 'session.event') return false
          const payload = notification.params as SessionEventNotification
          return payload.sourcePhase === 'history_replay' && payload.event.type === 'user/message'
        })
        expect(firstMemoryIndex).toBeGreaterThan(firstHistoricalUser)
        if (requested === 3) {
          // All three inputs fit one window. Recovery must settle that window before publishing its first checkpoint.
          expect(firstMemoryIndex).toBeGreaterThan(Math.max(...historyIndexes))
          const progress = notifications.findIndex(notification => notification.method === 'session.event'
            && (notification.params as SessionEventNotification).event.type === 'debug/history-replay-progress')
          expect(firstMemoryIndex).toBeLessThan(progress)
        } else {
          expect(firstMemoryIndex).toBeLessThan(Math.max(...historyIndexes))
        }
        expect(notifications.some(notification => notification.method === 'session.event'
          && (notification.params as SessionEventNotification).event.type === 'debug/history-replay')).toBe(true)
      }
      const requestMessages = adapter.requests[0]!.messages
      const request = JSON.stringify(requestMessages)
      expect(request).toContain(query)
      if (memoryEnabled) {
        expect(requestMessages.some(message => message.source?.kind === 'continuum-memory')).toBe(true)
        expect(request).toContain('My brother is 28.')
        expect(request).toContain('He moved to Paris.')
        expect(request).not.toContain('"text":"My brother is 28."')
        expect(request).not.toContain('"text":"I will remember that."')
        expect(request).not.toContain('"text":"He moved to Paris."')
      } else {
        expect(request).toContain('"text":"My brother is 28."')
        expect(request).toContain('"text":"I will remember that."')
        expect(request).toContain('"text":"He moved to Paris."')
      }
      expect(request).not.toContain('历史已导入 Continuum')
      expect(request).not.toContain('user: My brother is 28.')
      const replayCandidates = events.filter(event => event.type === 'continuum/memory-write-candidates'
        && event.data.origin === 'user-message'
        && Number(event.data.triggerRef?.eventSeq) < Number(currentQuery.seq))
      const replayResults = events.filter(event => event.type === 'continuum/memory-write-result'
        && event.data.origin === 'user-message'
        && Number(event.data.triggerRef?.eventSeq) < Number(currentQuery.seq))
      const replayExecution = events.flatMap(event => event.type === 'continuum/memory-write-candidates'
        && event.data.origin === 'execution'
        && Number(event.data.triggerRef?.eventSeq) < Number(currentQuery.seq)
        ? [event.data] : [])
      if (memoryEnabled) {
        expect(context.continuumMemory.state()).toMatchObject({ enabled: true, mode: 'active' })
        expect(replayCandidates).toHaveLength(2)
        expect(replayResults).toHaveLength(2)
        if (!cancelReplay) expect(replayExecution).toHaveLength(2)
        else {
          // Cancellation and recovery retain separate audit rows for the same step.
          const records = events.filter(e => e.type === 'continuum/memory-record'
            && e.data.origin === 'execution' && Number(e.seq) < Number(currentQuery.seq))
          expect(records).toHaveLength(1)
          expect(new Set(replayExecution.filter(write => write.candidates.length !== 0).map(write => write.writeId)).size).toBe(1)
        }
        const assistantSource = events.find(event => event.type === 'assistant/message')
        expect(assistantSource?.type).toBe('assistant/message')
        if (assistantSource?.type !== 'assistant/message') throw new Error('the replayed assistant source is missing')
        if (!cancelReplay) {
          expect(replayExecution.flatMap(write => write.candidates).flatMap(candidate => candidate.sourceRefs)).toEqual([
            { sessionId: agent.session.id, eventSeq: assistantSource.seq },
          ])
          expect(replayExecution.map(write => write.coverage)).toEqual([
            { sourceWindowComplete: true, candidateListComplete: true, missingEvidence: [] },
            { sourceWindowComplete: true, candidateListComplete: true, missingEvidence: [] },
          ])
        } else {
          const latest = [...new Map(replayExecution.map(write => [write.triggerRef?.eventSeq, write])).values()]
          expect(latest).toHaveLength(2)
          expect(latest.flatMap(write => write.candidates).flatMap(candidate => candidate.sourceRefs)).toEqual([
            { sessionId: agent.session.id, eventSeq: assistantSource.seq },
          ])
          expect(latest.map(write => write.coverage)).toEqual([
            { sourceWindowComplete: true, candidateListComplete: true, missingEvidence: [] },
            { sourceWindowComplete: true, candidateListComplete: true, missingEvidence: [] },
          ])
        }
        expect(replayQueued).toHaveLength(indexConfirmed ? 3 : 0)
        if (indexConfirmed) {
          expect(replayQueued.every(queuedEvent => appliedRecords.some(record =>
            Number(record.seq) < Number(currentQuery.seq)
            && String(record.recordId) === String(queuedEvent.data.recordId)))).toBe(true)
        }
      } else {
        expect(replayCandidates).toHaveLength(0)
        expect(replayResults).toHaveLength(0)
        expect(replayExecution).toHaveLength(0)
        expect(queued).toHaveLength(0)
      }

      const dispatch = events.findLast(event => event.type === 'llm/dispatch')
      if (dispatch?.type !== 'llm/dispatch') throw new Error('the model dispatch was not recorded')
      const persistedNextSeq = Number(agent.session.seq)
      const beforeRelease = await server.requestView({
        sessionId: String(sessionId), dispatchSeq: Number(dispatch.seq),
      })
      expect(beforeRelease.messages).toEqual(requestMessages)
      const recallDecision = events.findLast(event => event.type === 'continuum/memory-recall-decision')
      if (memoryEnabled) {
        if (recallDecision?.type !== 'continuum/memory-recall-decision') {
          throw new Error('the memory recall decision was not recorded')
        }
        const recalled = requestMessages.filter(message => message.source?.kind === 'continuum-memory')
        expect(recalled).toHaveLength(1)
        const [message] = recalled
        if (message === undefined) throw new Error('the adapter did not receive the recall message')
        expect(recallDecision.data.resultMessageId).toBe(message.id)
        const committed = events.find(event => event.type === 'user/message' && event.data.id === message.id)
        if (committed === undefined) throw new Error('the recall message was not committed')
        expect(Number(committed.seq)).toBeLessThanOrEqual(Number(dispatch.data.prefixEnd))
      } else {
        expect(recallDecision).toMatchObject({ data: { outcome: 'skipped', reason: 'unavailable' } })
        expect(recallDecision?.data.resultMessageId).toBeUndefined()
        expect(beforeRelease.messages.some(message => message.source?.kind === 'continuum-memory')).toBe(false)
      }
      const released = await server.handleRequest('session/release', { sessionId: String(sessionId) })
      expect(released).toEqual({ sessionId: String(sessionId), released: true })
      expect(context.agents.get(sessionId)).toBeUndefined()

      const afterRelease = await server.requestView({
        sessionId: String(sessionId), dispatchSeq: Number(dispatch.seq),
      })
      expect(afterRelease).toEqual(beforeRelease)

      await server.prompt({
        sessionId: String(sessionId),
        contentBlocks: [{ type: 'text', text: 'How old is my brother now?' }],
      })
      const resumed = context.agents.get(sessionId)
      if (resumed === undefined) throw new Error('the persisted Agent was not resumed')
      await resumed.whenIdle()
      expect(adapter.requests).toHaveLength(2)
      expect(Number(resumed.session.seq)).toBeGreaterThan(persistedNextSeq)
      const secondMessages = adapter.requests[1]!.messages
      const resumedEvents = resumed.session.snapshotEvents()
      const secondDispatch = resumedEvents.findLast(event => event.type === 'llm/dispatch')
      if (secondDispatch?.type !== 'llm/dispatch' || secondDispatch.seq === dispatch.seq) {
        throw new Error('the resumed model dispatch was not recorded separately')
      }
      const secondView = await server.requestView({
        sessionId: String(sessionId), dispatchSeq: Number(secondDispatch.seq),
      })
      expect(secondView.messages).toEqual(secondMessages)
      expect(await server.requestView({
        sessionId: String(sessionId), dispatchSeq: Number(dispatch.seq),
      })).toEqual(beforeRelease)
      const secondRequest = JSON.stringify(secondMessages)
      expect(secondRequest).toContain('How old is my brother now?')
      if (memoryEnabled) {
        expect(secondMessages.some(message => message.source?.kind === 'continuum-memory')).toBe(true)
        expect(secondRequest).not.toContain('"text":"My brother is 28."')
      } else {
        expect(secondRequest).toContain('"text":"My brother is 28."')
      }
      expect(secondRequest).not.toContain('历史已导入 Continuum')
      expect(secondRequest).not.toContain('user: My brother is 28.')
    } finally {
      await server?.shutdown()
      await context?.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }, 20_000)

  it('replays verified file and image references and rejects an unknown digest before Agent creation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-sdk-history-attachment-'))
    let context: Context | undefined
    let server: HarnessSdkJsonRpcServer | undefined
    try {
      const configPath = join(root, 'cordis.yml')
      await writeFile(configPath, JSON.stringify([
        { id: 'projection', name: 'cordis:projection' },
        { id: 'llm', name: 'cordis:llm' },
        { id: 'sessions', name: 'cordis:sessions' },
        { id: 'persistence', name: 'cordis:persistence', config: { root: join(root, 'sessions'), compression: 'none' } },
        { id: 'prompt', name: 'cordis:prompt', config: {
          personaPrefix: '', personaSuffix: '', includeHarnessIdentity: false, includeRuntimeContext: false,
        } },
        { id: 'tools', name: 'cordis:tools' },
        { id: 'agents', name: 'cordis:agents' },
        { id: 'loop', name: 'cordis:loop', config: { agents: [] } },
        { id: 'attachments', name: 'cordis:attachments', config: { dshHome: join(root, 'home') } },
      ]))
      const mount = () => boot('sdk-history-attachment-test', configPath, [], (rootContext) => {
        Object.assign(rootContext.loader.builtins, {
          projection: SessionProjectionRegistry,
          llm: LlmRuntime,
          sessions: SessionStore,
          persistence: JsonlSessionPersistence,
          prompt: SystemPrompt,
          tools: ToolRuntime,
          agents: AgentRegistry,
          loop: AgentLoop,
          attachments: LocalAttachmentStore,
        })
        rootContext.provide('sessionQuery', {
          observeSession: async (id: SessionId) => {
            const persistence = rootContext.get('sessionPersistence')
            if (persistence === undefined) throw new Error('session persistence is unavailable')
            await using handle = await persistence.open(id, 'read')
            return { header: handle.header, [Symbol.dispose]: () => {} }
          },
        })
      })
      context = await mount()
      const adapter = new MockAdapter([textResponse('ok')])
      context.llm.registerAdapter(['recording'], adapter)
      server = new HarnessSdkJsonRpcServer(context, {
        request: async () => { throw new Error('unexpected host JSON-RPC request') },
        notify: () => {},
      }, { debugHistoryReplay: true })
      await server.initialize({ cwd: root, provider: 'recording', model: 'recording' })
      const file = await context.attachments.saveFile({ data: Uint8Array.of(0, 1, 2, 255), name: 'fact.bin' })
      const image = await context.attachments.saveImage({
        data: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNgZGIGAAAOAAeCcsnOAAAAAElFTkSuQmCC',
          'base64',
        ),
        mediaType: 'image/png',
      })
      const replayParams = {
        replayId: 'replay-file', sessionId: 'history-file',
        historyMessages: [{
          role: 'user', content: [
            { type: 'text', text: 'Attached fact: ' },
            { type: 'file', attachment: file },
          ],
        }, {
          role: 'assistant', content: [{ type: 'image', attachment: image }],
        }],
      }
      const replay = await server.handleRequest('debug/session/replay-history', replayParams)
      expect(replay).toMatchObject({
        canPrompt: true, sourcePersistence: 'durable', historyMode: 'native',
        attachments: { total: 2, missing: 0, unverified: 0 },
      })
      const agent = context.agents.get(SessionId('history-file'))
      if (agent === undefined) throw new Error('the file-history Agent is missing')
      const source = agent.session.snapshotEvents().find(event => event.type === 'user/message')
      expect(source?.type === 'user/message' ? source.data.content : undefined).toEqual([
        { type: 'text', text: 'Attached fact: ' },
        { type: 'file', attachment: file },
      ])
      const assistantSource = agent.session.snapshotEvents().find(event => event.type === 'assistant/message')
      expect(assistantSource?.type === 'assistant/message'
        ? assistantSource.data.message.content : undefined).toEqual([{ type: 'image', attachment: image }])

      await expect(server.handleRequest('debug/session/replay-history', {
        replayId: 'replay-missing-file', sessionId: 'history-missing-file',
        historyMessages: [{
          role: 'user', content: [{
            type: 'file', attachment: {
              attachmentId: AttachmentId(`sha256:${'00'.repeat(32)}`), name: 'missing.bin', bytes: 4,
            },
          }],
        }],
      })).rejects.toMatchObject({ data: { canPrompt: false, attachments: { total: 1, missing: 1, unverified: 0 } } })
      expect(context.agents.get(SessionId('history-missing-file'))).toBeUndefined()
      await expect(server.handleRequest('debug/session/replay-history', {
        replayId: 'replay-unverified-file', sessionId: 'history-unverified-file',
        historyMessages: [{ role: 'user', content: [{ type: 'file', attachment: { ...file, bytes: file.bytes + 1 } }] }],
      })).rejects.toMatchObject({ data: { canPrompt: false, attachments: { total: 1, missing: 0, unverified: 1 } } })
      expect(context.agents.get(SessionId('history-unverified-file'))).toBeUndefined()
      expect(adapter.requests).toEqual([])

      const filePath = context.attachments.fileHostPath(file)
      if (filePath === undefined) throw new Error('the fixture did not store the file on disk')
      const prompt = { sessionId: 'history-file', contentBlocks: [{ type: 'text' as const, text: query }] }
      await rm(filePath)
      await expect(server.prompt(prompt)).rejects.toThrow(/replay attachment.*not readable/)
      expect(await server.handleRequest('debug/session/replay-history', replayParams)).toEqual(replay)
      await server.shutdown()
      await context.fiber.dispose()
      context = await mount()
      context.llm.registerAdapter(['recording'], adapter)
      server = new HarnessSdkJsonRpcServer(context, {
        request: async () => { throw new Error('unexpected host JSON-RPC request') },
        notify: () => {},
      }, { debugHistoryReplay: true })
      await server.initialize({ cwd: root, provider: 'recording', model: 'recording' })
      await expect(server.prompt(prompt)).rejects.toThrow(/replay attachment.*not readable/)
      expect(adapter.requests).toEqual([])
      expect(await context.attachments.saveFile({ data: Uint8Array.of(0, 1, 2, 255), name: file.name })).toEqual(file)
      await expect(server.prompt(prompt)).resolves.toHaveProperty('messageId')
      const restored = context.agents.get(SessionId('history-file'))
      if (restored === undefined) throw new Error('the restored Agent is missing')
      await restored.whenIdle()
      expect(adapter.requests).toHaveLength(1)
    } finally {
      await server?.shutdown()
      await context?.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }, 20_000)
})
