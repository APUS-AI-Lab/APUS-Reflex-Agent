import { describe, expect, it } from 'vitest'
import { JevProviderError, SystemOneProvider } from '../src/client.ts'
import type { JevRequest } from '../src/types.ts'

const request: JevRequest = {
  state: { scene: 'provider-test' },
  questions: { decision: { type: 'choice', criteria: { keep: 'Keep local', escalate: 'Escalate' } } },
}

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

describe('System One provider', () => {
  it('sends the typed request to /v1/systemone and validates the answer', async () => {
    let captured: { url: string; init: RequestInit | undefined } | undefined
    const provider = new SystemOneProvider({
      id: 'test', endpoint: 'http://127.0.0.1:30135', model: 'jev-test', effort: 'low', timeoutMs: 1000,
      resolveApiKey: async () => 'test-key',
      fetcher: async (input, init) => {
        captured = { url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, init }
        return response({ model: 'jev-test', answers: { decision: { type: 'choice', choice: 'keep', probabilities: { keep: 0.8, escalate: 0.2 }, confidence: 0.9 } } })
      },
    })
    const result = await provider.decide(request)
    expect(result.answers.decision).toMatchObject({ type: 'choice', choice: 'keep' })
    expect(captured?.url).toBe('http://127.0.0.1:30135/v1/systemone')
    expect(new Headers(captured?.init?.headers).get('authorization')).toBe('Bearer test-key')
    expect(new Headers(captured?.init?.headers).get('content-type')).toBe('application/json')
    expect(JSON.parse(typeof captured?.init?.body === 'string' ? captured.init.body : '{}')).toMatchObject({ model: 'jev-test', effort: 'low' })
  })

  it('classifies HTTP and timeout failures without exposing response text', async () => {
    const limited = new SystemOneProvider({
      id: 'test', endpoint: 'https://gateway.example/v1', model: 'jev-test', effort: 'low', timeoutMs: 1000,
      fetcher: async () => response({ error: 'private upstream detail' }, 429),
    })
    await expect(limited.decide(request)).rejects.toMatchObject({ failure: { code: 'rate-limited', status: 429 } })

    const timed = new SystemOneProvider({
      id: 'test', endpoint: 'https://gateway.example', model: 'jev-test', effort: 'low', timeoutMs: 5,
      fetcher: async (_input, init) => await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => { reject(new DOMException('aborted', 'AbortError')) }, { once: true })
      }),
    })
    await expect(timed.decide(request)).rejects.toSatisfy((error: unknown) => error instanceof JevProviderError && error.failure.code === 'timeout')
  })

  it('classifies non-JSON throttling and body timeouts before response parsing errors', async () => {
    const throttled = new SystemOneProvider({
      id: 'test', endpoint: 'http://localhost/v1', model: 'jev-test', effort: 'low', timeoutMs: 10,
      fetcher: async () => new Response('upstream sensitive HTML', { status: 429 }),
    })
    await expect(throttled.decide(request)).rejects.toMatchObject({ failure: { code: 'rate-limited', status: 429 } })
    const stalledBody = new SystemOneProvider({
      id: 'test', endpoint: 'http://localhost', model: 'jev-test', effort: 'low', timeoutMs: 5,
      fetcher: async (_input, init) => new Response(new ReadableStream({
        start(controller) { init?.signal?.addEventListener('abort', () => { controller.error(new Error('aborted')) }, { once: true }) },
      })),
    })
    await expect(stalledBody.decide(request)).rejects.toMatchObject({ failure: { code: 'timeout' } })
  })

  it('does no credential or network work for an already cancelled caller', async () => {
    let calls = 0
    const provider = new SystemOneProvider({
      id: 'test', endpoint: 'http://localhost', model: 'jev-test', effort: 'low', timeoutMs: 1000,
      resolveApiKey: async () => { calls += 1; return 'test' },
      fetcher: async () => { calls += 1; return response({}) },
    })
    const abort = new AbortController()
    abort.abort(new Error('cancelled'))
    await expect(provider.decide(request, abort.signal)).rejects.toThrow('cancelled')
    expect(calls).toBe(0)
  })

  it('uses the official SDK without OpenJev effort or automatic retries', async () => {
    let calls = 0
    const provider = new SystemOneProvider({
      id: 'official', endpoint: 'https://api.typesafe.ai/v1', protocol: 'typesafe',
      model: 'jev-latest', effort: 'high', timeoutMs: 1000,
      resolveApiKey: async () => 'fixture-key',
      fetcher: async (input, init) => {
        calls += 1
        expect(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).toBe('https://api.typesafe.ai/v1/systemone')
        expect(JSON.parse(typeof init?.body === 'string' ? init.body : '{}')).not.toHaveProperty('effort')
        expect(new Headers(init?.headers).get('x-typesafe-sdk')).toBe('typesafe-sdk/0.6.0')
        return response({ error: 'private detail' }, 503)
      },
    })
    await expect(provider.decide(request)).rejects.toMatchObject({ failure: { code: 'http', status: 503 } })
    expect(calls).toBe(1)
  })

  it('includes credential resolution in the timeout and prevents late network dispatch', async () => {
    let resolveKey: ((key: string) => void) | undefined
    let calls = 0
    const provider = new SystemOneProvider({
      id: 'test', endpoint: 'http://localhost', model: 'jev-test', effort: 'high', timeoutMs: 5,
      resolveApiKey: () => new Promise((resolve) => { resolveKey = resolve }),
      fetcher: async () => { calls += 1; return response({}) },
    })
    await expect(provider.decide(request)).rejects.toMatchObject({ failure: { code: 'timeout' } })
    resolveKey?.('late-key')
    await Promise.resolve()
    expect(calls).toBe(0)
  })

  it('never sends a placeholder credential and validates malformed SDK responses', async () => {
    const provider = new SystemOneProvider({
      id: 'test', endpoint: 'http://localhost', model: 'jev-test', effort: 'high', timeoutMs: 1000,
      fetcher: async (_input, init) => {
        expect(new Headers(init?.headers).has('authorization')).toBe(false)
        return new Response('private upstream HTML', { status: 200 })
      },
    })
    await expect(provider.decide(request)).rejects.toMatchObject({ failure: { code: 'invalid-response' } })
  })

  it('preserves caller cancellation while a credential lookup is still pending', async () => {
    const credential = Promise.withResolvers<string>()
    let calls = 0
    const provider = new SystemOneProvider({
      id: 'test', endpoint: 'http://localhost', model: 'jev-test', effort: 'high', timeoutMs: 1000,
      resolveApiKey: () => credential.promise,
      fetcher: async () => { calls += 1; return response({}) },
    })
    const abort = new AbortController()
    const reason = new Error('user stopped before credential resolution')
    const pending = provider.decide(request, abort.signal)
    abort.abort(reason)
    await expect(pending).rejects.toBe(reason)
    credential.resolve('late-key')
    await Promise.resolve()
    expect(calls).toBe(0)
  })

})

describe('System One provider warm-up', () => {
  it('requests the authenticated model list and drains it', async () => {
    const calls: { url: string; auth: string | null }[] = []
    const provider = new SystemOneProvider({
      id: 'test', endpoint: 'https://gateway.example/v1', model: 'jev-test', effort: 'low', timeoutMs: 1000,
      resolveApiKey: async () => 'test-key',
      fetcher: async (input, init) => {
        calls.push({ url: input instanceof Request ? input.url : input instanceof URL ? input.href : input, auth: new Headers(init?.headers).get('authorization') })
        return response({ data: [] })
      },
    })
    await provider.warm()
    await provider.warm(new AbortController().signal)
    expect(calls).toEqual(Array(2).fill({ url: 'https://gateway.example/v1/models', auth: 'Bearer test-key' }))
  })

  it('sends no credential to an unauthenticated gateway and reports HTTP failures', async () => {
    let auth: string | null = 'unset'
    const provider = new SystemOneProvider({
      id: 'test', endpoint: 'http://127.0.0.1:30135', model: 'jev-test', effort: 'low', timeoutMs: 1000,
      fetcher: async (_input, init) => { auth = new Headers(init?.headers).get('authorization'); return response({}, 503) },
    })
    await expect(provider.warm()).rejects.toMatchObject({ failure: { code: 'http', status: 503 } })
    expect(auth).toBeNull()
    const aborted = new AbortController()
    aborted.abort(new Error('stop'))
    await expect(provider.warm(aborted.signal)).rejects.toThrow('stop')
  })
})

it.each([0, Infinity, 2147483648])('rejects invalid request timeout %s before transport setup', (timeoutMs) => {
  expect(() => new SystemOneProvider({ id: 'test', endpoint: 'http://localhost', model: 'fixture', effort: 'low', timeoutMs })).toThrow('timeoutMs')
})

it.each([true, 1])('rejects SDK-incompatible primitive state %s without a network request', async (state) => {
  const provider = new SystemOneProvider({ id: 'test', endpoint: 'http://localhost', model: 'fixture', effort: 'low', timeoutMs: 1000,
    fetcher: async () => { throw new Error('transport must not be reached') } })
  await expect(provider.decide({ ...request, state })).rejects.toThrow('SDK state')
})

it('sends an authenticated score request and preserves an explicit per-request model', async () => {
  let body: string | undefined
  let authorization: string | null = null
  const provider = new SystemOneProvider({ id: 'test', endpoint: 'http://localhost', model: 'fixture', effort: 'low', timeoutMs: 1000,
    resolveApiKey: async () => 'score-key', fetcher: async (_url, init) => {
      if (typeof init?.body !== 'string') throw new Error('Expected a serialized JSON request body')
      body = init.body
      authorization = new Headers(init?.headers).get('authorization')
      return response({ model: 'override', answers: { impact: { type: 'score', score: 0,
        legend: { '0': 'low', '1': 'high' }, probabilities: { '0': 1, '1': 0 }, confidence: 1 } } })
    } })
  expect((await provider.decide({ state: null, model: 'override', questions: { impact: { type: 'score', criteria: ['low', 'high'] } } })).model).toBe('override')
  expect(body).toContain('"model":"override"')
  expect(authorization).toBe('Bearer score-key')
})

it('classifies a failed credential resolver as transport failure without exposing its error', async () => {
  const provider = new SystemOneProvider({ id: 'test', endpoint: 'http://localhost', model: 'fixture', effort: 'low', timeoutMs: 1000,
    resolveApiKey: async () => { throw new Error('private store failure') } })
  await expect(provider.decide(request)).rejects.toMatchObject({ failure: { code: 'transport', message: 'jev provider request failed' } })
})

it('preserves a non-Error caller abort reason while cancelling pending credential lookup', async () => {
  const credential = Promise.withResolvers<string>()
  const provider = new SystemOneProvider({ id: 'test', endpoint: 'http://localhost', model: 'fixture', effort: 'low', timeoutMs: 1000,
    resolveApiKey: () => credential.promise })
  const abort = new AbortController()
  const result = provider.decide(request, abort.signal)
  abort.abort('caller-stopped')
  await expect(result).rejects.toBe('caller-stopped')
  credential.resolve('late-key')
})

describe('chat-completions dialect', () => {
  const chatProvider = (reply: (body: Record<string, unknown>) => Response) => new SystemOneProvider({
    id: 'test', endpoint: 'http://127.0.0.1:30135/v1', model: 'reflex-test', effort: 'high', protocol: 'chat-completions',
    timeoutMs: 1000, resolveApiKey: async () => 'chat-key',
    fetcher: async (_url, init) => {
      if (typeof init?.body !== 'string') throw new TypeError('Expected a JSON chat request')
      const parsed: unknown = JSON.parse(init.body)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new TypeError('Expected a chat request object')
      return reply(Object.fromEntries(Object.entries(parsed)))
    },
  })

  type ReplyToken = {
    readonly token: string
    readonly logprob: number
    readonly alternatives?: readonly { token: string; logprob: number }[]
  }
  const completion = (tokens: readonly ReplyToken[], usage = { prompt_tokens: 10, completion_tokens: 1 }) => response({
    choices: [{ index: 0, message: { role: 'assistant', content: tokens.map(t => t.token).join('') },
      logprobs: { content: tokens.map(({ token, logprob, alternatives }) =>
        ({ token, logprob, ...alternatives === undefined ? {} : { top_logprobs: alternatives } })) } }],
    usage,
  })

  it('answers a choice question from its option letters', async () => {
    // The gateway answers with one letter; its probability scales every option,
    // so the distribution must cover the whole candidate set and sum to one.
    let sent: string | undefined
    const provider = chatProvider((body) => {
      sent = JSON.stringify(body)
      return completion([{ token: 'B', logprob: Math.log(0.8), alternatives: [
        { token: 'B', logprob: Math.log(0.8) }, { token: 'A', logprob: Math.log(0.2) },
      ] }, { token: '<|im_end|>', logprob: Math.log(0.9) }])
    })
    const result = await provider.decide({ state: { input: 'where did I move?' }, questions: {
      intent: { type: 'choice', instructions: 'Classify.', criteria: { conversation: 'small talk', retrieval: 'recall facts' } },
    } })
    expect(result.model).toBe('reflex-test')
    expect(result.answers.intent).toEqual({ type: 'choice', choice: 'retrieval',
      probabilities: { conversation: 0.2, retrieval: 0.8 }, confidence: 0.8 })
    expect(sent).toContain('retrieval')
  })

  it('refuses a letter no option offers instead of guessing', async () => {
    const provider = chatProvider(() => completion([{ token: 'Z', logprob: Math.log(0.9) }]))
    await expect(provider.decide({ state: 'x', questions: {
      intent: { type: 'choice', criteria: { conversation: 'small talk', retrieval: 'recall facts' } },
    } })).rejects.toMatchObject({ failure: { code: 'invalid-response' } })
  })

  it('sends the deployment chat-template switches with every question', async () => {
    // A reasoning model asked for one word spends its budget thinking first.
    // The deployment decides whether that reasoning is on; the provider only
    // forwards the switches it was configured with.
    const bodies: string[] = []
    const provider = new SystemOneProvider({
      id: 'test', endpoint: 'http://127.0.0.1:30135/v1', model: 'reflex-test', effort: 'high', protocol: 'chat-completions',
      timeoutMs: 1000, chatTemplateKwargs: { enable_thinking: false }, fetcher: async (_url, init) => {
        bodies.push(typeof init?.body === 'string' ? init.body : '{}')
        return completion([{ token: 'YES', logprob: Math.log(0.9) }])
      },
    })
    await provider.decide({ state: 'x', questions: { relevant: { type: 'noul' } } })
    expect(JSON.parse(bodies[0] ?? '{}')).toMatchObject({ chat_template_kwargs: { enable_thinking: false } })
  })

  it('answers noul and choice questions in one decision', async () => {
    const provider = chatProvider((body) => {
      const prompt = String((body.messages as { content: string }[])[0]?.content)
      return prompt.includes('Question relevant')
        ? completion([{ token: 'YES', logprob: Math.log(0.9) }])
        : completion([{ token: 'A', logprob: Math.log(0.7) }])
    })
    const result = await provider.decide({ state: 'x', questions: {
      relevant: { type: 'noul', instructions: 'Is it relevant?' },
      intent: { type: 'choice', criteria: { keep: 'Keep', escalate: 'Escalate' } },
    } })
    expect(result.answers.relevant).toMatchObject({ type: 'noul', noul: 0.9 })
    expect(result.answers.intent).toMatchObject({ type: 'choice', choice: 'keep' })
  })
})
