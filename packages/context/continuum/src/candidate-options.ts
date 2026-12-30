/** A batch records the original choice distributions, never fabricated per-row provider answers. */
type Column = { readonly type: string; readonly probabilities?: Readonly<Record<string, number>> }

/** Read a positive/negative pair from one distribution, cancelling its shared normalization factor.
 * @param answer - One settled choice distribution.
 * @param key - Candidate identifier within the batch.
 * @returns Relative support, or undefined for an incomplete or unusable pair.
 */
export function optionSupport(answer: Column | undefined, key: string): number | undefined {
  if (answer?.type !== 'choice') return undefined
  const yes = answer.probabilities?.[`${key}_yes`]
  const no = answer.probabilities?.[`${key}_no`]
  if (yes === undefined || no === undefined || !(yes > 0 && yes <= 1 && no > 0 && no <= 1)) return undefined
  return yes / (yes + no)
}

/** Decode only complete candidate columns. Contradictory or weak signals cannot certify a keep or a veto.
 * @param answers - One page of original provider answers, in request order.
 * @param minimum - Required affirmative support for a keep or exclusion.
 * @returns Per-candidate votes, or undefined for an incomplete page.
 */
export function candidateOptionVotes(answers: Readonly<Record<string, Column>>, minimum: number) {
  const names = Object.keys(answers)
  const match = /^(columns_(v2_)?(m\d+))_keep$/u.exec(names[0] ?? '')
  const prefix = match?.[3]
  if (!prefix || (names.length !== 2 && (names.length !== 3 || match[2]))) return undefined
  const [keep, drop, exclude] = ['keep', 'drop', 'exclude'].map(name => answers[`${match[1]}_${name}`])
  if (!keep || !drop || (names.length === 3 && !exclude)) return undefined
  const options = Object.keys(keep.probabilities ?? {})
  if (!options.length || options.length % 2 || options[0] !== `${prefix}_yes`
    || Object.values(answers).some(answer => Object.keys(answer.probabilities ?? {}).length !== options.length)) return undefined
  const votes = new Map<string, { type: 'choice'; choice: string; confidence: number }>()
  for (const name of options) {
    const key = /^(m\d+)_yes$/u.exec(name)?.[1]
    if (!key) continue
    const k = optionSupport(keep, key)
    const d = optionSupport(drop, key)
    const e = exclude ? optionSupport(exclude, key) : 0
    if (k === undefined || d === undefined || e === undefined) return undefined
    // For two-label v2 ballots, the odds in favour of keeping must also beat the opposing odds.
    const advantage = !match[2] || k * (1 - d) * (1 - minimum) >= d * (1 - k) * minimum
    const choice = e >= minimum && e > 0.5 && k < 0.5 && d < 0.5 ? 'exclude'
      : k >= minimum && k > 0.5 && k > d && advantage && e < 0.5 ? 'keep' : 'drop'
    votes.set(key, { type: 'choice', choice, confidence: choice === 'keep' ? k : choice === 'exclude' ? e : d })
  }
  return votes.size * 2 === options.length ? votes : undefined
}

function median(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b)
  const lower = sorted[Math.floor((values.length - 1) / 2)]
  const upper = sorted[Math.floor(values.length / 2)]
  if (lower === undefined || upper === undefined) throw new RangeError('Empty ranking distribution')
  return (lower + upper) / 2
}

// These coefficients are part of the rank3 receipt format. Replay must not consult live thresholds.
function support(k: number, d: number, e: number) {
  const max = Math.max(k, d, e)
  const total = Math.exp(k - max) + Math.exp(d - max) + Math.exp(e - max)
  const keep = Math.exp(k - max) / total
  const drop = Math.exp(d - max) / total
  const exclude = Math.exp(e - max) / total
  return { keep, drop, exclude, margin: Math.abs(keep - Math.max(drop, exclude)),
    positive: keep >= 0.45 && keep >= Math.max(drop, exclude) + 0.05,
    negative: exclude >= 0.85 && exclude >= Math.max(keep, drop) + 0.4 }
}

/** Decode a complete rank3 page by option identity. A batch has one vote per source, not one per question.
 * @param answers - Three original choice distributions with a shared candidate interval.
 * @returns Stable row votes and optional review priorities, or undefined for malformed evidence.
 */
export function rankPageVotes(answers: Readonly<Record<string, Column>>) {
  const names = Object.keys(answers)
  const first = names.find(name => name.endsWith('_keep'))
  const start = /^rank3_m(\d+)_keep$/u.exec(first ?? '')?.[1]
  if (!first || start === undefined || names.length !== 3) return undefined
  const count = Object.keys(answers[first]?.probabilities ?? {}).length
  if (count < 3 || count > 255 || !Number.isSafeInteger(Number(start) + count)) return undefined
  const keys = Array.from({ length: count }, (_, i) => `m${Number(start) + i}`)
  const columns: { raw: number[]; mixed: number[] }[] = []
  for (const kind of ['keep', 'drop', 'exclude']) {
    const answer = answers[`rank3_m${start}_${kind}`]
    const probs = answer?.probabilities
    if (answer?.type !== 'choice' || !probs || Object.keys(probs).length !== count) return undefined
    const values = keys.map(key => probs[key] ?? 0)
    if (!values.every(p => p > 0 && p <= 1) || Math.abs(values.reduce((a, b) => a + b, 0) - 1) > 0.001) return undefined
    const raw = values.map(p => Math.log(count * p))
    const mid = median(raw)
    const scale = Math.max(0.25, 1.4826 * median(raw.map(x => Math.abs(x - mid))))
    columns.push({ raw, mixed: raw.map(x => (x + (x - mid) / scale) / 2) })
  }
  return new Map(keys.map((key, i) => {
    const score = (field: 'raw' | 'mixed') => {
      const [k, d, e] = columns.map(column => column[field][i])
      if (k === undefined || d === undefined || e === undefined) throw new RangeError('Incomplete ranking distribution')
      return support(k, d, e)
    }
    const a = score('raw')
    const b = score('mixed')
    const choice = a.positive || b.positive ? 'keep' : a.negative && b.negative ? 'exclude' : 'drop'
    const margin = Math.min(a.margin, b.margin)
    const confidence = choice === 'keep' ? Math.max(a.keep, b.keep) : choice === 'exclude'
      ? Math.min(a.exclude, b.exclude) : Math.max(a.drop, b.drop)
    const review = choice === 'drop' && Math.max(a.keep, b.keep) >= 0.2 && margin <= 0.25
    return [key, { type: 'choice' as const, choice, confidence, review, margin, contribution: Math.max(a.keep, b.keep) }] as const
  }))
}
