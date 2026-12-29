import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'

const [directory, batchText, capText, deadlineText, mode] = process.argv.slice(2)
if (!directory || !['live', 'mock'].includes(mode)) throw new Error('Expected output directory, case limit, request limit, deadline and live/mock mode')
const local = realpathSync(directory)
const batchLimit = Number(batchText)
const requestLimit = Number(capText)
if (!Number.isSafeInteger(batchLimit) || batchLimit < 1 || !Number.isSafeInteger(requestLimit) || requestLimit < 1) throw new Error('Invalid run budget')
const root = process.cwd()
const source = path => import(pathToFileURL(join(root, path)))
const { SystemOneProvider, JevProviderError } = await source('packages/experimental/apus-dsh-jev-plugin/src/client.ts')
const { admitContinuumMemory, admissionBatchSize, selectContinuumMemory } = await source('packages/experimental/continuum-jev/src/index.ts')
const { loadTaxonomy } = await source('packages/experimental/continuum-jev/src/taxonomy.ts')
const { MemoryId, MemoryRecordStore, retrieveMemoryWorkingSet, rankedMemoryCandidate } = await source('packages/context/continuum/src/index.ts')
const { SessionId, SessionSeq } = await source('packages/core/session/src/index.ts')
const manifestBytes = readFileSync(join(local, 'manifest.json'))
const plan = JSON.parse(manifestBytes)
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
if (plan.cases.length !== 500 || new Set(plan.cases.map(c => c.id)).size !== 500) throw new Error('Expected 500 unique cases')
const dataset = realpathSync(plan.dataset)
if (sha(readFileSync(join(dataset, 'index.jsonl'))) !== plan.indexSha256) throw new Error('Dataset index changed')
const python = realpathSync(process.env.EVAL_RANKING_PYTHON)
const mock = mode === 'mock'
const model = mock ? 'diagnostic-mock' : process.env.JEV_MODEL
const protocol = mock ? 'mock' : process.env.JEV_PROTOCOL
const endpoint = mock ? 'https://invalid.example/' : process.env.JEV_ENDPOINT
const key = mock ? undefined : process.env.JEV_API_KEY
if (!endpoint || !model || !mock && (!key || protocol !== 'typesafe') || new URL(endpoint).protocol !== 'https:') throw new Error('Invalid Jev configuration')
const origin = new URL(endpoint).origin
const deadline = Date.parse(deadlineText)
if (!Number.isFinite(deadline) || deadline - Date.now() < 30_000 || deadline - Date.now() > 25 * 60_000) throw new Error('Invalid evaluation deadline')
const db = new DatabaseSync(join(local, mock ? 'mock.sqlite' : 'jev.sqlite'))
db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS run (id INTEGER PRIMARY KEY, identity TEXT NOT NULL); CREATE TABLE IF NOT EXISTS replies (id TEXT PRIMARY KEY, response TEXT NOT NULL); CREATE TABLE IF NOT EXISTS completed (id TEXT PRIMARY KEY, result TEXT NOT NULL);')
const findReply = db.prepare('SELECT response FROM replies WHERE id=?')
const saveReply = db.prepare('INSERT INTO replies VALUES (?, ?)')
const done = db.prepare('SELECT 1 FROM completed WHERE id=?')
const saveCase = db.prepare('INSERT INTO completed VALUES (?, ?)')
const completedCount = () => db.prepare('SELECT COUNT(*) AS n FROM completed').get().n
const stop = new AbortController()
const live = AbortSignal.any([stop.signal, AbortSignal.timeout(deadline - Date.now() - 5000)])
const arms = [
  ['strict', resolve('packages/experimental/continuum-jev/config/l1-memory-tags-interface-children.json')],
  ['protect', resolve('packages/experimental/continuum-jev/config/l1-memory-tags-interface-children.json')],
]
if (sha(readFileSync(arms[1][1])) !== plan.taxonomySha256) throw new Error('Unexpected holdout taxonomy')
const LIMITS = Object.freeze({ maxCandidates: 8, maxPool: 200, maxExcerptBytes: 512, maxTotalBytes: 8192,
  candidatePool: 'lexical', admission: 'user-message' })
const configFor = (tagsPath, arm) => ({ protectLexicalRecall: arm === 'protect', mode: 'active', selection: 'rank', tagsPath, timeoutMs: 21000, maxRequestBytes: 65536,
  maxQuotedChars: 600, maxQueryChars: 1024, minTagProbability: 0.5, minRouteProbability: 0.5, routeAbove: 16,
  privacyPolicy: { mode: 'controlled', approvedRemoteIds: ['eval-jev'], approvedRemoteDataClasses: ['public'] }, sessionDataClasses: ['public'] })
const journal = (name, payload) => appendFileSync(join(local, mock ? 'mock-' + name : name), JSON.stringify(payload)+'\n', { mode: 0o600 })
const provider = new SystemOneProvider({ id: 'eval-jev', endpoint, model, protocol, timeoutMs: 20000, effort: 'low', resolveApiKey: async () => key,
  fetcher: (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.origin !== origin || url.pathname !== '/v1/systemone') throw new Error('Unexpected Jev destination')
    return fetch(input, { ...init, redirect: 'error' })
  } })
let requestCount = 0
let consecutiveHardFailures = 0
const pending = new Map()
const makeJev = meta => ({
  providerInfo: () => provider.info,
  resolve: request => ({ ...request, providerId: 'eval-jev', model, effort: 'low' }),
  decide: async (spec, signal) => {
    live.throwIfAborted()
    const digest = sha(JSON.stringify(spec))
    const cached = findReply.get(digest)
    if (cached) return { kind: 'ok', spec, response: JSON.parse(cached.response) }
    if (pending.has(digest)) return pending.get(digest)
    if (requestCount >= requestLimit) {
      stop.abort(new Error('request-cap'))
      live.throwIfAborted()
    }
    const seq = ++requestCount
    const size = Object.keys(spec.questions).length
    const start = performance.now()
    const job = (async () => {
      try {
        const response = mock ? {model,answers:Object.fromEntries(Object.keys(spec.questions).map(id=>[id,{type:'noul',noul:0.75}]))}
          : await provider.decide(spec, AbortSignal.any(signal ? [live, signal] : [live]))
        saveReply.run(digest, JSON.stringify(response))
        consecutiveHardFailures = 0
        journal('calls.jsonl', { ...meta, seq, digest, questions:size, elapsedMs:Math.round(performance.now()-start), status:'ok' })
        return { kind:'ok', spec, response }
      } catch (error) {
        const failure = error instanceof JevProviderError ? error.failure : { code:'transport' }
        journal('calls.jsonl', { ...meta, seq, digest, questions:size, elapsedMs:Math.round(performance.now()-start), status:'failed', code:failure.code, http:failure.status })
        if (failure.status===401 || failure.status===403 || failure.code==='rate-limited' || ++consecutiveHardFailures>=3) stop.abort(new Error('provider-stop'))
        return { kind:'unknown', spec, failure:{code:failure.code,message:'Paired evaluation provider failure'} }
      }
    })()
    pending.set(digest,job)
    try { return await job } finally { pending.delete(digest) }
  }
})

function workerRank(query, corpus, candidates) {
  const frame = { jsonrpc:'2.0',id:1,method:'continuum.rank',params:{version:1,query,corpus,candidates,topK:LIMITS.maxPool} }
  const out = execFileSync(python, ['-I','-B','-m','dsh_continuum_normalization.worker','--max-frame-bytes','4194304','--max-grams','1000000'],
    { input: JSON.stringify(frame)+'\n', timeout:20000, encoding:'utf8', maxBuffer:4194304, stdio:['pipe','pipe','ignore'],
      env:{PATH:process.env.PATH ?? '/usr/bin:/bin'} })
  const answer = JSON.parse(out)
  if (answer.id !== 1 || answer.result?.version !== 1) throw new Error('Local ranking did not settle')
  return answer.result
}

function prepareStore(item) {
  const store = new MemoryRecordStore()
  const sessionId = SessionId('eval')
  for (const entry of item.records) store.create({ id: MemoryId(entry.recordId), kind: 'fact', scope: 'workspace', content: entry.content,
    sourceRefs:[{sessionId,eventSeq:SessionSeq(Number(entry.recordId))}] })
  return store
}

async function buildTags(item, labels) {
  // Both policies share one classification pass; at most two requests are active.
  const jobs = []
  const [arm,path] = arms[0]
  const config = configFor(path, arm)
  const size = admissionBatchSize(config)
  if (size !== 1) throw new Error('Unexpected classification batch size')
  for (let offset=0; offset<item.records.length; offset+=size) jobs.push({arm,config,items:item.records.slice(offset,offset+size)})
  let cursor=0
  const slot = async () => {
    while (cursor<jobs.length && !live.aborted) {
      const {arm,config,items} = jobs[cursor++]
      const ids = items.map(entry=>entry.recordId)
      const result = await admitContinuumMemory(makeJev({case:item.case,arm,stage:'tag'}),config,
        {preserveRecord:true,candidates:items.map(entry=>({id:MemoryId(entry.recordId),content:entry.content}))},live)
      const valid = result.reason==='judged' && result.admittedIds.length===items.length && ids.every((id,i)=>result.admittedIds[i]===id)
      if (valid) for (let i=0;i<ids.length;i++) labels[arm].set(ids[i],result.admittedTags[i])
      journal('labels.jsonl',{case:item.case,arm,ids,status:valid?'judged':'unavailable',reason:result.reason, ...(valid?{labels:result.admittedTags}:{})})
    }
  }
  const settled = await Promise.allSettled([slot(),slot()])
  live.throwIfAborted()
  if (settled.some(entry=>entry.status==='rejected') || labels.strict.size!==item.records.length) throw new Error('Case classification remains incomplete')
}

async function judgeQuery(item, store, arm, path, labels, order) {
  const {version,sha256}=loadTaxonomy(path)
  const taxonomy={version,sha256}
  const available = store.snapshot()
  const baseline=retrieveMemoryWorkingSet(store,{...LIMITS,maxCandidates:LIMITS.maxPool,maxTotalBytes:Number.MAX_SAFE_INTEGER},item.query).candidates
  const candidate = record => ({id:record.id,label:record.record.kind,score:record.score,excerpt:record.excerpt,tags:labels.get(record.id)??[],
    ...(labels.has(record.id)?{taxonomy}:{})})
  const additions=[]
  let route=null
  const result=await selectContinuumMemory(makeJev({case:item.case,arm,stage:'query'}),configFor(path,arm),{
    query:item.query,limits:LIMITS,candidates:baseline.map(candidate),
    expandL1: async categories => {
      if (categories.tags.length===0) {
        route={matched:[],compensation:[],unranked:[]}
        return { candidates:[], evidence:{status:'empty',offered:0,matched:0,compensated:0,rows:[]} }
      }
      const selected = new Set(categories.tags)
      const matched=available.toReversed().filter(record=>labels.get(record.id)?.some(tag=>selected.has(tag))).slice(0,LIMITS.maxPool)
      const compensation=available.toReversed().filter(record=>!labels.get(record.id)?.length).slice(0,Math.min(2,LIMITS.maxPool-matched.length))
      const eligible = new Map([...matched,...compensation].map(record=>[record.id,record]))
      const key=record=>({recordId:record.id,revision:record.revision})
      const ranked=eligible.size===0?{fusedCases:[],unranked:[]}:workerRank(item.query,item.records,[...eligible.values()].map(key))
      route={matched:matched.map(record=>record.id),compensation:compensation.map(record=>record.id),unranked:ranked.unranked}
      const rows=[]
      for (const row of ranked.fusedCases) {
        const record=eligible.get(row.recordId)
        const bounded=rankedMemoryCandidate(record,row.fusedScore,LIMITS.maxExcerptBytes,row.matchSpan)
        const matchedTags=(labels.get(row.recordId)??[]).filter(tag=>selected.has(tag))
        if (bounded!==undefined) additions.push(candidate(bounded))
        rows.push({...row,matchedTags,compensation:matchedTags.length===0})
      }
      return {candidates:additions,evidence:{status:eligible.size?'ranked':'empty',offered:eligible.size,matched:matched.length,compensated:compensation.length,rows}}
    }},live)
  return {case:item.case,dataset:item.dataset,arm,taxonomy,order,sourceCount:item.records.length,wholeHistory:item.wholeHistory,segments:item.segments,
    classified:labels.size,tagged:[...labels.values()].filter(tags=>tags.length).length,queryTags:result.evaluation.routing?.tags??[],
    querySettled:result.evaluation.routing?.response!==undefined,outcome:result.outcome,reason:result.evaluation.reason,
    gate:result.evaluation.l1Gate,l1:route,l1Ranked:additions.map(row=>row.id),baseline:baseline.map(row=>row.id),final:result.selectedIds.slice(0,LIMITS.maxCandidates),
    sentForJudgement:result.evaluation.questionBindings?.map(binding=>binding.candidateId)??[], failure:result.failure}
}

const sourceRoots = ['packages/experimental/continuum-jev/src','packages/experimental/apus-dsh-jev-plugin/src',
  'packages/context/continuum/src','python/continuum-normalization/src/dsh_continuum_normalization']
const sourcePaths = sourceRoots.flatMap(path=>readdirSync(path).filter(name=>/\.(?:ts|py)$/u.test(name)).sort().map(name=>join(path,name)))
const identity = JSON.stringify({
  manifestSha256:sha(manifestBytes), endpointSha256:sha(endpoint), model, protocol, limits:LIMITS,
  toolSha256:sha(readFileSync(fileURLToPath(import.meta.url))), interpreterLauncherSha256:sha(readFileSync(python)),
  dependencyLockSha256:sha(readFileSync('pnpm-lock.yaml')),
  sourceSha256:Object.fromEntries(sourcePaths.map(path=>[path,sha(readFileSync(path))])),
  taxonomy:loadTaxonomy(arms[0][1]).version,
})
const saved = db.prepare('SELECT identity FROM run WHERE id=1').get()
if (saved === undefined) db.prepare('INSERT INTO run VALUES (1, ?)').run(identity)
else if (saved.identity !== identity) throw new Error('Run inputs, model or code changed; do not mix cached results')

function loadCase(entry) {
  const path = realpathSync(join(dataset, entry.path))
  const within = relative(dataset, path)
  if (isAbsolute(within) || within === '..' || within.startsWith('../')) throw new Error('Unexpected case path')
  const bytes = readFileSync(path)
  if (sha(bytes) !== entry.sha256) throw new Error('Case content changed')
  const data = JSON.parse(bytes)
  if (data.case_id !== entry.id || data.messages.length !== entry.historyMessages || !data.current_user_query?.trim()) throw new Error('Invalid complete case')
  const records = data.messages.flatMap((row,index)=>row.role==='user' && typeof row.content==='string' && row.content.trim()
    ? [{recordId:String(index),revision:1,content:row.content}] : [])
  if (!records.length) throw new Error('Case has no user records')
  return {case:entry.id,dataset:'longmemeval',query:data.current_user_query,records,wholeHistory:true,segments:0}
}

try {
  let inBatch = 0
  for (const [index, entry] of plan.cases.entries()) {
    if (done.get(entry.id)) continue
    if (inBatch >= batchLimit) break
    live.throwIfAborted()
    const item = loadCase(entry)
    const shared = new Map()
    const labels = { strict:shared, protect:shared }
    const started = performance.now()
    console.log(JSON.stringify({case:item.case,status:'started',sourceCount:item.records.length,completed:completedCount(),requests:requestCount}))
    await buildTags(item,labels)
    const store = prepareStore(item)
    const pair = []
    for (const [arm,path] of index%2===0 ? arms : arms.toReversed()) {
      const row=await judgeQuery(item,store,arm,path,shared,index)
      if (!row.querySettled || row.failure || row.classified!==row.sourceCount || row.sentForJudgement.length>16 || row.final.length>8
        || !row.final.every(id=>row.sentForJudgement.includes(id))) throw new Error('Case pair did not settle')
      pair.push(row)
    }
    if (JSON.stringify(pair[0].baseline)!==JSON.stringify(pair[1].baseline) || JSON.stringify(pair[0].queryTags)!==JSON.stringify(pair[1].queryTags)) throw new Error('Pair inputs differ')
    saveCase.run(item.case, JSON.stringify(pair))
    inBatch++
    console.log(JSON.stringify({case:item.case,status:'settled',completed:completedCount(),requests:requestCount,ms:Math.round(performance.now()-started)}))
  }
  console.log(JSON.stringify({status:'batch-complete',completed:completedCount(),requests:requestCount,newCases:inBatch,
    cachedReplies:db.prepare('SELECT COUNT(*) AS n FROM replies').get().n}))
} catch (error) {
  const code = stop.signal.aborted ? stop.signal.reason.message : live.aborted ? 'deadline' : 'local-evaluation-error'
  journal('status.jsonl',{status:'stopped',requests:requestCount,completed:completedCount(),code,localType:error?.name})
  console.error(`Paired evaluation stopped (${code}); sent ${requestCount} requests; completed ${completedCount()}/500`)
  process.exitCode=1
} finally { db.close() }
