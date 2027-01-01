/** Verify the actual provider input before delegating to recorded model responses. */
import assert from 'node:assert/strict'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

export const name = 'snapshot-continuum-tail-request-check'
export const inject = ['llm', 'agents']

/** @param {import('@deepseek-ai/cordis').Context} ctx - Shipped SDK services. */
export function apply(ctx) {
  let originalId
  ctx.on('session/event', (_session, event) => {
    if (event.type === 'continuum/memory-record' && event.data.record.content.endsWith('Quartzlaunch release code MERIDIAN-731.')) {
      originalId = event.data.record.id
    }
  })
  // The original remains in the journal and in memory, but a later surface revision no longer quotes it.
  let replaced = false
  ctx.on('agent/turn-stopping', ({ agent }) => {
    if (replaced) return
    const source = agent.session.snapshotEvents().find(e => e.type === 'user/message' && e.data.source.kind === 'user')
    assert.ok(source)
    replaced = true
    agent.session.append('user/message', createUserMessage({ source: { kind: 'runtime-context', form: 'snapshot', sections: [] },
      content: [{ type: 'text', text: 'Earlier project discussion.' }] }), {
      surfaceOp: { op: 'replace', startSeq: source.seq, endSeq: source.seq }, sourceEventSeqs: [source.seq],
    })
  })
  ctx.on('llm/stream', (options, next) => {
    assert.ok(!options.messages.some(message => message.source?.summary === 'Work update'))
    const latest = options.messages.findLast(message => message.source?.kind === 'user')
    if (latest?.content.some(block => block.type === 'text' && block.text === 'Quartzlaunch')) {
      assert.equal(typeof originalId, 'string')
      const memory = options.messages.findLast(message => message.source?.kind === 'continuum-memory')
      assert.ok(memory)
      assert.ok(memory.source.recordIds.includes(originalId))
      const ids = options.messages.map(message => message.id)
      assert.equal(new Set(ids).size, ids.length)
      const excerpts = options.messages.flatMap(message => message.content.flatMap(block => block.type === 'text'
        ? block.text.match(/Quartzlaunch release code MERIDIAN-731\./gu) ?? [] : []))
      assert.equal(excerpts.length, 1)
      assert.ok(!options.messages.some(message => message.source?.summary === 'Turn work'))
      assert.ok(memory.content.some(block => block.type === 'text'
        && block.text.includes(`[memory:${JSON.stringify(originalId)} revision:1`)
        && block.text.includes('Quartzlaunch release code MERIDIAN-731.')
        && block.text.includes('omitted:before')
        && !block.text.includes('背景资料。🌿')
        && !block.text.includes('\uFFFD')
        && Buffer.byteLength(block.text, 'utf8') <= 8192))
    }
    return next()
  })
}
