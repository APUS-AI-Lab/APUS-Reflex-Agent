import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, rmSync, appendFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'

const root = fileURLToPath(new URL('../../', import.meta.url))
const web = 'packages/bundle/web-app'
const pins = { 'dsh-code-ui': '1.6.7-folder.1', 'dsh-remote': '2.6.0' }
const read = file => readFileSync(join(root, file), 'utf8')

test('the Web bundle declares both pinned plugins without extending the base or SDK bundles', () => {
  for (const [id, version] of Object.entries(pins)) {
    assert.equal(JSON.parse(read(`${web}/package.json`)).dependencies[id], 'workspace:*', id)
    const manifest = JSON.parse(read(`deploy/third-party/${id}/package.json`))
    assert.equal(manifest.version, version)
    assert.equal(manifest.dsh.client.platform, 'web')
    assert.ok(manifest.exports['./client'])
    for (const bundle of ['base', 'headless', 'sdk-app', 'sdk-minimal']) {
      assert.equal(JSON.parse(read(`packages/bundle/${bundle}/package.json`)).dependencies[id], undefined)
    }
  }
})

test('installation rejects omitted or modified clients, a replaced fork and duplicate Web entries', t => {
  const tree = mkdtempSync(join(tmpdir(), 'apus-web-plugins-'))
  t.after(() => rmSync(tree, { recursive: true, force: true }))
  for (const file of ['deploy/third-party', `${web}/package.json`, `${web}/cordis.patch.yml`, 'scripts/verify-preinstalled-web-plugins.mjs']) {
    cpSync(join(root, file), join(tree, file), { recursive: true, filter: path => !path.endsWith('node_modules') })
  }
  const verify = () => execFileSync(process.execPath, ['scripts/verify-preinstalled-web-plugins.mjs'], { cwd: tree, stdio: 'pipe' })
  verify()
  for (const id of Object.keys(pins)) {
    const file = join(tree, `deploy/third-party/${id}/lib/client.js`)
    const original = readFileSync(file)
    rmSync(file)
    assert.throws(verify, new RegExp(id))
    writeFileSync(file, original)
    appendFileSync(file, '\n// modified\n')
    assert.throws(verify, new RegExp(id))
    writeFileSync(file, original)
    const manifest = join(dirname(dirname(file)), 'package.json')
    const metadata = readFileSync(manifest)
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(metadata), repository: 'another fork' }))
    assert.throws(verify, new RegExp(id))
    writeFileSync(manifest, metadata)
  }
  appendFileSync(join(tree, web, 'cordis.patch.yml'), '\n- insert:\n    - id: dsh-remote\n      name: dsh-remote\n')
  assert.throws(verify, /dsh-remote/)
})
