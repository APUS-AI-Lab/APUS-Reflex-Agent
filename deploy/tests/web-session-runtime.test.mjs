import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'


const request = input => ({ args: { request: input } })

test('the browser and the SDK child use one root, never a browser-selected process', async () => {
  const { sessionTarget, workerDispatch } = await import('../web-session-runtime.mjs')
  const created = sessionTarget('session/create', request({ cwd: '/work' }))
  assert.match(created.sessionId, /^session-/)
  assert.equal(created.payload.args.request.sessionId, created.sessionId)
  for (const endpoint of ['session/prompt', 'session/cancel', 'session/selectModel', 'session/updateQueue']) {
    assert.equal(sessionTarget(endpoint, request({ sessionId: 'A' })).sessionId, 'A')
  }
  assert.equal(sessionTarget('session/follow', request({ address: { kind: 'subagent', parentSessionId: 'A', childSessionId: 'child' } })).sessionId, 'A')
  for (const endpoint of ['commands/execute', 'fileUploads/upload', 'fileReferences/list', 'goals/get', 'agentPresets/select',
    'sessionReferenceResolver/candidates', 'dynamicCordisRunner/runHostHalf', 'terminal/follow', 'terminal/write']) {
    assert.equal(sessionTarget(endpoint, { args: { agentId: 'A' } }).sessionId, 'A')
  }
  assert.equal(sessionTarget('subagents/prompt', request({ parentSessionId: 'A', childSessionId: 'child' })).sessionId, 'A')
  assert.equal(sessionTarget('job/list', request({ sessionId: 'A' })).sessionId, 'A')
  for (const endpoint of ['terminal/list', 'terminal/retain']) {
    assert.equal(sessionTarget(endpoint, { args: { sessionId: 'A' } }).sessionId, 'A')
  }
  assert.equal(sessionTarget('skills/list', request({ sessionId: 'A' })).sessionId, 'A')
  for (const endpoint of ['workspace/archiveSession', 'workspace/unarchiveSession']) {
    assert.equal(sessionTarget(endpoint, request({ sessionId: 'A' })), undefined)
  }
  assert.equal(sessionTarget('session/list', request({})), undefined)
  assert.equal(sessionTarget('workspace/create', request({ sessionId: 'A' })), undefined)
  const calls = []
  const dispatch = workerDispatch('A', async (...args) => { calls.push(args); return { accepted: true } })
  const payload = request({ sessionId: 'A', requestId: '1', mode: 'steer', content: [{ type: 'text', text: 'hello' }] })
  assert.deepEqual(await dispatch({ sessionId: 'A', endpoint: 'session/prompt', payload }), { accepted: true })
  assert.deepEqual(calls[0], ['session/prompt', payload])
  await assert.rejects(dispatch({ sessionId: 'B', endpoint: 'session/prompt', payload }))
  await assert.rejects(dispatch({ sessionId: 'A', endpoint: 'session/cancel', payload: request({ sessionId: 'B' }) }))
  await assert.rejects(dispatch({ sessionId: 'A', endpoint: 'settings/write', payload }))
  assert.equal(calls.length, 1)
})

test('the deployment uses the main SDK process owner instead of a second socket runtime', async () => {
  const text = await readFile(new URL('../web-sdk-bridge.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(text, /DSH_RUNTIME_SOCKET:|listenEmbeddedSdk\(/)
  assert.match(text, /DSH_WEB_WORKER: '1'/)
  assert.match(text, /DSH_RUNTIME_SCOPE: 'session'/)
})
