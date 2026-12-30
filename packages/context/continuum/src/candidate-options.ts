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
