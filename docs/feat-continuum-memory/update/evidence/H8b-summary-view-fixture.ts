import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { boot } from '@deepseek-ai/dsh-app-boot'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import Monitor from '@deepseek-ai/dsh-session-telemetry-autoeval'
import Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { MockAdapter, textResponse } from '../../../packages/core/agent-loop/tests/mock-adapter.ts'
import { HarnessSdkJsonRpcServer } from '../../../packages/sdk/server/src/index.ts'

class ReplayAdapter extends MockAdapter {
  override async resolveModel(provider: string, model: string) {
    return { ...await super.resolveModel(provider, model), context: { contextWindow: 1400 } }
  }
}

const root = await mkdtemp(join(tmpdir(), 'dsh-h10-native-'))
const storage = new JsonStorageBackend(join(root, 'outbox'))
try {
  const config = join(root, 'cordis.yml')
  const builtins = {
    projection: SessionProjectionRegistry, llm: LlmRuntime, sessions: SessionStore, persistence: Jsonl,
    prompt: SystemPrompt, tools: ToolRuntime, meter: TokenMeter, agents: AgentRegistry,
    loop: AgentLoop, compaction: BasicCompactionEngine,
  }
  const configs: Record<string, object> = {
    persistence: { root: join(root, 'sessions'), compression: 'none' },
    prompt: { personaPrefix: '', personaSuffix: '', includeHarnessIdentity: false, includeRuntimeContext: false },
    loop: { agents: [] },
    compaction: { auto: false, thresholdRatio: 0.5, headroomTokens: 64, retainTokens: 100, maxTokens: 32 },
  }
  await writeFile(config, JSON.stringify(Object.keys(builtins).map(id => ({ id, name: `cordis:${id}`, config: configs[id] }))))
  const ctx = await boot('h10-native-fixture', config, [], child => { Object.assign(child.loader.builtins, builtins) })
  const sdk = new HarnessSdkJsonRpcServer(ctx, {
    request: async () => { throw new Error('unexpected SDK host request') }, notify: () => {},
  }, { debugHistoryReplay: true, recordLlmDispatch: true })
  try {
    const mode = process.argv[2] ?? 'on'
    assert(['on', 'off', 'budget', 'redacted'].includes(mode))
    if (mode === 'redacted') ctx.on('session-telemetry/record', (_record, next) => {
      const record = next()
      return record.attributes['monitor.evidence_kind'] === 'compaction-request'
        ? { ...record, body: { withheld: true } } : record
    })
    const reports: (Record<string, unknown> & { final: boolean; delivery_seq: number })[] = []
    await ctx.plugin(Monitor, {
      kv: storage.kv, limits: { maxBytes: 8_388_608, maxItems: 4096, batchItems: 32 }, pendingHandoffs: 1024, ...(mode === 'off' ? {} : { summaryRequestBytes: mode === 'budget' ? 1 : 32768 }),
      send: async (batch) => { reports.push(...batch); return { status: 'accepted', durable: true, count: batch.length } },
    })
    const native = ctx.get('sessionNativeMonitor')
    assert(native instanceof Monitor)
    const adapter = new ReplayAdapter(Array.from({ length: 70 }, () => textResponse('A short answer.')))
    ctx.llm.registerAdapter(['recording'], adapter)
    await sdk.initialize({ cwd: root, provider: 'recording', model: 'recording' })
    const session = 'h10-native-session'
    const runId = 'h10-native-run'
    const monitorContext = {
      version: 1, runId, rootSessionId: session, triggerKind: 'evaluation', traceUserId: 'h10-fixture-user',
      runUser: 'h10-fixture-user', requestId: 'h10-fixture-request', evaluationId: 'h10-fixture-evaluation',
      caseId: 'h10-fixture-case', benchmark: 'terminalbench', harness: 'APUS', datasetVersion: 'fixture',
      datasetSha256: 'd'.repeat(64),
    }
    const historyMessages = Array.from({ length: 36 }, (_, index) => [
      { role: 'user' as const, content: `Historical user ${index}: ${'past conversation '.repeat(90)}` },
      { role: 'assistant' as const, content: `Historical answer ${index}: ${'original reply '.repeat(90)}` },
    ]).flat()
    const memBefore = process.memoryUsage()
    const receipt = await sdk.handleRequest('debug/session/replay-history', {
      sessionId: session, replayId: 'h10-native-replay', historyMessages, monitorContext,
    })
    assert(receipt && typeof receipt === 'object' && 'canPrompt' in receipt && receipt.canPrompt)
    const afterReplay = process.memoryUsage()
    assert(adapter.requests.length >= 2)
    const queueAfterReplay = native.status(runId)
    await sdk.handleRequest('session/prompt', {
      sessionId: session, monitorContext, contentBlocks: [{ type: 'text', text: 'CURRENT-FIXTURE-QUERY' }],
    })
    await ctx.agents.get(SessionId(session))?.whenIdle()
    const signal = AbortSignal.timeout(15_000)
    while (!reports.some(row => row.final)) {
      signal.throwIfAborted()
      if (!await native.deliverNext(runId, signal)) await delay(5, undefined, { signal })
    }
    await using log = await ctx.sessionPersistence.open(SessionId(session), 'read')
    const { events } = await log.read()
    const starts = events.filter(event => event.type === 'compaction/start')
    const summaries = events.filter(event => event.type === 'compaction/summary')
    const userQuestions = adapter.requests.filter(request => JSON.stringify(request.messages).includes('CURRENT-FIXTURE-QUERY'))
    assert.equal(userQuestions.length, 1)
    assert.equal(events.filter(event => event.type === 'assistant/message').length, 37)
    assert.equal(starts.length, summaries.length)
    const summaryReports = reports.filter(row => (row.event as { type?: string }).type === 'compaction/summary')
    const actualAuxiliaryCalls = adapter.requests.filter(request => request.purpose === 'compaction')
    assert.equal(summaryReports.length, actualAuxiliaryCalls.length)
    for (const [index, row] of summaryReports.entries()) {
      if (mode !== 'on') { assert.equal(row.summary_request_view, undefined); continue }
      const event = row.event as { seq: number; data: { compactionId: string } }
      const expected = actualAuxiliaryCalls[index]!
      assert.deepEqual(row.summary_request_view, {
        version: 1, sessionId: session, compactionId: event.data.compactionId, settlementSeq: event.seq,
        provider: expected.provider, model: expected.model, messages: expected.messages,
        ...(expected.tools === undefined ? {} : { tools: expected.tools }),
        ...(expected.system === undefined ? {} : { system: expected.system }),
        ...(expected.maxTokens === undefined ? {} : { maxTokens: expected.maxTokens }),
      })
    }
    assert.equal(events.filter(event => event.type === 'compaction/summary' && 'summary_request_view' in event.data).length, 0)
    assert.equal(reports.filter(row => 'summary_request_view' in row).length, mode === 'on' ? summaries.length : 0)

    assert(starts.length >= 2)
    assert.equal(reports.filter(row => row.final).length, 1)
    assert(reports.every((row, index) => row.delivery_seq === index + 1))
    const afterSend = process.memoryUsage()
    process.stdout.write(JSON.stringify({ reports, metrics: {
      historicalTurns: 36, compactions: summaries.length, currentQueryCalls: userQuestions.length,
      nodeHeapDelta: afterReplay.heapUsed - memBefore.heapUsed, nodeRssDelta: afterReplay.rss - memBefore.rss,
      nodeRssDeltaAfterSend: afterSend.rss - memBefore.rss, queueAfterReplay,
    } }) + '\n')
  } finally {
    await sdk.shutdown()
    await ctx.fiber.dispose()
  }
} finally {
  await storage.close()
  await rm(root, { recursive: true, force: true })
}
