/** Check that a successful shell observation does not certify a behavior change. */
import assert from 'node:assert/strict'
import System3 from '@deepseek-ai/dsh-experimental-system3'

export const name = 'snapshot-system3-check-progress'
export const inject = ['llm', 'sessionProjections', 'tools']

/** @param {import('@deepseek-ai/cordis').Context} ctx - Services from the SDK profile. */
export async function apply(ctx) {
  await ctx.plugin(System3, { jevExecutionDomain: 'local', processSupervision: {
    mode: 'advise', stalledSteps: 1, repeatedError: 2, failedAttempts: 3, delegateFailures: 2,
    editTools: ['write', 'edit'], delegationTools: [], shellTools: ['bash'], progressTools: ['read'],
    verifyPattern: 'test\\s', failurePattern: 'failed',
  } })
  let step = 0
  ctx.on('llm/stream', (options, next) => {
    step++
    const notices = options.messages.filter(m => m.source?.kind === 'system3-supervision')
    assert.deepEqual(notices.map(m => m.source.rule), step === 4 ? ['missing-evidence'] : [], `advice on request ${step}`)
    if (step === 3) {
      const result = options.messages.find(m => m.role === 'tool' && m.toolCallId === 'inspect-size')
      assert.ok(result && !result.isError)
      assert.equal(result.content[0].text.trim(), '(no output)')
    }
    return next()
  })
}
