import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '@deepseek-ai/dsh-app-boot'
import type { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import ContinuumMemory from '@deepseek-ai/dsh-continuum'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { describe, expect, it } from 'vitest'
import { HarnessSdkJsonRpcServer } from '../src/index.ts'

const history = [{ role: 'user' as const, content: 'My brother is 28.' }]
const query = 'How old is my brother?'

function textBlocks(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.flatMap(block =>
    typeof block === 'object' && block !== null && 'type' in block && block.type === 'text'
      && 'text' in block && typeof block.text === 'string'
      ? [block.text]
      : [],
  )
}

describe('two-phase history through a real Loader composition', () => {
  it.each([false, true])('uses the APUS memory configuration (%s) to select the model context', async (memoryEnabled) => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-sdk-history-continuum-'))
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
        { id: 'memory', name: 'cordis:memory', config: {
          enabled: memoryEnabled,
          mode: memoryEnabled ? 'active' : 'off',
          admission: 'explicit',
          scopes: ['workspace'],
          maxCandidates: 8,
          maxExcerptBytes: 200,
          maxTotalBytes: 2048,
        } },
      ]))
      context = await boot('sdk-history-test', configPath, [], (rootContext) => {
        Object.assign(rootContext.loader.builtins, {
          projection: SessionProjectionRegistry,
          llm: LlmRuntime,
          sessions: SessionStore,
          persistence: JsonlSessionPersistence,
          prompt: SystemPrompt,
          tools: ToolRuntime,
          agents: AgentRegistry,
          loop: AgentLoop,
          memory: ContinuumMemory,
        })
        // Continuum's feature switch requires the Reflex service to be present.
        // The history write path does not call Jev; this test keeps that boundary local.
        rootContext.provide('jev', {})
      })
      const adapter = new MockAdapter([textResponse('28')])
      context.llm.registerAdapter(['recording'], adapter)
      server = new HarnessSdkJsonRpcServer(context, {
        request: async () => { throw new Error('unexpected host JSON-RPC request') },
        notify: () => {},
      })
      await server.initialize({ cwd: root, provider: 'recording', model: 'recording' })
      await server.prompt({
        sessionId: `history-${memoryEnabled}`,
        contentBlocks: [{ type: 'text', text: query }],
        historyMessages: history,
      })

      const sessionId = SessionId(`history-${memoryEnabled}`)
      const agent = context.agents.get(sessionId)
      if (agent === undefined) throw new Error('the Loader-created SDK Agent is missing')
      await agent.whenIdle()
      const events = agent.session.snapshotEvents()
      const currentQuery = events.findLast(event => event.type === 'user/message'
        && textBlocks(event.data.content).includes(query))
      if (currentQuery === undefined) throw new Error('the current query was not logged')
      const queued = events.filter(event => event.type === 'continuum/memory-index-queued')
      const applied = events.filter(event => event.type === 'continuum/memory-index-rebuilt'
        && event.data.scope === 'bounded')
      expect(adapter.requests).toHaveLength(1)
      const request = JSON.stringify(adapter.requests[0]!.messages)
      expect(request).toContain(query)

      if (memoryEnabled) {
        expect(context.continuumMemory.state()).toMatchObject({ enabled: true, mode: 'active' })
        expect(queued).toHaveLength(1)
        expect(applied.some(event => Number(event.seq) < Number(currentQuery.seq)
          && (event.data.appliedRecords ?? []).some(record => String(record.recordId) === String(queued[0]!.data.recordId))))
          .toBe(true)
        expect(request).toContain('user: My brother is 28.')
        expect(request).not.toContain('"text":"My brother is 28."')
      } else {
        expect(queued).toHaveLength(0)
        expect(request).toContain('"text":"My brother is 28."')
      }
    } finally {
      await server?.shutdown()
      await context?.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }, 20_000)
})
