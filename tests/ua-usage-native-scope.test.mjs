import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tempDir } from './scratch.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { createUAPlugin } from '../src/ua-plugin.mjs'

async function fixture(t, duplicate = false) {
  const folder = tempDir(t, 'ua-usage-native-scope')
  const store = createUAStore(join(folder, 'ua-pro.json'))
  await store.initialize()
  const { connection } = await store.saveConnection({ connection: { name: 'Stored connection', baseURL: 'https://native.example.invalid/v1', auth: { mode: 'api-key', key: 'sk-native-fixture' } } })
  const auth = { type: 'api', key: `ua-pro:connection:${connection.id}`, metadata: { uaConnectionId: connection.id } }
  const all = { 'ua-pro#one': auth, ...(duplicate ? { 'ua-pro#two': auth } : {}), 'other-plugin#one': { ...auth, key: 'another-key' } }
  const calls = []
  const account = { id: 'bound', name: 'Same site', siteUrl: 'https://native.example.invalid', enabled: true, checkinEnabled: true,
    unit: 'USD', snapshot: { remaining: 3, used: 1 }, status: {}, checkin: { state: 'already' } }
  const manager = { get: async () => account, refresh: async id => { calls.push(id); return account }, checkin: async id => { calls.push(id); return account } }
  const plugin = await createUAPlugin({ magpie: { option: () => null, options: () => ({}) } }, { uaFile: store.path, profileFile: join(folder, 'profile.json'), accountBindings: { 'ua-pro#one': 'bound' } },
    { uaStore: store, accountManager: manager, readHostAuth: async () => all, startScheduler: () => ({ stop() {} }), fetchImpl: async () => { throw new Error('unsupported key balance') } })
  return { plugin, auth, calls }
}

test('current host without magpie.account can resolve one owned slot for legacy binding options', async t => {
  const f = await fixture(t)
  assert.equal((await f.plugin.auth.usage(async () => f.auth)).balance, '$3.00')
  assert.equal((await f.plugin.auth.checkin(async () => f.auth)).outcome, 'done')
  assert.deepEqual(f.calls, ['bound', 'bound'])
})

test('ambiguous host slots never guess an option binding or query another account', async t => {
  const f = await fixture(t, true)
  assert.equal((await f.plugin.auth.checkin(async () => f.auth)).outcome, 'inactive')
  assert.deepEqual(f.calls, [])
})
