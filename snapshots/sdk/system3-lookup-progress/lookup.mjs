/** Exercise the real history tools and supervision listener with recorded model responses. */
import assert from 'node:assert/strict'
import Jev from '@deepseek-ai/dsh-experimental-apus-dsh-jev-plugin'
import System3 from '@deepseek-ai/dsh-experimental-system3'
import Memory from '@deepseek-ai/dsh-continuum'
import * as History from '@deepseek-ai/dsh-tool-history-recall'

export const name = 'snapshot-system3-lookup-progress'
export const inject = ['llm', 'sessionProjections', 'sessionQuery', 'tools', 'systemPrompt']

/** @param {import('@deepseek-ai/cordis').Context} ctx - Services from the SDK profile. */
export async function apply(ctx) {
  await ctx.plugin(Jev, { endpoint: 'http://127.0.0.1:1', model: 'fixture' })
  await ctx.plugin(Memory, { enabled: true, mode: 'active', admission: 'explicit', scopes: ['workspace'], historyRetainTokens: 4096 })
  await ctx.plugin(History, { snippetRadius: 0, maxMatches: 1, pageChars: 1000 })
  await ctx.plugin(System3, { jevExecutionDomain: 'local', processSupervision: {
    mode: 'advise', stalledSteps: 2, repeatedError: 2, failedAttempts: 3, delegateFailures: 2,
    editTools: ['edit', 'write'], delegationTools: [], shellTools: ['bash'], progressTools: ['read'],
    verifyPattern: 'npm test', failurePattern: 'failed',
  } })
  let step = 0
  ctx.on('llm/stream', (options, next) => {
    step++
    const advice = options.messages.filter(m => m.source?.kind === 'system3-supervision')
    assert.equal(advice.length, step === 5 ? 1 : 0, `unexpected stall advice on request ${step}`)
    if (step === 5) assert.equal(advice[0].source.rule, 'no-progress')
    return next()
  })
  ctx.on('agent/turn-stopping', () => { assert.equal(step, 5) })
}
