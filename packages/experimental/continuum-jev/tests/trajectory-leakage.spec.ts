import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { scanL1LabelLeakage } from '../src/trajectory-leakage.ts'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

it('rejects every label field at every hierarchy level, including across chunk boundaries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'l1-leakage-'))
  roots.push(root)
  const config = join(root, 'config')
  const trajectories = join(root, 'trajectories')
  await mkdir(config)
  await mkdir(trajectories)
  const nodes = [
    { id: 'parent-id', label: 'Parent Label', description: 'parent description', path: ['Parent Path'] },
    { id: 'child-id', label: 'Child Label', description: 'child description', path: ['Parent Path', 'Child Path'], parentId: 'parent-id' },
  ]
  await writeFile(join(config, 'tags.json'), JSON.stringify({
    schemaVersion: 1, taxonomyVersion: 'fixture-1', source: { name: 'fixture' }, nodes, activeTagIds: ['parent-id'],
  }))
  const text = nodes.flatMap(node => [node.id, node.label, node.description, ...node.path]).join(' | ')
  await writeFile(join(trajectories, 'case.json'), JSON.stringify({ turns: [{ content: text }] }))

  const report = await scanL1LabelLeakage(config, [trajectories], 8)
  expect(report.fileCount).toBe(1)
  expect(report.literalCount).toBe(8)
  expect(new Set(report.hits.map(hit => `${hit.tagId}:${hit.field}`))).toEqual(new Set([
    'parent-id:id', 'parent-id:label', 'parent-id:description', 'parent-id:path',
    'child-id:id', 'child-id:label', 'child-id:description', 'child-id:path',
  ]))

  await writeFile(join(trajectories, 'case.json'), JSON.stringify({ turns: [{ content: 'unrelated trajectory text' }] }))
  expect(await scanL1LabelLeakage(config, [trajectories], 8)).toMatchObject({ hits: [] })
})
