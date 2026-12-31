/**
 * Private, single-writer preparation and settlement ledger for conflict comparisons.
 * @module @deepseek-ai/dsh-continuum/conflict-store
 */
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { comparisonOptions, type ComparisonJournal, type ChoiceReceipt, type EvidenceRelation } from './conflict.ts'

interface KvUnit {
  getRecord(table: string, key: string): Promise<unknown>
  putRecord(table: string, key: string, value: unknown): Promise<void>
  listRecordKeys(table: string): Promise<readonly string[]>
  close(): Promise<void>
}
interface KvFacet {
  open(descriptor: { readonly name: string; readonly version: number; readonly tables: readonly string[]; readonly hasGlobal: boolean; readonly layout: 'per-record' }): Promise<KvUnit>
}

const UNIT = {
  name: 'continuum_conflict', version: 1, tables: ['records', 'relations', 'adjacency', 'applications'], hasGlobal: false, layout: 'per-record' as const,
}
const TABLE = 'records'
const RELATION_TABLE = 'relations'
const ADJACENCY_TABLE = 'adjacency'
const KEY_RE = /^[a-f0-9]{64}$/
const HASH_RE = /^[a-f0-9]{64}$/
const RELATIONS = ['retelling', 'coexist', 'correction', 'update', 'unresolved', 'complementary', 'answer', 'support', 'cause', 'derivation'] as const
type Relation = EvidenceRelation

/** Stable failures for the private comparison ledger. */
export class ConflictStoreError extends Error {
  /**
   * @param code - Stable refusal category.
   * @param message - Diagnostic without source text or credentials.
   */
  constructor(readonly code: 'CONFLICT_STORE_CORRUPT' | 'CONFLICT_STORE_FAILED' | 'CONFLICT_STORE_CLOSED', message: string) {
    super(message)
    this.name = 'ConflictStoreError'
  }
}

// A batch failure is not evidence of which individual question failed.
/** Normalize a comparison stop without inferring individual failed questions.
 * @param reason - Failure reported to the journal.
 * @param expectedCount - Number of prepared keys.
 * @param verified - Whether a response was checked before settlement failed.
 * @returns The stop fields stored alongside the preparation.
 */
export function stopped(reason: string, expectedCount: number, verified: boolean) {
  const known = ['timeout', 'cancelled', 'invalidated', 'invalid-response', 'settlement-unavailable',
    'missing-credential', 'transport', 'http', 'rate-limited', 'provider-error', 'comparison-unavailable']
  const code = known.includes(reason) ? reason : 'comparison-unavailable'
  const stage = code === 'settlement-unavailable' ? 'settlement' : code === 'invalid-response' ? 'response' : 'comparison'
  return { stage, reason: code, expectedCount, completedCount: verified && stage === 'settlement' ? expectedCount : null, failedKey: null }
}

interface PreparedRecord {
  readonly stop?: ReturnType<typeof stopped>
  readonly version: 1
  readonly status: 'prepared'
  readonly identity: string
  readonly material: string
  readonly keys: readonly string[]
}

interface SettledRecord {
  readonly selection?: ChoiceReceipt
  readonly version: 1
  readonly status: 'settled'
  readonly identity: string
  readonly material: string
  readonly keys: readonly string[]
  readonly probabilities: Readonly<Record<string, number>>
}

interface RelationRecord {
  readonly version: 1
  readonly kind: 'relation'
  readonly status: 'pending' | 'committed'
  readonly relation: Relation
  readonly left: string
  readonly right: string
}

interface AdjacencyRef {
  readonly peer: string
  readonly relation: Relation
}

interface AdjacencyRecord {
  readonly version: 1
  readonly kind: 'adjacency'
  readonly owner: string
  readonly refs: Readonly<Record<string, AdjacencyRef>>
}

/** A proposed recall order; only the actual dispatch can establish what the model received. */
export interface ComparisonApplication {
  readonly recallId: string
  readonly sessionId: string
  readonly mode: 'shadow' | 'active'
  readonly before: readonly string[]
  readonly proposed: readonly string[]
  readonly decisions?: readonly { left: string; right: string; status: string; keys: string[]; relation?: string; reused?: boolean }[]
  readonly requiredMessageIds?: readonly string[]
  readonly reason: string
  readonly digest: string
}

/** Prepared and settled comparison records in one exclusive per-record unit. */
export interface ConflictStore extends ComparisonJournal {
  /** Record a recall proposal without rewriting either the comparison or the original messages.
   * @param application - recall identity, versioned ordering and hash of the proposed presentation.
   * @returns whether a matching durable record was read back.
   */
  recordApplication(application: ComparisonApplication): Promise<boolean>
  /**
   * Record one directed version relation after writing a pending primary record, both endpoint references, and its commit.
   * @param left - Caller-validated serialized identity of the left memory version.
   * @param right - Caller-validated serialized identity of the right memory version.
   * @param relation - Relation kind from left to right.
   * @returns True only when this call newly committed the relation; false when the same relation already exists or is pending.
   */
  link(left: string, right: string, relation: Relation): Promise<boolean>
  /**
   * Read committed relations visible from one memory version.
   * @param owner - Caller-validated serialized identity of the queried memory version.
   * @returns Peers whose primary record is committed and whose reference exists identically on both endpoints.
   */
  lookupPeers(owner: string): Promise<readonly { readonly peer: string; readonly relation: Relation }[]>
  /** Return a single committed relation in its original direction, with both endpoint references intact.
   * @param left - versioned earlier source.
   * @param right - versioned later source.
   * @returns no advice for missing, reversed or ambiguous links.
   */
  lookupRelation(left: string, right: string): Promise<Relation | undefined>
  /** Close only this unit; the backend stays open. */
  close(): Promise<void>
}

/**
 * Validate the backend's supported surface without opening any unit yet.
 * @param backend - Opaque backend candidate supplied by a caller that owns actual storage authorization.
 * @returns The KV facet that will own the private conflict unit.
 */
function kvFacet(backend: unknown): KvFacet {
  if (typeof backend !== 'object' || backend === null || Array.isArray(backend)) {
    throw new ConflictStoreError('CONFLICT_STORE_FAILED', 'conflict store requires a storage backend object')
  }
  const { kv } = backend as { readonly kv?: unknown }
  if (typeof kv !== 'object' || kv === null || Array.isArray(kv) || typeof (kv as { open?: unknown }).open !== 'function') {
    throw new ConflictStoreError('CONFLICT_STORE_FAILED', 'conflict store requires a kv backend')
  }
  return kv as KvFacet
}

function assertUnit(unit: unknown): asserts unit is KvUnit {
  if (typeof unit !== 'object' || unit === null) {
    throw new ConflictStoreError('CONFLICT_STORE_FAILED', 'conflict store unit is missing')
  }
  const candidate = unit as Partial<Record<keyof KvUnit, unknown>>
  for (const method of ['getRecord', 'putRecord', 'listRecordKeys', 'close'] as const) {
    if (typeof candidate[method] !== 'function') {
      throw new ConflictStoreError('CONFLICT_STORE_FAILED', `conflict store unit lacks ${method}`)
    }
  }
}

function text(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ConflictStoreError('CONFLICT_STORE_CORRUPT', `${name} must be a non-empty string`)
  }
  return value
}

function digest(value: unknown, name: string): string {
  const candidate = text(value, name)
  if (!HASH_RE.test(candidate)) throw new ConflictStoreError('CONFLICT_STORE_CORRUPT', `${name} is not a SHA-256 digest`)
  return candidate
}

function keysOf(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ConflictStoreError('CONFLICT_STORE_CORRUPT', 'prepared keys must be a non-empty array')
  }
  const keys = value.map(key => text(key, 'question key'))
  if (new Set(keys).size !== keys.length) throw new ConflictStoreError('CONFLICT_STORE_CORRUPT', 'prepared keys must be unique')
  return keys
}

function parsePrepared(value: unknown): PreparedRecord | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record['version'] !== 1 || record['status'] !== 'prepared') return undefined
  try {
    const keys = keysOf(record['keys'])
    const stop = record['stop']
    if (stop !== undefined && (typeof stop !== 'object' || stop === null || !('reason' in stop)
      || typeof stop.reason !== 'string' || !('completedCount' in stop)
      || !isDeepStrictEqual(stop, stopped(stop.reason, keys.length, stop.completedCount === keys.length)))) return undefined
    return {
      version: 1, status: 'prepared',
      identity: digest(record['identity'], 'identity'),
      material: digest(record['material'], 'material digest'),
      keys, ...(stop === undefined ? {} : { stop: stop as ReturnType<typeof stopped> }),
    }
  } catch (error) {
    if (error instanceof ConflictStoreError) return undefined
    throw error
  }
}

function validSelection(keys: readonly string[], value: unknown): value is ChoiceReceipt | undefined {
  const step = keys[0]
  if (keys.length !== 1 || (step !== 'scope' && step !== 'relation' && step !== 'use')) return value === undefined
  if (!value || typeof value !== 'object' || !('choice' in value) || !('probabilities' in value)) return false
  const options: readonly string[] = comparisonOptions[step]
  if (typeof value.choice !== 'string' || !options.includes(value.choice)) return false
  // Prior relation receipts ended with unknown after the five original alternatives.
  const scores = probabilitiesFor(options, value.probabilities) ?? (step === 'relation' && !['answer', 'support', 'cause', 'derivation'].includes(value.choice)
    ? probabilitiesFor(['retelling', 'coexist', 'correction', 'update', 'unresolved', 'unknown'], value.probabilities) : undefined)
  return scores !== undefined && Math.abs(Object.values(scores).reduce((total, p) => total + p, 0) - 1) <= 0.001
}

function parseSettled(value: unknown): SettledRecord | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record['version'] !== 1 || record['status'] !== 'settled') return undefined
  try {
    const keys = keysOf(record['keys'])
    const selection = record['selection']
    if (!validSelection(keys, selection)) return undefined
    const raw = record['probabilities']
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
    const values = raw as Record<string, unknown>
    if (Object.keys(values).length !== keys.length || !keys.every(key => Object.hasOwn(values, key))) return undefined
    const probabilities: Record<string, number> = {}
    for (const key of keys) {
      const value = values[key]
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) return undefined
      probabilities[key] = value
    }
    return {
      version: 1, status: 'settled',
      identity: digest(record['identity'], 'identity'),
      material: digest(record['material'], 'material digest'),
      keys, probabilities, ...(selection === undefined ? {} : { selection }),
    }
  } catch (error) {
    if (error instanceof ConflictStoreError) return undefined
    throw error
  }
}

/** @param identity - Private comparison identity.
 * @returns Its stored opaque digest.
 */
export function digestOfIdentity(identity: string): string {
  return createHash('sha256').update(identity, 'utf8').digest('hex')
}

function relationKeyOf(left: string, right: string, relation: Relation): string {
  return createHash('sha256').update(JSON.stringify([
    'relation', digestOfIdentity(left), digestOfIdentity(right), relation,
  ]), 'utf8').digest('hex')
}

function isRelation(value: unknown): value is Relation {
  return typeof value === 'string' && (RELATIONS as readonly string[]).includes(value)
}

function parseRelation(value: unknown, key: string): RelationRecord | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record['version'] !== 1 || record['kind'] !== 'relation') return undefined
  const status = record['status']
  if (status !== 'pending' && status !== 'committed') return undefined
  const relation = record['relation']
  if (!isRelation(relation)) return undefined
  try {
    const left = text(record['left'], 'relation left identity')
    const right = text(record['right'], 'relation right identity')
    if (left === right || relationKeyOf(left, right, relation) !== key) return undefined
    return { version: 1, kind: 'relation', status, relation, left, right }
  } catch (error) {
    if (error instanceof ConflictStoreError) return undefined
    throw error
  }
}

function parseAdjacency(value: unknown, key: string): AdjacencyRecord | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record['version'] !== 1 || record['kind'] !== 'adjacency') return undefined
  try {
    const owner = text(record['owner'], 'adjacency owner')
    if (digestOfIdentity(owner) !== key) return undefined
    const raw = record['refs']
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
    const values = raw as Record<string, unknown>
    const refs: Record<string, AdjacencyRef> = {}
    for (const refKey of Object.keys(values).sort()) {
      if (!KEY_RE.test(refKey)) return undefined
      const item = values[refKey]
      if (typeof item !== 'object' || item === null || Array.isArray(item)) return undefined
      const entry = item as Record<string, unknown>
      const peer = text(entry['peer'], 'adjacency peer')
      const relation = entry['relation']
      if (!isRelation(relation) || peer === owner) return undefined
      if (refKey !== relationKeyOf(owner, peer, relation) && refKey !== relationKeyOf(peer, owner, relation)) return undefined
      refs[refKey] = { peer, relation }
    }
    return { version: 1, kind: 'adjacency', owner, refs }
  } catch (error) {
    if (error instanceof ConflictStoreError) return undefined
    throw error
  }
}

/** @param request - Request bound to the comparison.
 * @returns Its stored material digest.
 */
export function digestOfMaterial(request: unknown): string {
  try {
    const serialized = JSON.stringify(request)
    if (typeof serialized !== 'string') throw new TypeError('request has no JSON representation')
    return createHash('sha256').update(serialized, 'utf8').digest('hex')
  } catch (error) {
    throw new ConflictStoreError('CONFLICT_STORE_FAILED', `comparison request cannot be serialized: ${error instanceof Error ? error.name : 'Error'}`)
  }
}

function matchesKey(key: string, record: PreparedRecord | SettledRecord): boolean {
  return digestOfIdentity(JSON.stringify([record.identity, record.material, record.keys])) === key
}

function validateKeys(keys: unknown): readonly string[] {
  if (!Array.isArray(keys) || keys.length === 0 || !keys.every((key: unknown): key is string => typeof key === 'string' && key.length > 0)) {
    throw new ConflictStoreError('CONFLICT_STORE_FAILED', 'comparison keys must be non-empty strings')
  }
  if (new Set(keys).size !== keys.length) throw new ConflictStoreError('CONFLICT_STORE_FAILED', 'comparison keys must be unique')
  return [...keys]
}

function probabilitiesFor(keys: readonly string[], probabilities: unknown): Record<string, number> | undefined {
  if (typeof probabilities !== 'object' || probabilities === null || Array.isArray(probabilities)) return undefined
  const entries = Object.keys(probabilities)
  if (entries.length !== keys.length || !keys.every(key => Object.hasOwn(probabilities, key))) return undefined
  const checked: Record<string, number> = {}
  for (const key of keys) {
    const value: unknown = Reflect.get(probabilities, key)
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) return undefined
    checked[key] = value
  }
  return checked
}

class PrivateConflictStore implements ConflictStore {
  private closing: Promise<void> | undefined
  private tail: Promise<void> = Promise.resolve()

  constructor(private readonly unit: KvUnit, private readonly known: Set<string>) {}

  private run<T>(work: () => Promise<T>): Promise<T> {
    if (this.closing !== undefined) return Promise.reject(new ConflictStoreError('CONFLICT_STORE_CLOSED', 'conflict store is closed'))
    const operation = this.tail.then(work)
    this.tail = operation.then(() => undefined, () => undefined)
    return operation
  }

  async recordApplication(application: ComparisonApplication): Promise<boolean> {
    return this.run(async () => {
      if (!application.recallId || !application.sessionId || !HASH_RE.test(application.digest)) return false
      const key = digestOfIdentity(JSON.stringify([application.sessionId, application.recallId]))
      const record = { ...application, version: 1, status: 'proposed' }
      const existing = await this.unit.getRecord('applications', key)
      if (existing !== undefined) return isDeepStrictEqual(record, existing)
      await this.unit.putRecord('applications', key, record)
      return isDeepStrictEqual(record, await this.unit.getRecord('applications', key))
    })
  }

  async prepare(identity: string, request: unknown, keys: readonly string[]): Promise<string | undefined> {
    return this.run(async () => {
      const identityDigest = typeof identity === 'string' && identity.length > 0 ? digestOfIdentity(identity) : undefined
      if (identityDigest === undefined) throw new ConflictStoreError('CONFLICT_STORE_FAILED', 'comparison identity must be a non-empty string')
      const checkedKeys = validateKeys(keys)
      const material = digestOfMaterial(request)
      const key = createHash('sha256').update(JSON.stringify([identityDigest, material, checkedKeys])).digest('hex')
      const existing = await this.unit.getRecord(TABLE, key)
      if (existing !== undefined) {
        const settled = parseSettled(existing)
        const prepared = settled === undefined ? parsePrepared(existing) : undefined
        const record = settled ?? prepared
        if (record === undefined) throw new ConflictStoreError('CONFLICT_STORE_CORRUPT', `conflict record ${key} is invalid`)
        if (record.identity !== identityDigest || record.material !== material || !isDeepStrictEqual(record.keys, checkedKeys)) {
          throw new ConflictStoreError('CONFLICT_STORE_CORRUPT', `conflict record ${key} does not match its prepared content`)
        }
        // A prior attempt under this key may already have been sent with an unknown outcome.
        return undefined
      }
      if (this.known.has(key)) throw new ConflictStoreError('CONFLICT_STORE_CORRUPT', 'a known comparison record is missing')
      this.known.add(key)
      const record: PreparedRecord = { version: 1, status: 'prepared', identity: identityDigest, material, keys: checkedKeys }
      await this.unit.putRecord(TABLE, key, record)
      const readBack = await this.unit.getRecord(TABLE, key)
      const verified = parsePrepared(readBack)
      if (verified === undefined || !isDeepStrictEqual(verified, record)) {
        throw new ConflictStoreError('CONFLICT_STORE_CORRUPT', `conflict record ${key} did not read back as prepared`)
      }
      return key
    })
  }

  async stop(key: string, reason: string, verified = false): Promise<boolean> {
    return this.run(async () => {
      if (!KEY_RE.test(key)) return false
      const current = parsePrepared(await this.unit.getRecord(TABLE, key))
      if (!current || current.stop || !matchesKey(key, current)) return false
      const record = { ...current, stop: stopped(reason, current.keys.length, verified) }
      await this.unit.putRecord(TABLE, key, record)
      return isDeepStrictEqual(record, await this.unit.getRecord(TABLE, key))
    })
  }

  async settle(key: string, probabilities: Readonly<Record<string, number>>, selection?: ChoiceReceipt): Promise<boolean> {
    return this.run(async () => {
      if (typeof key !== 'string' || !KEY_RE.test(key)) return false
      const existing = await this.unit.getRecord(TABLE, key)
      const prepared = parsePrepared(existing)
      if (prepared === undefined) {
        if (parseSettled(existing) !== undefined || existing === undefined) return false
        throw new ConflictStoreError('CONFLICT_STORE_CORRUPT', `conflict record ${key} is invalid`)
      }
      if (prepared.stop !== undefined || !matchesKey(key, prepared)) return false
      const checked = probabilitiesFor(prepared.keys, probabilities)
      if (checked === undefined || !validSelection(prepared.keys, selection)) return false
      const record: SettledRecord = {
        version: 1, status: 'settled', identity: prepared.identity, material: prepared.material,
        keys: prepared.keys, probabilities: checked, ...(selection === undefined ? {} : { selection }),
      }
      await this.unit.putRecord(TABLE, key, record)
      const readBack = await this.unit.getRecord(TABLE, key)
      const verified = parseSettled(readBack)
      if (verified === undefined || !isDeepStrictEqual(verified, record)) {
        throw new ConflictStoreError('CONFLICT_STORE_CORRUPT', `conflict record ${key} did not read back as settled`)
      }
      return true
    })
  }

  private async readAdjacency(key: string, owner: string): Promise<AdjacencyRecord | undefined> {
    const existing = await this.unit.getRecord(ADJACENCY_TABLE, key)
    if (existing === undefined) return undefined
    const record = parseAdjacency(existing, key)
    if (record === undefined || record.owner !== owner) {
      throw new ConflictStoreError('CONFLICT_STORE_CORRUPT', `adjacency record ${key} is invalid`)
    }
    return record
  }

  private async verifyRelation(key: string, record: RelationRecord): Promise<void> {
    const readBack = await this.unit.getRecord(RELATION_TABLE, key)
    const verified = parseRelation(readBack, key)
    if (verified === undefined || !isDeepStrictEqual(verified, record)) {
      throw new ConflictStoreError('CONFLICT_STORE_CORRUPT', `relation record ${key} did not read back as written`)
    }
  }

  private async verifyAdjacency(key: string, record: AdjacencyRecord): Promise<void> {
    const readBack = await this.unit.getRecord(ADJACENCY_TABLE, key)
    const verified = parseAdjacency(readBack, key)
    if (verified === undefined || !isDeepStrictEqual(verified, record)) {
      throw new ConflictStoreError('CONFLICT_STORE_CORRUPT', `adjacency record ${key} did not read back as written`)
    }
  }

  async link(left: string, right: string, relation: Relation): Promise<boolean> {
    return this.run(async () => {
      if (typeof left !== 'string' || left.length === 0 || typeof right !== 'string' || right.length === 0 || left === right) {
        throw new ConflictStoreError('CONFLICT_STORE_FAILED', 'link requires two distinct non-empty version identities')
      }
      if (!isRelation(relation)) throw new ConflictStoreError('CONFLICT_STORE_FAILED', 'link requires a known relation')
      const key = relationKeyOf(left, right, relation)
      const existing = await this.unit.getRecord(RELATION_TABLE, key)
      if (existing !== undefined) {
        // An existing committed or pending relation is kept as-is; unknown attempts are never resent.
        if (parseRelation(existing, key) === undefined) throw new ConflictStoreError('CONFLICT_STORE_CORRUPT', `relation record ${key} is invalid`)
        return false
      }
      const leftKey = digestOfIdentity(left)
      const rightKey = digestOfIdentity(right)
      const leftAdjacency = await this.readAdjacency(leftKey, left)
      const rightAdjacency = await this.readAdjacency(rightKey, right)
      const leftRef: AdjacencyRef = { peer: right, relation }
      const rightRef: AdjacencyRef = { peer: left, relation }
      const priorLeft = leftAdjacency?.refs[key]
      const priorRight = rightAdjacency?.refs[key]
      if ((priorLeft !== undefined && !isDeepStrictEqual(priorLeft, leftRef))
        || (priorRight !== undefined && !isDeepStrictEqual(priorRight, rightRef))) {
        throw new ConflictStoreError('CONFLICT_STORE_CORRUPT', `adjacency reference ${key} disagrees with the relation`)
      }
      const pending: RelationRecord = { version: 1, kind: 'relation', status: 'pending', relation, left, right }
      await this.unit.putRecord(RELATION_TABLE, key, pending)
      await this.verifyRelation(key, pending)
      const nextLeft: AdjacencyRecord = {
        version: 1, kind: 'adjacency', owner: left,
        refs: { ...(leftAdjacency?.refs ?? {}), [key]: leftRef },
      }
      await this.unit.putRecord(ADJACENCY_TABLE, leftKey, nextLeft)
      await this.verifyAdjacency(leftKey, nextLeft)
      const nextRight: AdjacencyRecord = {
        version: 1, kind: 'adjacency', owner: right,
        refs: { ...(rightAdjacency?.refs ?? {}), [key]: rightRef },
      }
      await this.unit.putRecord(ADJACENCY_TABLE, rightKey, nextRight)
      await this.verifyAdjacency(rightKey, nextRight)
      const committed: RelationRecord = { ...pending, status: 'committed' }
      await this.unit.putRecord(RELATION_TABLE, key, committed)
      await this.verifyRelation(key, committed)
      return true
    })
  }

  async lookupRelation(left: string, right: string): Promise<Relation | undefined> {
    const matches = (await this.lookupPeers(left, true)).filter(item => item.peer === right)
    return matches.length === 1 ? matches[0]?.relation : undefined
  }

  async lookupPeers(owner: string, forwardOnly = false): Promise<readonly { readonly peer: string; readonly relation: Relation }[]> {
    return this.run(async () => {
      if (typeof owner !== 'string' || owner.length === 0) {
        throw new ConflictStoreError('CONFLICT_STORE_FAILED', 'lookupPeers requires a non-empty version identity')
      }
      const adjacency = await this.readAdjacency(digestOfIdentity(owner), owner)
      if (adjacency === undefined) return []
      const peers: { peer: string; relation: Relation }[] = []
      for (const key of Object.keys(adjacency.refs).sort()) {
        const ref = adjacency.refs[key] as AdjacencyRef
        const raw = await this.unit.getRecord(RELATION_TABLE, key)
        const record = parseRelation(raw, key)
        if (record === undefined) throw new ConflictStoreError('CONFLICT_STORE_CORRUPT', `relation record ${key} is invalid`)
        const expectedPeer = record.left === owner ? record.right : record.right === owner ? record.left : undefined
        if (expectedPeer === undefined || ref.peer !== expectedPeer || ref.relation !== record.relation) {
          throw new ConflictStoreError('CONFLICT_STORE_CORRUPT', `adjacency reference ${key} does not match the relation record`)
        }
        if (record.status !== 'committed' || (forwardOnly && record.left !== owner)) continue
        const other = await this.readAdjacency(digestOfIdentity(ref.peer), ref.peer)
        const mirror = other?.refs[key]
        if (other === undefined || mirror === undefined) continue
        if (mirror.peer !== owner || mirror.relation !== ref.relation) {
          throw new ConflictStoreError('CONFLICT_STORE_CORRUPT', `adjacency reference ${key} disagrees across endpoints`)
        }
        peers.push({ peer: ref.peer, relation: ref.relation })
      }
      return peers
    })
  }

  close(): Promise<void> {
    this.closing ??= this.tail.then(() => this.unit.close())
    return this.closing
  }
}

/**
 * Open the private comparison unit and verify every existing record before providing access.
 * @param backend - Backend instance whose KV facet owns the private per-record unit.
 * @returns A single-writer preparation and settlement store.
 */
export async function openConflictStore(backend: unknown): Promise<ConflictStore> {
  const kv = kvFacet(backend)
  let unit: KvUnit
  try {
    unit = await kv.open(UNIT)
  } catch (error) {
    throw new ConflictStoreError('CONFLICT_STORE_FAILED', `conflict unit could not be opened: ${error instanceof Error ? error.name : 'Error'}`)
  }
  try {
    assertUnit(unit)
    const keys = await unit.listRecordKeys(TABLE)
    for (const key of keys) {
      if (!KEY_RE.test(key)) throw new ConflictStoreError('CONFLICT_STORE_CORRUPT', 'conflict unit contains an invalid record key')
      const value = await unit.getRecord(TABLE, key)
      const record = parsePrepared(value) ?? parseSettled(value)
      if (!record || !matchesKey(key, record)) {
        throw new ConflictStoreError('CONFLICT_STORE_CORRUPT', `conflict record ${key} is invalid`)
      }
    }
    for (const key of await unit.listRecordKeys(RELATION_TABLE)) {
      if (!KEY_RE.test(key)) throw new ConflictStoreError('CONFLICT_STORE_CORRUPT', 'relation table contains an invalid record key')
      if (parseRelation(await unit.getRecord(RELATION_TABLE, key), key) === undefined) {
        throw new ConflictStoreError('CONFLICT_STORE_CORRUPT', `relation record ${key} is invalid`)
      }
    }
    for (const key of await unit.listRecordKeys(ADJACENCY_TABLE)) {
      if (!KEY_RE.test(key)) throw new ConflictStoreError('CONFLICT_STORE_CORRUPT', 'adjacency table contains an invalid record key')
      if (parseAdjacency(await unit.getRecord(ADJACENCY_TABLE, key), key) === undefined) {
        throw new ConflictStoreError('CONFLICT_STORE_CORRUPT', `adjacency record ${key} is invalid`)
      }
    }
    return new PrivateConflictStore(unit, new Set(keys))
  } catch (error) {
    await unit.close()
    if (error instanceof ConflictStoreError) throw error
    throw new ConflictStoreError('CONFLICT_STORE_CORRUPT', `conflict unit could not be verified: ${error instanceof Error ? error.name : 'Error'}`)
  }
}
