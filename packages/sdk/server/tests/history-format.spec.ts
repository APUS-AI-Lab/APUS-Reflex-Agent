import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '@deepseek-ai/dsh-app-boot'
import type { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'
import { createSystemMessage } from '@deepseek-ai/dsh-llm'
import { buildHistorySeed, type StandardHistoryMessage } from '../src/history.ts'

const history: StandardHistoryMessage[] = [
  { role: 'user', content: 'My brother is 28.' },
  { role: 'assistant', content: 'I will remember that.' },
]

describe('history replay format compatibility', () => {
  it('reads the imported session back through the durable format validator', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-history-format-'))
    let context: Context | undefined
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
      ]))
      context = await boot('history-format-test', configPath, [], (rootContext) => {
        Object.assign(rootContext.loader.builtins, {
          projection: SessionProjectionRegistry,
          llm: LlmRuntime,
          sessions: SessionStore,
          persistence: JsonlSessionPersistence,
          prompt: SystemPrompt,
          tools: ToolRuntime,
          agents: AgentRegistry,
          loop: AgentLoop,
        })
      })
      const sessionId = SessionId('history-format')
      const handle = await context.agents.create({ sessionId, seed: buildHistorySeed(history) })
      // The production turn opens before it appends its real system prompt.
      handle.agent.session.append('turn/start', { turn: 2 })
      handle.agent.session.append('step/start', { turn: 2, step: 1 })
      handle.agent.session.append('system/message', {
        turn: 2, step: 1, message: createSystemMessage('real system prompt'),
      }, { surfaceOp: 'append' })
      await context.sessions.flush(handle.agent.session)

      const readHandle = await context.sessionPersistence.open(sessionId, 'read')
      const stored = await readHandle.read(0)
      await readHandle.close()
      expect(stored.events.length).toBeGreaterThan(0)
      await handle.dispose()
    } finally {
      await context?.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }, 20_000)
})
