import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from './harness.mjs'

const root = new URL('../', import.meta.url)

test('package carries the bundled SVG as an offline Magpie host icon', async () => {
  const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))
  const svg = await readFile(new URL('assets/icon.svg', root), 'utf8')
  assert.match(pkg.magpie.icon ?? '', /^data:image\/svg\+xml;base64,/)
  assert.equal(Buffer.from(pkg.magpie.icon.split(',')[1], 'base64').toString('utf8'), svg)
  assert.ok(pkg.files.includes('assets'))
  assert.ok(pkg.magpie.icon.length < 1024 * 1024)
})

test('package links to the confirmed public GitHub repository and issues', async () => {
  const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))
  assert.deepEqual(pkg.repository, { type: 'git', url: 'https://github.com/1466109846/ua-pro.git' })
  assert.equal(pkg.homepage, 'https://github.com/1466109846/ua-pro#readme')
  assert.equal(pkg.bugs.url, 'https://github.com/1466109846/ua-pro/issues')
})
