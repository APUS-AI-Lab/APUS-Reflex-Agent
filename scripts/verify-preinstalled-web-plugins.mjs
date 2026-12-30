/** Check the offline Web plugins before the workspace installer links their dependencies. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const read = path => readFileSync(join(root, path), 'utf8')
const web = 'packages/bundle/web-app'
const manifest = JSON.parse(read(`${web}/package.json`))
const patch = read(`${web}/cordis.patch.yml`)
const locks = JSON.parse(read('deploy/third-party/plugins.lock.json'))

/** Hash exact runtime paths and contents, excluding only the installer's own links. */
function digest(dir) {
  const files = []
  function walk(path) {
    const target = join(dir, path)
    const stat = lstatSync(target)
    if (stat.isFile()) {
      files.push([path, createHash('sha256').update(readFileSync(target)).digest('hex')])
      return
    }
    assert.ok(stat.isDirectory(), `${target}: only directories and regular files are allowed`)
    for (const child of readdirSync(target).sort()) {
      if (!path && child === 'node_modules') continue
      walk(path ? `${path}/${child}` : child)
    }
  }
  walk('')
  return createHash('sha256').update(JSON.stringify(files)).digest('hex')
}

for (const name of ['dsh-code-ui', 'dsh-remote']) {
  const lock = locks[name]
  const dir = `deploy/third-party/${name}`
  assert.equal(manifest.dependencies[name], 'workspace:*', name)
  for (const key of ['id', 'name']) {
    const matches = patch.match(new RegExp(`^\\s*(?:-\\s*)?${key}:\\s*['\"]?${name}['\"]?\\s*(?:#.*)?$`, 'gm'))
    assert.equal(matches?.length, 1, `${name}: expected exactly one Web ${key}`)
  }
  const pkg = JSON.parse(read(`${dir}/package.json`))
  assert.equal(pkg.repository.url, `git+${lock.repository}.git`, name)
  assert.equal(pkg.version, lock.version, name)
  assert.equal(pkg.name, name)
  assert.equal(pkg.license, 'MIT', name)
  assert.equal(digest(join(root, dir)), lock.sha256, `${name}: installed files differ from the reviewed snapshot`)
}
