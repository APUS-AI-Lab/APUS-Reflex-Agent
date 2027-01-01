import { createHash } from 'node:crypto'

/** One historical vote. Unselected positions have no receipt, even if another decision kept that message. */
export interface HistoryChoice {
  readonly version: string
  readonly rule: string
  readonly ballot: string
  readonly confidence?: number | undefined
  readonly selected: readonly number[]
  readonly receipts: readonly (readonly string[])[]
}

/** A judgement about one authorized set, not a grant to read any of its sources. */
export interface EvidenceGroup {
  readonly identity: string
  readonly ballot: string
  readonly members: readonly string[]
  readonly required: readonly string[]
  readonly alternatives: readonly string[]
  readonly secondAlternatives?: readonly string[]
  readonly optional: readonly string[]
  readonly goals: readonly number[]
  readonly confidence: number
  readonly delivered?: readonly string[]
  readonly history?: HistoryChoice
  /** Prior settled vote over this exact set, not a new provider response. */
  readonly receipt?: string
}

/** Finite member choices for a bounded context. Positions are local to this question, not database keys.
 * @param size - Number of quoted members in the proposed set.
 * @returns One core and interchangeable peers, or two disjoint pairs with all other members required.
 */
export function witnessOptions(size: number): string[] {
  const choices: string[] = []
  if (size < 3) return choices
  // Only adjacent witnesses around each possible core are proposed for large sets. Never enumerate the power set.
  for (let core = 0; core < size; core++) {
    const peers = size <= 4 ? Array.from({ length: size }, (_, i) => i).filter(i => i !== core)
      : [(core + size - 1) % size, (core + 1) % size].sort((a, b) => a - b)
    for (const [i, a] of peers.entries()) for (const b of peers.slice(i + 1)) choices.push(`basis_${core}_${a}_${b}`)
  }
  // Any adjacent pair may stand in for one requirement without making all the other members optional.
  if (size >= 4) for (let start = 0; start + 1 < size; start++) choices.push(`either_${start}_${start + 1}`)
  for (let start = 0; start + 3 < size; start++) {
    choices.push(`pairs_${start}_${start + 1}_${start + 2}_${start + 3}`)
  }
  return choices
}

/** Describe exactly the members allowed by a generated ballot, using local quote labels only.
 * @param form - Host-generated witness option.
 * @param keys - Local labels in proposal order.
 * @returns Required and interchangeable members for a single vote.
 */
export function witnessRule(form: string, keys: readonly string[]): string {
  const [a, b, c, d] = form.split('_').slice(1).map(i => keys[Number(i)])
  if (form.startsWith('either_')) return `Need either ${a} or ${b}. Both work. Every other source is required.`
  return d === undefined ? `Need ${a} and either ${b} or ${c}. Both alternatives work. Other sources are optional.`
    : `Need one of ${a} or ${b}, and one of ${c} or ${d}. Each pair is interchangeable. All other sources are required.`
}

/** Bind the chosen form to the ordered, versioned sources. An unknown answer cannot promote a member.
 * @param members - Ordered original source keys or complete exchange keys.
 * @param version - Goal, source revisions and policy identity for this proposal.
 * @param goals - Search points supported by this proposal.
 * @param ballot - Positive Jev choice from this exact proposal.
 * @param confidence - Strength of the group decision, separate from all individual votes.
 * @returns A reference-only judgement or undefined for a rejected or malformed vote.
 */
export function bindEvidenceGroup(members: readonly string[], version: string, goals: readonly number[], ballot: string,
  confidence: number): EvidenceGroup | undefined {
  if (members.length < 2 || new Set(members).size !== members.length || !(confidence > 0.5 && confidence <= 1)) return undefined
  if (ballot !== 'keep' && !witnessOptions(members.length).includes(ballot)) return undefined
  const indices = ballot.split('_').slice(1).map(Number)
  const paired = ballot.startsWith('pairs_')
  const allOthers = paired || ballot.startsWith('either_')
  const required = ballot === 'keep' ? members : members.filter((_, i) => allOthers ? !indices.includes(i) : i === indices[0])
  const alternatives = members.filter((_, i) => (allOthers ? indices.slice(0, 2) : indices.slice(1)).includes(i))
  const secondAlternatives = paired ? members.filter((_, i) => indices.slice(2).includes(i)) : []
  const optional = allOthers ? [] : members.filter(id => !required.includes(id) && !alternatives.includes(id))
  const identity = createHash('sha256').update(JSON.stringify([version, goals, members, ballot])).digest('hex')
  return { identity, ballot, members, required, alternatives, optional, goals, confidence, ...(paired ? { secondAlternatives } : {}) }
}

/** Select the least expensive authorized witnesses, counting a shared source only once.
 * @param group - Settled judgement with independent, disjoint alternative clauses.
 * @param cost - Current marginal cost, zero if already present and infinity if no longer usable.
 * @returns The minimum complete set in source order; an empty array means incomplete.
 */
export function minimumWitnesses(group: EvidenceGroup, cost: (id: string) => number): string[] {
  if (!group.required.every(id => Number.isFinite(cost(id)))) return []
  const chosen = new Set(group.required)
  for (const clause of [group.alternatives, group.secondAlternatives]) {
    if (!clause?.length) continue
    const alternate = clause.filter(id => Number.isFinite(cost(id))).sort((a, b) => cost(a) - cost(b))[0]
    if (!alternate) return []
    chosen.add(alternate)
  }
  return group.members.filter(id => chosen.has(id))
}

/** A named information need. IDs refer to actual excerpts, never synthesized statements. */
export interface EvidenceCondition {
  readonly target: number
  readonly name: string
  readonly state: 'supported' | 'negative' | 'unknown' | 'incomplete'
  readonly ids: readonly string[]
  readonly supplied: boolean
  /** Each basis is sufficient on its own; all its members must be present together. */
  readonly bases?: readonly (readonly string[])[]
}

const arithmeticInputs = new Set(['eligible amount', 'applicable rate', 'current amount', 'target amount', 'unit price',
  'quantity', 'age', 'first person’s age', 'other person’s age', 'move date or duration'])

/** A direct result can remove the need to calculate, but never certifies the missing inputs themselves.
 * @param gap - One condition of the original task.
 * @param available - Evidence validated for the current delivery and access scope.
 * @returns Whether to suppress this request for an intermediate value on this view only.
 */
export function answeredByResult(gap: EvidenceCondition, available: readonly EvidenceCondition[]): boolean {
  if (gap.state !== 'unknown' && gap.state !== 'incomplete') return false
  const answer = arithmeticInputs.has(gap.name) ? 'reported result'
    : gap.name === 'first event' || gap.name === 'second event' ? 'event interval' : undefined
  return !!answer && available.some(row => row.target === gap.target && row.name === answer && row.state === 'supported'
    && (row.supplied || row.ids.length > 0))
}

/** Task-local references. Only native dispatch receipts, never preview text, establish coverage. */
export class TaskEvidence {
  // A different relationship for the same search point cannot discharge a missing prerequisite.
  private readonly needs = new Map<string, {
    condition: EvidenceCondition
    bases: Map<string, readonly string[]>
    witnesses: Map<string, { version: string; receipt: string }>
  }>()

  /** Keep only references and roles. Assembly never by itself satisfies an information need.
   * @param conditions - Per-target requirements of the original question.
   * @param versions - Current authorized excerpt identities.
   * @param receipts - Native dispatch keys of actual assembled excerpts.
   * @param limit - Maximum reference count across all conditions.
   */
  assess(conditions: readonly EvidenceCondition[], versions: ReadonlyMap<string, string>,
    receipts: ReadonlyMap<string, string>, limit: number): void {
    const tracked = new Set([...this.needs.values()].flatMap(item => [...item.witnesses.keys()]))
    for (const condition of conditions) {
      const key = JSON.stringify([condition.target, condition.name])
      const previous = this.needs.get(key)
      const opposite = previous && condition.state !== previous.condition.state && condition.ids.length
      const witnesses = !opposite && previous ? previous.witnesses : new Map<string, { version: string; receipt: string }>()
      for (const id of condition.ids) {
        const version = versions.get(id)
        const receipt = receipts.get(id)
        if (!version || !receipt || (!tracked.has(id) && tracked.size >= limit)) continue
        tracked.add(id)
        witnesses.set(id, { version, receipt })
      }
      const bases = !opposite && previous ? previous.bases : new Map<string, readonly string[]>()
      for (const basis of condition.bases ?? condition.ids.map(id => [id])) {
        if (!basis.length || !basis.every(id => condition.ids.includes(id) && witnesses.has(id))) continue
        bases.set(JSON.stringify(basis.toSorted()), basis)
        if (bases.size > limit) {
          const first = bases.keys().next()
          if (!first.done) bases.delete(first.value)
        }
      }
      const stable = previous && witnesses.size && !condition.ids.length && !condition.supplied ? previous.condition : condition
      const { bases: _bases, ...status } = stable
      this.needs.set(key, { condition: { ...status, ids: [] }, bases, witnesses })
    }
  }

  /** Resolve coverage against the last dispatched view and the currently readable source versions.
   * @param delivered - Lookup of a receipt in the actual dispatch.
   * @param versions - Readable versions in the current scope.
   * @returns Unavailable evidence reopens only its own prerequisite, never a denial.
   */
  requirements(delivered: (receipt: string) => boolean, versions: ReadonlyMap<string, string>): EvidenceCondition[] {
    const checked = [...this.needs.values()].map(({ condition, witnesses, bases }): EvidenceCondition => {
      const present = new Set<string>()
      for (const [id, row] of witnesses) {
        if (versions.get(id) !== row.version) witnesses.delete(id)
        else if (delivered(row.receipt)) present.add(id)
      }
      const active: (readonly string[])[] = []
      const valid = new Set<string>()
      for (const [key, basis] of bases) {
        if (!basis.every(id => witnesses.has(id))) { bases.delete(key); continue }
        for (const id of basis) valid.add(id)
        if (basis.every(id => present.has(id))) active.push(basis)
      }
      for (const id of witnesses.keys()) if (!valid.has(id)) witnesses.delete(id)
      const ids = [...new Set(active.flat())]
      const state = condition.supplied || ids.length || condition.state === 'incomplete' ? condition.state : 'unknown'
      return { ...condition, ids, state, ...(active.some(group => group.length > 1) ? { bases: active } : {}) }
    })
    return checked.filter(row => !answeredByResult(row, checked))
  }

  private readonly unresolved = new Map<string, readonly number[]>()
  private readonly untracked = new Set<number>()

  private missing(group: EvidenceGroup): void {
    this.unresolved.set(group.identity, group.goals)
  }

  private readonly entries = new Map<string, {
    proposed: ReadonlyMap<string, string | undefined>
    group: EvidenceGroup
    binding: readonly { id: string; version: string; receipt: string }[]
  }>()

  /** Recover a vote over complete exchanges without promoting a single quote from an exchange to independent proof.
   * @param history - Original member positions, alternative rule and relative support at dispatch.
   * @param versions - Revalidated source versions in this read.
   * @param receipts - Exact source-to-dispatch bindings. A multi-quote receipt contributes all its members or none.
   * @param points - Original task points associated with each authorized source.
   * @param limit - Task reference ceiling.
   */
  stageHistory(history: HistoryChoice, versions: ReadonlyMap<string, string>, receipts: ReadonlyMap<string, string>,
    points: ReadonlyMap<string, readonly number[]>, limit: number): void {
    const byReceipt = Map.groupBy([...receipts.keys()], id => receipts.get(id))
    const keys = history.selected.flatMap(i => history.receipts[i] ?? [])
    if (!history.confidence || keys.some(key => !byReceipt.has(key))) return
    const ids = [...new Set(keys.flatMap(key => byReceipt.get(key) ?? []))]
    if (ids.length > limit || !ids.every(id => versions.has(id))) return
    const goals = [...new Set(ids.flatMap(id => points.get(id) ?? []))].sort((a, b) => a - b)
    const version = JSON.stringify([history.rule, history.version, history.ballot, history.selected, ids.map(id => versions.get(id))])
    const basis = bindEvidenceGroup(ids, version, goals, 'keep', history.confidence)
    if (basis) this.stage({ ...basis, history }, ids, versions, receipts, limit)
  }

  /** Remember an assembled basis without copying its text or claiming it reached the model.
   * @param group - Settled set for the current goal.
   * @param chosen - Actual members of the assembled basis.
   * @param versions - Immutable record and source identities on this read.
   * @param receipts - The native message or call that must carry each member.
   * @param limit - Maximum sets retained for this task.
   */
  stage(group: EvidenceGroup, chosen: readonly string[], versions: ReadonlyMap<string, string>,
    receipts: ReadonlyMap<string, string>, limit: number): void {
    const binding = chosen.flatMap((id) => {
      const version = versions.get(id)
      const receipt = receipts.get(id)
      return version && receipt ? [{ id, version, receipt }] : []
    })
    const basis = minimumWitnesses(group, id => chosen.includes(id) ? 0 : Infinity)
    if (!basis.length || binding.length !== chosen.length || basis.length !== chosen.length
      || !basis.every((id, i) => id === chosen[i])) return
    const proposed = new Map(group.members.map(id => [id, versions.get(id)]))
    this.entries.set(group.identity, { group, binding, proposed })
    for (const [key, evicted] of this.entries) {
      if (this.entries.size <= limit) break
      this.missing(evicted.group)
      this.entries.delete(key)
    }
    for (const [key, goals] of this.unresolved) {
      if (this.unresolved.size <= limit) break
      for (const goal of goals) this.untracked.add(goal)
      this.unresolved.delete(key)
    }
  }

  /** Revalidate every basis at the point of reuse, discarding stale versions even if their IDs reappear.
   * @param delivered - Checks the most recent actual dispatch for the same task.
   * @param versions - Current readable versions, excluding revoked sources.
   * @returns Confirmed combinations only, never an authorization for the next request.
   */
  confirm(delivered: (receipt: string) => boolean, versions: ReadonlyMap<string, string>): EvidenceGroup[] {
    const active: EvidenceGroup[] = []
    for (const [key, { group, binding, proposed }] of this.entries) {
      const current = binding.every(row => versions.get(row.id) === row.version)
      if (!current || !binding.every(row => delivered(row.receipt))) {
        this.missing(group)
        if (!current) this.entries.delete(key)
        continue
      }
      this.unresolved.delete(key)
      const actual = binding.map(row => row.id)
      const unchanged = group.members.every(id => versions.get(id) === proposed.get(id))
      if (unchanged) active.push(group)
      else active.push({ ...group, members: actual, required: actual, delivered: actual,
        alternatives: [], secondAlternatives: [], optional: [], ballot: 'keep' })
    }
    return active
  }

  /** Only the confirmed subset may supply the context for a subsequent vote.
   * @param delivered - Membership of the actual native dispatch.
   * @param versions - Readable source versions for this operation.
   * @returns Confirmed groups bound to the actual witnesses, not the unchosen alternatives.
   */
  dispatched(delivered: (receipt: string) => boolean, versions: ReadonlyMap<string, string>): EvidenceGroup[] {
    return this.confirm(delivered, versions).map(group => ({ ...group,
      delivered: this.entries.get(group.identity)?.binding.map(row => row.id) ?? [],
    }))
  }

  /** Isolate destructive version checks from the live task. Group bindings and witness values are immutable.
   * @returns A private copy of the mutable indexes for a single dispatch observation.
   */
  snapshot(): TaskEvidence {
    const copy = new TaskEvidence()
    for (const [key, row] of this.needs) {
      copy.needs.set(key, { ...row, bases: new Map(row.bases), witnesses: new Map(row.witnesses) })
    }
    for (const [key, row] of this.entries) copy.entries.set(key, row)
    for (const [key, goals] of this.unresolved) copy.unresolved.set(key, goals)
    for (const goal of this.untracked) copy.untracked.add(goal)
    return copy
  }

  /** Missing delivery is not a negative fact.
   * @returns Search points with an invalidated or no longer visible basis at the last confirmation.
   */
  gaps(): number[] { return [...new Set([...this.untracked, ...[...this.unresolved.values()].flat()])] }
}
