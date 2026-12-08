import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import * as entry from '../index.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { tempDir } from './scratch.mjs'

async function activate(t, connections = []) {
  const folder = tempDir(t, 'ua-provider-exports')
  const options = { uaFile: join(folder, 'ua-pro.json'), profileFile: join(folder, 'profile.json') }
  const store = createUAStore(options.uaFile)
  await store.initialize()
  for (const connection of connections) await store.saveConnection({ connection })
  const providers = [], methods = []
  const config = {}
  for (const [, factory] of Object.entries(entry).filter(([, value]) => typeof value === 'function')) {
    const hooks = await factory({}, options)
    await hooks.config?.(config)
    if (hooks.auth?.provider) {
      providers.push(hooks.auth.provider)
      methods.push(...hooks.auth.methods.map(method => ({ provider: hooks.auth.provider, label: method.label })))
    }
  }
  return { folder, options, providers, methods, config }
}

test('a clean install advertises only UA PRO and its own login methods', async t => {
  const result = await activate(t)
  assert.deepEqual(result.providers, ['ua-pro'])
  assert.deepEqual(Object.keys(result.config.provider), ['ua-pro'])
  assert.ok(result.methods.some(method => method.label === '打开 UA PRO 管理'))
  assert.ok(!result.methods.some(method => /Profile|迁移|旧/.test(method.label)))
})

test('configured independent sites do not register another primary or Claude profile provider', async t => {
  const result = await activate(t, [
    { name: 'Site one', baseURL: 'https://one.example.invalid/v1', independent: true, siteId: 'one', auth: { mode: 'api-key', key: 'sk-fixture-one' } },
    { name: 'Site two', baseURL: 'https://two.example.invalid/v1', independent: true, siteId: 'two', auth: { mode: 'api-key', key: 'sk-fixture-two' } },
  ])
  assert.deepEqual(result.providers.sort(), ['ua-pro', 'ua-pro-one', 'ua-pro-two'])
  assert.equal(result.providers.filter(id => id === 'ua-pro').length, 1)
})

test('loading the public entry does not rewrite profile or account files', async t => {
  const folder = tempDir(t, 'ua-provider-data')
  const profileFile = join(folder, 'profile.json'), accountsFile = join(folder, 'accounts.json')
  const profile = '{"keep":"user-owned-profile"}\n', accounts = '{"keep":"user-owned-accounts"}\n'
  await writeFile(profileFile, profile)
  await writeFile(accountsFile, accounts)
  const hooks = await entry.default({}, { uaFile: join(folder, 'ua-pro.json'), profileFile })
  await hooks.config({})
  assert.equal(await readFile(profileFile, 'utf8'), profile)
  assert.equal(await readFile(accountsFile, 'utf8'), accounts)
})
