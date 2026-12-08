import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdir, readFile, writeFile, lstat, readdir, symlink } from 'node:fs/promises'
import * as plugin from '../src/ua-plugin.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { createAccountManager } from '../src/accounts.mjs'
import { tempDir } from './scratch.mjs'

async function fixture(t) {
  const root = tempDir(t, 'host-storage-upgrade')
  const directory = join(root, 'host-settings')
  const previous = join(root, 'package-runtime')
  await mkdir(directory)
  await mkdir(previous)
  const store = createUAStore(join(previous, 'ua-pro.json'))
  await store.initialize()
  const manager = createAccountManager({ path: join(previous, 'accounts.json') })
  const account = await manager.save({ name: 'Saved Cookie', siteUrl: 'https://storage.example.invalid', userId: '7', authMode: 'cookie', cookie: 'session=storage-cookie-fixture' })
  const baseline = (await store.snapshot()).templates.find(item => item.id === 'builtin.claude-code')
  const template = await store.saveTemplate({ template: { ...baseline, id: 'custom.storage-fixture', kind: 'custom', name: 'Saved template' } })
  await store.saveConnection({ connection: { name: 'Saved connection', baseURL: account.siteUrl, auth: { mode: 'api-key', key: 'sk-storage-fixture' }, newApiAccountId: account.id,
    binding: { mode: 'template', id: template.template.id, revision: template.template.revision } } })
  await writeFile(join(previous, 'ua-pro.json.models.json'), '{"fixture":"preserved"}\n')
  const claims = join(previous, 'schedule-claims')
  await mkdir(claims)
  await writeFile(join(claims, `2026-11-13-${'a'.repeat(64)}.json`), '{"date":"2026-11-13"}\n')
  await writeFile(join(claims, `${'a'.repeat(64)}.last.json`), '{"date":"2026-11-13"}\n')
  await writeFile(join(claims, `${'a'.repeat(64)}.lock`), 'do-not-copy-lock')
  return { root, directory, previous, store, account, path: join(directory, 'ua-pro', 'ua-pro.json') }
}

async function prepare(f, options = {}) {
  assert.equal(typeof plugin.prepareUAStorage, 'function', 'the host must prepare its stable storage before seeding templates')
  return plugin.prepareUAStorage({ input: { directory: f.directory, magpie: {} }, env: {}, legacyDirectory: f.previous, ...options })
}

test('first upgrade copies the complete saved connection, Cookie, templates, catalog and schedule records without modifying the old files', async t => {
  const f = await fixture(t)
  const before = await readFile(f.store.path, 'utf8')
  const result = await prepare(f)
  assert.equal(result.path, f.path)
  assert.equal(result.imported, true)
  assert.equal(await readFile(f.path, 'utf8'), before)
  assert.equal(await readFile(f.store.path, 'utf8'), before)
  assert.deepEqual(await createUAStore(f.path).snapshot({ secrets: true }), await f.store.snapshot({ secrets: true }))
  const account = await createAccountManager({ path: join(f.directory, 'ua-pro', 'accounts.json') }).get(f.account.id)
  assert.equal(account.secrets.cookie, true)
  assert.equal(await readFile(join(f.directory, 'ua-pro', 'ua-pro.json.models.json'), 'utf8'), '{"fixture":"preserved"}\n')
  assert.equal((await readdir(join(f.directory, 'ua-pro', 'schedule-claims'))).length, 2)
  assert.ok(!JSON.stringify(result).includes('storage-cookie-fixture'))
})

test('repeated initialization and a replaced installation directory never replace saved stable data', async t => {
  const f = await fixture(t)
  await prepare(f)
  const stable = createUAStore(f.path)
  const saved = (await stable.snapshot()).connections[0]
  await stable.saveConnection({ connection: { ...saved, name: 'Edited after upgrade' }, expectedRevision: saved.revision })
  const before = await readFile(f.path, 'utf8')
  const replacement = join(f.root, 'new-package-runtime')
  await mkdir(replacement)
  await writeFile(join(replacement, 'ua-pro.json'), '{"invalid":"new package must not overwrite durable data"}')
  const result = await prepare(f, { legacyDirectory: replacement })
  assert.equal(result.imported, false)
  assert.equal(await readFile(f.path, 'utf8'), before)
})

test('explicit state paths never read or import data from another installation', async t => {
  const f = await fixture(t)
  const explicit = join(f.root, 'explicit', 'ua-pro.json')
  const result = await prepare(f, { options: { uaFile: explicit } })
  assert.equal(result.path, explicit)
  assert.equal(result.imported, false)
  await assert.rejects(lstat(explicit), error => error.code === 'ENOENT')
  await assert.rejects(lstat(f.path), error => error.code === 'ENOENT')
})

test('a missing old package starts in the stable directory without claiming lost data was recovered', async t => {
  const f = await fixture(t)
  const result = await prepare(f, { legacyDirectory: join(f.root, 'already-removed-package') })
  assert.equal(result.path, f.path)
  assert.equal(result.imported, false)
  await assert.rejects(lstat(f.path), error => error.code === 'ENOENT')
})

test('invalid old state is not replaced by a fresh empty configuration', async t => {
  const f = await fixture(t)
  await writeFile(f.store.path, '{broken old state')
  await assert.rejects(prepare(f), /旧配置|状态文件/)
  await assert.rejects(lstat(f.path), error => error.code === 'ENOENT')
  assert.equal(await readFile(f.store.path, 'utf8'), '{broken old state')
})

test('a partially occupied destination is not merged with a different account database', async t => {
  const f = await fixture(t)
  await mkdir(join(f.directory, 'ua-pro'))
  const accounts = join(f.directory, 'ua-pro', 'accounts.json')
  await writeFile(accounts, 'do-not-overwrite-existing-account-data')
  await assert.rejects(prepare(f), /目标|已有|目录/)
  assert.equal(await readFile(accounts, 'utf8'), 'do-not-overwrite-existing-account-data')
  await assert.rejects(lstat(f.path), error => error.code === 'ENOENT')
})

test('old state through a junction is not imported and its external target is not touched', async t => {
  const f = await fixture(t)
  const link = join(f.root, 'linked-runtime')
  await symlink(f.previous, link, 'junction')
  const before = await readFile(f.store.path, 'utf8')
  await assert.rejects(prepare(f, { legacyDirectory: link }), /符号链接|目录/)
  assert.equal(await readFile(f.store.path, 'utf8'), before)
  await assert.rejects(lstat(f.path), error => error.code === 'ENOENT')
})
