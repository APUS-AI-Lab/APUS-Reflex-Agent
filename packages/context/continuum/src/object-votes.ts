/** Stable choice decoding shared by live selection and session replay. */
import { witnessOptions } from './evidence-group.ts'

type Distribution = { readonly type: string; readonly probabilities?: Readonly<Record<string, number>> }

/** Count distinct source or combination ballots, not the individual witness options.
 * @param options - Keys of the flattened choice question.
 * @returns Number of logical objects charged to the recall budget.
 */
export function objectCount(options: readonly string[]): number {
  return new Set(options.map(key => key.split('__')[0])).size
}

/** Decode a single local-choice page. Never transfer a global winner or its confidence to another object.
 * @param answers - The original complete provider distribution, keyed by page name.
 * @returns One locally normalized choice per object, or undefined for any malformed page.
 */
export function objectVotes(answers: Readonly<Record<string, Distribution>>) {
  const [first, extra] = Object.entries(answers)
  if (!first || extra || first[1].type !== 'choice' || !first[1].probabilities) return undefined
  const fine = first[0].startsWith('fine_')
  const prefix = fine ? 'fine_' : 'groups_'
  const entries = Object.entries(first[1].probabilities)
  if (entries.length < 3 || entries.length > 255) return undefined
  const objects = new Map<string, Map<string, number>>()
  let total = 0
  for (const [option, probability] of entries) {
    const pieces = option.split('__')
    const [id, label] = pieces
    if (!id || !label || pieces.length !== 2 || !(probability > 0 && probability <= 1)) return undefined
    if (fine ? !/^m\d+$/u.test(id) : !/^joint_[mv]\d+(?:_[mv]\d+)+$/u.test(id)) return undefined
    const group = objects.get(id) ?? new Map<string, number>()
    group.set(label, probability)
    objects.set(id, group)
    total += probability
  }
  if (Math.abs(total - 1) > 0.001 || !first[0].startsWith(prefix) || !objects.has(first[0].slice(prefix.length))) return undefined
  const votes = new Map<string, { type: 'choice'; choice: string; confidence: number; probabilities: Record<string, number> }>()
  for (const [id, distribution] of objects) {
    const members = id.split('_').slice(1)
    if (!fine && (members.length > 16 || new Set(members).size !== members.length)) return undefined
    const labels = fine ? ['keep', 'drop', 'exclude'] : ['keep', ...witnessOptions(members.length), 'drop', 'uncertain']
    if (labels.length !== distribution.size || labels.some(key => !distribution.has(key))) return undefined
    const mass = [...distribution.values()].reduce((sum, value) => sum + value, 0)
    const probabilities = Object.fromEntries([...distribution].map(([key, value]) => [key, value / mass]))
    let choice: string
    if (fine) {
      const keep = probabilities.keep ?? 0
      const drop = probabilities.drop ?? 0
      const exclude = probabilities.exclude ?? 0
      choice = keep >= 0.45 && keep >= Math.max(drop, exclude) + 0.05 ? 'keep'
        : exclude >= 0.85 && exclude >= Math.max(keep, drop) + 0.4 ? 'exclude' : 'drop'
    } else {
      // A specific witness form must command a local majority. Summing all forms rewards large groups.
      choice = labels.find(key => (probabilities[key] ?? 0) > 0.5) ?? 'uncertain'
    }
    votes.set(id, { type: 'choice', choice, confidence: probabilities[choice] ?? 0, probabilities })
  }
  return votes
}
