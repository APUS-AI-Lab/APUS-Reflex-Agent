import { createHash } from 'node:crypto'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { MemoryRecord } from './records.ts'

/** Subject of the original statement, independent of who may read it. */
export type MemorySubject = 'profile' | 'preference' | 'event' | 'knowledge' | 'execution' | 'context'
/** Visibility is always intersected with the host's configured corpus and grants. */
export type MemoryAudience = 'session' | 'task' | 'project' | 'user' | 'shared'

/** Only a trusted host may explicitly publish verified material to an additional audience. */
export interface MemoryPublication {
  readonly subject: MemorySubject
  readonly audience: MemoryAudience
}

/** Deployment grants for a single authenticated partition. They never come from the query or an LLM. */
export interface MemoryGrants {
  /** Host-issued restrictions. Omitted for historical unversioned deployments. */
  readonly accessPolicy?: {
    readonly version: string
    readonly expiresAt: number
    readonly index: boolean
    readonly recall: boolean
    readonly readback: boolean
    readonly sendToJev: boolean
  } | undefined
  readonly fullTextSources?: readonly ('assistant' | 'tool')[] | undefined
  readonly sharing?: 'legacy' | 'session' | 'scoped' | undefined
  readonly userPartition?: string | undefined
  readonly projectGrant?: string | undefined
  readonly taskGrant?: string | undefined
  readonly sharedGrant?: string | undefined
  readonly scopes: readonly string[]
}

const subjects: readonly MemorySubject[] = ['profile', 'preference', 'event', 'knowledge', 'execution', 'context']
const audiences: readonly MemoryAudience[] = ['session', 'task', 'project', 'user', 'shared']
const prefix = 'continuum-v1:'

/** Read the classification without inferring ownership from a label or from a record ID.
 * @param record - Stored source-backed record.
 * @returns No classification for an old or unrecognised scope.
 */
export function memoryPublication(record: Pick<MemoryRecord, 'scope'>): MemoryPublication | undefined {
  if (!record.scope.startsWith(prefix)) return undefined
  const [, category, level, digest, ...rest] = record.scope.split(':')
  const subject = subjects.find(value => value === category)
  const audience = audiences.find(value => value === level)
  return subject && audience && digest && /^[a-f0-9]{64}$/u.test(digest) && rest.length === 0 ? { subject, audience } : undefined
}

/** Compare authorized records across content categories without merging different audiences or owners.
 * @param record - Source whose scope was verified by the caller.
 * @returns The audience and opaque owner key, or the original legacy scope.
 */
export function memoryDomain(record: Pick<MemoryRecord, 'scope'>): string {
  return memoryPublication(record) ? record.scope.replace(/^continuum-v1:[^:]+:/u, prefix) : record.scope
}

// These are positive indications of a statement about the speaker, not a general purpose entity extractor.
const privateContext = new RegExp(
  String.raw`\b(?:role[- ]?play|pretend|imagine|suppose|fictional|hypothetical|example|sample|password|secret|` +
  String.raw`api[ _-]?key|access token|confidential|private|only this (?:chat|session)|do not (?:share|remember)|` +
  'don\'t (?:share|remember))\\b|角色扮演|假设|假如|举例|示例|模拟|虚构|密码|密钥|令牌|不(?:要|用)(?:记|共享)|仅限本次|仅本轮|保密|```',
  'iu',
)
const sessionRestriction = new RegExp(
  String.raw`\b(?:this (?:chat|session|conversation) only|temporary|do not save|don['’]t save|roleplaying|passcode|` +
  String.raw`credentials?)\b|只在本次|仅限本会话|本次有效|仅供示范|不要保存|不要记住|临时假设|验证码`,
  'iu',
)
const profileStatement = new RegExp(
  String.raw`^(?:i (?:am |was |live in |work (?:as|at|for) |used to |graduated |studied )|my (?:name|job|` +
  String.raw`occupation|degree) is |我(?:叫|是|住在|曾经|以前|现在在|毕业于|就职于))`,
  'iu',
)

/** Explicit privacy or fictional framing wins over automatic classification and correction inheritance.
 * @param text - Complete statement, including any limitations on its use.
 * @returns Whether the statement must remain in the current session.
 */
export function sessionOnly(text: string): boolean {
  return privateContext.test(text) || sessionRestriction.test(text)
}

/** Give uncertain material the narrowest visibility. Classification does not remove or rewrite the source.
 * @param text - Original statement from an authenticated human message.
 * @returns The content type and proposed audience before host authorization.
 */
export function classifyStatement(text: string): MemoryPublication {
  if (!sessionOnly(text)) {
    if (/^(?:i (?:prefer|like|love|dislike|always use)\b|my favou?rite\b|我(?:喜欢|偏好|习惯|希望以后|更倾向)|以后请)/iu.test(text)) {
      return { subject: 'preference', audience: 'user' }
    }
    if (profileStatement.test(text)) {
      return { subject: 'profile', audience: 'user' }
    }
    if (/^(?:i (?:went|bought|visited|spent|paid|attended|ordered|received|moved)\b|我(?:昨天|今天|上周|上个月|最近|买了|去了|参加了|支付了))/iu.test(text)) {
      return { subject: 'event', audience: 'user' }
    }
    if (/^(?:this (?:project|repository|repo) (?:uses|requires|supports)\b|本(?:项目|仓库|工程)|这个项目)/iu.test(text)) {
      return { subject: 'knowledge', audience: 'project' }
    }
    if (/^(?:this task\b|task (?:status|progress)\b|本次任务|当前任务|任务进度)/iu.test(text)) {
      return { subject: 'execution', audience: 'task' }
    }
  }
  return { subject: 'context', audience: 'session' }
}

/** Exact scope keys prevent unauthorized documents from participating even in candidate generation. */
export class MemoryAccess {
  private readonly grants = new Map<MemoryAudience, string>()
  private readonly scopes = new Map<string, Map<string, string>>()
  /** User partition supplied by the host, if available. */
  readonly principal: string | undefined
  /** Replay, unscoped access, or a missing partition restricts grants to this Session. */
  readonly isolated: boolean

  constructor(config: MemoryGrants, session: SessionId, replay: boolean) {
    this.principal = config.userPartition
    this.isolated = replay || config.sharing !== 'scoped' || !config.userPartition?.trim()
    this.grants.set('session', session)
    if (!this.isolated && config.userPartition) {
      this.grants.set('user', config.userPartition)
      if (config.projectGrant?.trim()) this.grants.set('project', config.projectGrant)
      if (config.taskGrant?.trim()) this.grants.set('task', config.taskGrant)
      if (config.sharedGrant?.trim()) this.grants.set('shared', config.sharedGrant)
    }
    const policy = config.accessPolicy
    const epoch = policy ? [policy.version, policy.expiresAt, policy.index, policy.recall, policy.readback, policy.sendToJev] : []
    for (const base of config.scopes) {
      if (base.startsWith(prefix)) throw new TypeError('A generated memory scope cannot grant access to a corpus')
      const encoded = new Map<string, string>()
      for (const [audience, owner] of this.grants) {
        const digest = createHash('sha256').update(JSON.stringify([base, this.principal, audience, owner, ...epoch])).digest('hex')
        for (const subject of subjects) encoded.set(`${subject}:${audience}`, `${prefix}${subject}:${audience}:${digest}`)
      }
      for (const role of config.fullTextSources ?? []) {
        const digest = createHash('sha256').update(JSON.stringify([base, this.principal, 'original', role, session, ...epoch])).digest('hex')
        encoded.set(`original:${role}`, `${prefix}execution:session:${digest}`)
      }
      this.scopes.set(base, encoded)
    }
  }

  /** Resolve a dedicated session-local grant, distinct from verified execution excerpts.
   * @param base - Host namespace.
   * @param role - Original source type supplied by the session log.
   * @returns No scope without an explicit full-text grant for this role.
   */
  original(base: string, role: 'assistant' | 'tool'): string | undefined {
    return this.scopes.get(base)?.get(`original:${role}`)
  }

  /** Resolve the effective scope at write time. A missing grant never widens the requested audience.
   * @param base - Trusted configured namespace.
   * @param publication - Content type and proposed audience.
   * @returns The exact persisted scope shared by the log, lexical index and SQLite.
   */
  place(base: string, publication: MemoryPublication): string {
    const audience = this.grants.has(publication.audience) ? publication.audience : 'session'
    const key = this.scopes.get(base)?.get(`${publication.subject}:${audience}`)
    if (!key) throw new TypeError('Memory publication requires a configured namespace and a recognized subject')
    return key
  }

  /** Compute the intersection with trusted grants before reading any record or index.
   * @param requested - Logical namespaces requested by this caller.
   * @returns An empty list when the caller requested no authorized namespace.
   */
  readable(requested: readonly string[]): string[] {
    return [...new Set(requested.flatMap(scope => [...(this.scopes.get(scope)?.values() ?? [])]))]
  }
}
