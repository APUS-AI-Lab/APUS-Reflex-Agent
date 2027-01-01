import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
import { BudgetError, createRunStore, runBatch, selectCaseAction, assertRunnerConfig, preflightCases, resumeOrCreateAgent, mergePriorEvidence, scoreCompletedCases } from '../tools/hybrid-eval-runner.mjs'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function tempRoot() {
  const root = await mkdtemp(join(tmpdir(), 'hybrid-eval-runner-'))
  roots.push(root)
  return root
}

describe('hybrid eval runner', () => {
  it('continues after a failed case and persists each terminal state', async () => {
    const root = await tempRoot()
    const store = createRunStore(join(root, 'run.sqlite'))
    const seen: string[] = []
    const outcomes = await runBatch([
      { caseId: 'a', phase: 'pending' },
      { caseId: 'b', phase: 'pending' },
      { caseId: 'c', phase: 'pending' },
    ], {
      create: async (entry) => {
        seen.push(entry.caseId)
        if (entry.caseId === 'b') throw new Error('TRANSPORT')
        return { phase: 'completed', sessionId: `lme-${entry.caseId}`, answerPath: `answers/${entry.caseId}.json` }
      },
      resume: async () => { throw new Error('unexpected resume') },
    }, store)
    expect(seen).toEqual(['a', 'b', 'c'])
    expect(outcomes.map(outcome => outcome.phase)).toEqual(['completed', 'failed', 'completed'])
    expect(store.getCase('b').error).toBe('TRANSPORT')
    expect(store.getCase('c').phase).toBe('completed')
    store.close()
  })

  it('skips completed cases and resumes unfinished existing sessions', () => {
    expect(selectCaseAction({ caseId: 'done', phase: 'scored', sessionId: 'lme-done' })).toBe('skip')
    expect(selectCaseAction({ caseId: 'judge-retry', phase: 'score-failed', sessionId: 'lme-judge-retry', answerPath: '/tmp/answer.json' })).toBe('skip')
    expect(selectCaseAction({ caseId: 'judge-budget', phase: 'budget-exceeded', sessionId: 'lme-judge-budget', answerPath: '/tmp/answer.json' })).toBe('skip')
    expect(selectCaseAction({ caseId: 'execution-budget', phase: 'budget-exceeded', sessionId: 'lme-execution-budget' })).toBe('resume')
    expect(selectCaseAction({ caseId: 'partial', phase: 'recalled', sessionId: 'lme-partial' })).toBe('resume')
    expect(selectCaseAction({ caseId: 'new', phase: 'pending' })).toBe('create')
  })

  it('persists budget counters and rejects overflow before updating them', async () => {
    const root = await tempRoot()
    const path = join(root, 'run.sqlite')
    const first = createRunStore(path)
    first.bumpCounter('jev', 2, 3)
    first.close()
    const second = createRunStore(path)
    expect(second.getCounter('jev')).toBe(2)
    expect(() => second.bumpCounter('jev', 2, 3)).toThrow(/budget/)
    expect(second.getCounter('jev')).toBe(2)
    second.close()
  })

  it('accepts manifest entries whose case identity is named id', async () => {
    const root = await tempRoot()
    const store = createRunStore(join(root, 'run.sqlite'))
    const outcomes = await runBatch([{ id: 'manifest-case', phase: 'pending' }], {
      create: async entry => ({ phase: 'completed', sessionId: `lme-${entry.caseId}` }),
    }, store)
    expect(outcomes[0]!.caseId).toBe('manifest-case')
    expect(store.getCase('manifest-case').phase).toBe('completed')
    store.close()
  })

  it('keeps an existing answer path when prior evidence omits it', async () => {
    const root = await tempRoot()
    const store = createRunStore(join(root, 'run.sqlite'))
    store.saveCase({ caseId: 'new-case', sessionId: 'lme-new-case', phase: 'completed', answerPath: `${root}/answers/new-case.json` })
    await writeFile(join(root, 'pilot10-evidence.json'), JSON.stringify({ cases: [{ caseId: 'new-case' }] }))
    mergePriorEvidence(store, root)
    expect(store.getCase('new-case').answerPath).toBe(`${root}/answers/new-case.json`)
    store.saveCase({ caseId: 'new-case', sessionId: 'lme-new-case', phase: 'completed', answerPath: null })
    mergePriorEvidence(store, root)
    expect(store.getCase('new-case').answerPath).toBe(`${root}/answers/new-case.json`)
    store.close()
  })

  it('does not downgrade durable scores when an imported score file is incomplete', async () => {
    const root = await tempRoot()
    const store = createRunStore(join(root, 'run.sqlite'))
    const scoringResult = { case_id: 'scored-case', score: 0, scoring: { judge_mode: 'non_official' } }
    store.saveCase({
      caseId: 'scored-case', sessionId: 'lme-scored-case', phase: 'scored',
      answerPath: `${root}/answers/scored-case.json`, score: 0, judgeMode: 'non_official',
      evidence: { caseId: 'scored-case', scoringResult },
    })
    await writeFile(join(root, 'pilot10-evidence.json'), JSON.stringify({ cases: [{ caseId: 'scored-case' }] }))
    await writeFile(join(root, 'pilot10-nonofficial-scores.json'), '[]')
    mergePriorEvidence(store, root)
    const record = store.getCase('scored-case')
    expect(record.phase).toBe('scored')
    expect(record.score).toBe(0)
    expect((record.evidence as { scoringResult: typeof scoringResult }).scoringResult).toEqual(scoringResult)
    store.close()
  })

  it('reserves judge budget before fetch and persists partial scores when the next case exceeds it', async () => {
    const root = await tempRoot()
    const store = createRunStore(join(root, 'run.sqlite'))
    for (const caseId of ['case-a', 'case-b']) {
      const answerPath = join(root, `${caseId}.json`)
      await writeFile(answerPath, JSON.stringify({ question_id: caseId, hypothesis: 'approved' }))
      store.saveCase({ caseId, sessionId: `lme-${caseId}`, phase: 'completed', answerPath })
    }
    const previousFetch = globalThis.fetch
    let fetches = 0
    let budget = 0
    globalThis.fetch = async () => {
      fetches += 1
      return new Response(JSON.stringify({
        case_id: fetches === 1 ? 'case-a' : 'case-b', score: 1, scoring: { judge_mode: 'non_official' },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    try {
      await expect(scoreCompletedCases(store, {
        caseDataById: new Map([
          ['case-a', { reference: { question_id: 'case-a' } }],
          ['case-b', { reference: { question_id: 'case-b' } }],
        ]),
        judgeUrl: 'http://judge.test/score', judgeToken: 'test', stateRoot: root,
        bumpJudge: () => {
          budget += 1
          if (budget > 1) throw new BudgetError('judge', 1)
        },
      })).rejects.toThrow(BudgetError)
      expect(fetches).toBe(1)
      expect(store.getCase('case-a').phase).toBe('scored')
      expect(store.getCase('case-b').phase).toBe('budget-exceeded')
      const saved = JSON.parse(await readFile(join(root, 'pilot10-nonofficial-scores.json'), 'utf8')) as { case_id: string }[]
      expect(saved.map((result: { case_id: string }) => result.case_id)).toEqual(['case-a'])
    } finally {
      globalThis.fetch = previousFetch
    }
    store.close()
  })

  it('retries scoring after a judge-only failure without replaying the case', async () => {
    const root = await tempRoot()
    const store = createRunStore(join(root, 'run.sqlite'))
    const answerPath = join(root, 'answer.json')
    await writeFile(answerPath, JSON.stringify({ question_id: 'retry-case', hypothesis: 'approved' }))
    store.saveCase({ caseId: 'retry-case', sessionId: 'lme-retry-case', phase: 'score-failed', answerPath })
    const previousFetch = globalThis.fetch
    globalThis.fetch = async () => new Response(JSON.stringify({
      case_id: 'retry-case', score: 1, scoring: { judge_mode: 'non_official' },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    try {
      const results = await scoreCompletedCases(store, {
        caseDataById: new Map([['retry-case', { reference: { question_id: 'retry-case' } }]]),
        judgeUrl: 'http://judge.test/score', judgeToken: 'test',
        stateRoot: root,
        bumpJudge: () => {},
      })
      expect(results).toHaveLength(1)
      expect(store.getCase('retry-case').phase).toBe('scored')
      expect(store.getCase('retry-case').score).toBe(1)
    } finally {
      globalThis.fetch = previousFetch
    }
    store.close()
  })

  it('normalizes the model endpoint and protocol before runtime starts', () => {
    const result = assertRunnerConfig({
      candidatePool: 'hybrid', userPartition: 'continuum-longmemeval', scopes: ['workspace'], indexPath: '/tmp/index.sqlite',
      baseURL: 'http://example.test', protocol: "'typesafe'", maxPostingRows: 2000,
    })
    expect(result).toEqual({ baseURL: 'http://example.test/v1', protocol: 'typesafe' })
    expect(() => assertRunnerConfig({ candidatePool: 'lexical' })).toThrow(/hybrid/)
  })

  it('rejects missing or changed input before any runtime call', async () => {
    const root = await tempRoot()
    expect(() => { preflightCases([{ id: 'missing', path: 'cases/missing.json', sha256: 'x', historyMessages: 1 }], root) })
      .toThrow(/missing.json/)
    await writeFile(join(root, 'case.json'), JSON.stringify({ case_id: 'wrong', messages: [], current_user_query: '' }))
    expect(() => { preflightCases([{ id: 'wrong', path: 'case.json', sha256: 'x', historyMessages: 0 }], root) })
      .toThrow(/content changed|invalid case/)
  })

  it('resumes persisted sessions and creates only when persistence is absent', async () => {
    const calls: [string, string][] = []
    const ctx = {
      agents: {
        resume: async ({ resumeSessionId }: { resumeSessionId: unknown }) => {
          calls.push(['resume', String(resumeSessionId)])
          return { agent: { id: 'resumed' } }
        },
        create: async ({ sessionId }: { sessionId: unknown }) => {
          calls.push(['create', String(sessionId)])
          return { agent: { id: 'created' } }
        },
      },
      sessionPersistence: {
        open: async (sessionId: string) => {
          const id = sessionId
          calls.push(['open', id])
          if (id === 'lme-new') throw new SessionPersistenceNotFoundError(SessionId(id))
          return { close: async () => { calls.push(['close', id]) } }
        },
      },
    }
    expect((await resumeOrCreateAgent(ctx, { caseId: 'partial', sessionId: 'lme-partial' }, {}) as { id: string }).id)
      .toBe('resumed')
    expect((await resumeOrCreateAgent(ctx, { caseId: 'persisted' }, {}) as { id: string }).id).toBe('resumed')
    expect((await resumeOrCreateAgent(ctx, { caseId: 'new', seed: [] }, {}) as { id: string }).id).toBe('created')
    expect(calls).toEqual([
      ['resume', 'lme-partial'],
      ['open', 'lme-persisted'], ['close', 'lme-persisted'], ['resume', 'lme-persisted'],
      ['open', 'lme-new'], ['create', 'lme-new'],
    ])
  })
})
