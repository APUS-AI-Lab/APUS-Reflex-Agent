/** Load and validate deployment-owned L1 classification snapshots. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

/** One stable L1 label and the description used in Jev questions. */
export interface ContinuumMemoryTag {
  /** Stable category identifier stored on memory records. */
  readonly id: string
  /** Category name shown in classification questions. */
  readonly label: string
  /** Defines what belongs in the category for Jev. */
  readonly description: string
  /** Use a bounded excerpt of form controls and values when classifying interface observations. */
  readonly evidenceFocus?: 'interface-properties'
}

/** Identity of the exact classification input used for a judgment. */
export interface TaxonomyIdentity {
  readonly version: string
  readonly sha256: string
}

/** Which evidence a write-side classifier may retain for a category. */
export type TaxonomyEvidencePolicy = 'user-facts' | 'user-and-task'

/** Validated classification snapshot in configured question order. */
export interface TaxonomySnapshot extends TaxonomyIdentity {
  readonly tags: readonly ContinuumMemoryTag[]
  readonly evidencePolicy: TaxonomyEvidencePolicy
  /** Configured active parent IDs, keyed by child ID. */
  readonly parentIds: Readonly<Record<string, string>>
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/** Open an L1 configuration file; reject ambiguous IDs, paths and parent relations.
 * @param path - deployment-controlled file path or packaged resource URL.
 * @returns An immutable snapshot of the enabled tags.
 */
export function loadTaxonomy(path: string | URL): TaxonomySnapshot {
  const bytes = readFileSync(path)
  const invalid = (reason: string): never => { throw new TypeError(`Invalid L1 taxonomy (${String(path)}): ${reason}`) }
  const value: unknown = JSON.parse(bytes.toString('utf8'))
  if (!object(value) || value.schemaVersion !== 1 || !text(value.taxonomyVersion) || !object(value.source)
    || !Array.isArray(value.nodes) || !Array.isArray(value.activeTagIds)) {
    return invalid('expected schema version 1, taxonomyVersion, source, nodes and activeTagIds')
  }
  const evidencePolicy = value.evidencePolicy === undefined ? 'user-facts' : value.evidencePolicy
  if (evidencePolicy !== 'user-facts' && evidencePolicy !== 'user-and-task') return invalid('unknown write evidence policy')
  const tags = new Map<string, { tag: ContinuumMemoryTag; path: readonly string[]; parentId?: string }>()
  const paths = new Set<string>()
  for (const node of value.nodes) {
    if (!object(node) || !text(node.id) || !text(node.label) || !text(node.description)
      || !Array.isArray(node.path) || node.path.length === 0 || !node.path.every(text)
      || (node.parentId !== undefined && !text(node.parentId))
      || (node.evidenceFocus !== undefined && node.evidenceFocus !== 'interface-properties')) return invalid('invalid category node')
    const pathKey = JSON.stringify(node.path)
    if (tags.has(node.id) || paths.has(pathKey)) return invalid(`duplicate category ${node.id} or path`)
    paths.add(pathKey)
    tags.set(node.id, { tag: Object.freeze({ id: node.id, label: node.label, description: node.description,
      ...(node.evidenceFocus === undefined ? {} : { evidenceFocus: node.evidenceFocus }) }), path: node.path,
    ...(node.parentId === undefined ? {} : { parentId: node.parentId }) })
  }
  for (const { tag, path: parts, parentId } of tags.values()) {
    if (parentId === undefined) {
      if (parts.length !== 1) return invalid(`${tag.id} needs a parent`)
    } else {
      const parent = tags.get(parentId)
      if (parent === undefined || parent.path.length !== parts.length - 1
        || !parent.path.every((item, index) => item === parts[index])) return invalid(`${tag.id} has an invalid parent`)
    }
  }
  const enabled: ContinuumMemoryTag[] = []
  const selected = new Set<string>()
  for (const id of value.activeTagIds) {
    if (!text(id) || selected.has(id)) return invalid('invalid or duplicate active tag')
    const entry = tags.get(id)
    if (entry === undefined) return invalid(`unknown active tag ${id}`)
    selected.add(id)
    enabled.push(entry.tag)
  }
  if (enabled.length === 0) return invalid('at least one category must be enabled')
  const parentIds = Object.freeze(Object.fromEntries(enabled.flatMap(({ id }) => {
    const parent = tags.get(id)?.parentId
    return parent !== undefined && selected.has(parent) ? [[id, parent]] : []
  })))
  return Object.freeze({ version: value.taxonomyVersion, sha256: createHash('sha256').update(bytes).digest('hex'),
    tags: Object.freeze(enabled), evidencePolicy, parentIds })
}

/** Packaged legacy taxonomy with the original eight personal-agent categories, loaded at module initialization. */
export const legacyTaxonomy = loadTaxonomy(new URL('../config/l1-memory-tags-legacy.json', import.meta.url))
/** URL of the packaged default L1 taxonomy file, loaded on demand when the bundled taxonomy is selected. */
export const bundledTaxonomy = new URL('../config/l1-memory-tags.json', import.meta.url)
