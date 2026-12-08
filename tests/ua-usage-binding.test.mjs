import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tempDir } from './scratch.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { createUAPlugin } from '../src/ua-plugin.mjs'

async function fixture(t, { siteId = '', slot = 'ua-pro#local' } = {}) {
  const folder = tempDir(t, 'ua-usage-binding')
  const store = createUAStore(join(folder, 'ua-pro.json'))
  await store.initialize()
  const saved = await store.saveConnection({ connection: { name: 'Configured site', baseURL: 'https://configured.example.invalid/v1',
    independent: Boolean(siteId), siteId, models: ['fixture-model'], auth: { source: 'stored', mode: 'api-key', key: 'sk-fixture-model' } } })
  const calls = []
  const account = { id: 'site-account', name: 'Configured account', siteUrl: 'https://configured.example.invalid', userId: '7', enabled: true,
    checkinEnabled: true, unit: 'USD', schedule: { enabled: true, time: '09:30', timeZone: 'Asia/Shanghai' },
    snapshot: { remaining: 8.25, used: 1.75 }, status: { stale: false }, checkin: { state: 'success', reward: 0.5 } }
  const accountManager = {
    get: async id => { calls.push(['get', id]); if (id !== account.id) throw new Error('missing'); return structuredClone(account) },
    refresh: async id => { calls.push(['refresh', id]); return structuredClone(account) },
    checkin: async id => { calls.push(['checkin', id]); return structuredClone(account) },
  }
  const auth = { type: 'api', key: `ua-pro:connection:${saved.connection.id}`, metadata: { uaConnectionId: saved.connection.id } }
  const plugin = await createUAPlugin({ magpie: { account: provider => { calls.push(['scope', provider]); return slot } } },
    { uaFile: store.path, profileFile: join(folder, 'profile.json'), accountBindings: { [slot]: account.id } },
    { uaStore: store, accountManager, startScheduler: () => ({ stop() {} }), fetchImpl: async () => { throw new Error('unexpected network') } }, siteId)
  return { store, plugin, calls, account, auth, saved }
}

test('UA PRO usage resolves accountBindings against its own current host slot', async t => {
  const f = await fixture(t)
  const usage = await f.plugin.auth.usage(async () => f.auth)
  assert.equal(usage.balance, '$8.25')
  assert.equal(usage.signIn, 'kept')
  assert.ok(f.calls.some(([action, provider]) => action === 'scope' && provider === 'ua-pro'))
  assert.ok(f.calls.some(([action, id]) => action === 'refresh' && id === 'site-account'))
})

test('independent UA PRO site usage and checkin use the site account, not the legacy provider scope', async t => {
  const f = await fixture(t, { siteId: 'separate', slot: 'ua-pro-separate#two' })
  assert.equal((await f.plugin.auth.usage(async () => f.auth)).balance, '$8.25')
  assert.equal((await f.plugin.auth.checkin(async () => f.auth)).outcome, 'claimed')
  assert.ok(f.calls.some(([action, provider]) => action === 'scope' && provider === 'ua-pro-separate'))
  assert.ok(!f.calls.some(([action, provider]) => action === 'scope' && provider === 'claude-code-ua'))
  assert.deepEqual(f.calls.filter(([action]) => action === 'checkin'), [['checkin', 'site-account']])
})

test('connection-level site account binding survives reload, without changing the model key or template', async t => {
  const f = await fixture(t)
  const before = await f.store.snapshot({ secrets: true })
  await f.store.saveConnection({ connection: { ...f.saved.connection, newApiAccountId: 'site-account' }, expectedRevision: f.saved.connection.revision })
  const after = await createUAStore(f.store.path).snapshot({ secrets: true })
  assert.equal(after.connections[0].newApiAccountId, 'site-account')
  assert.equal(after.connections[0].auth.key, before.connections[0].auth.key)
  assert.deepEqual(after.connections[0].binding, before.connections[0].binding)
})

test('explicit host binding is not silently replaced by a connection binding', async t => {
  const f = await fixture(t)
  await f.store.saveConnection({ connection: { ...f.saved.connection, newApiAccountId: 'site-account' }, expectedRevision: f.saved.connection.revision })
  const result = await f.plugin.auth.checkin(async () => ({ ...f.auth, metadata: { ...f.auth.metadata, newApiAccountId: '' } }))
  assert.equal(result.outcome, 'inactive')
  assert.equal(f.calls.filter(([action]) => action === 'checkin').length, 0)
})

test('usage uses the host-supported balance schema and leaves checkin state to the host hook', async t => {
  const f = await fixture(t)
  const usage = await f.plugin.auth.usage(async () => ({ ...f.auth, metadata: { ...f.auth.metadata, newApiAccountId: 'site-account' } }))
  assert.equal(usage.balance, '$8.25')
  assert.equal(usage.windows[0].amount, 1.75)
  assert.equal(usage.windows[0].limit, 10)
  assert.equal(usage.windows[0].used, 17.5)
  assert.equal(usage.windows[0].balance, undefined)
  assert.equal(usage.checkin, undefined)
  const result = await f.plugin.auth.checkin(async () => ({ ...f.auth, metadata: { ...f.auth.metadata, newApiAccountId: 'site-account' } }))
  assert.equal(result.outcome, 'claimed')
  assert.equal(result.credit, 0.5)
})

test('removed or disabled connections never operate their old binding', async t => {
  const f = await fixture(t)
  await f.store.removeConnection({ id: f.saved.connection.id, expectedRevision: f.saved.connection.revision })
  const auth = { ...f.auth, metadata: { ...f.auth.metadata, newApiAccountId: 'site-account' } }
  assert.equal((await f.plugin.auth.checkin(async () => auth)).outcome, 'failed')
  assert.equal((await f.plugin.auth.usage(async () => auth)).balance, undefined)
  assert.equal(f.calls.filter(([action]) => ['refresh', 'checkin'].includes(action)).length, 0)
})

test('metadata binding to a different site fails closed without querying that account', async t => {
  const f = await fixture(t)
  await f.store.saveConnection({ connection: { ...f.saved.connection, baseURL: 'https://other.example.invalid/v1', auth: { mode: 'api-key', key: 'sk-new-site' } }, expectedRevision: f.saved.connection.revision })
  const auth = { ...f.auth, metadata: { ...f.auth.metadata, newApiAccountId: 'site-account' } }
  assert.equal((await f.plugin.auth.checkin(async () => auth)).outcome, 'failed')
  assert.equal((await f.plugin.auth.usage(async () => auth)).balance, undefined)
  assert.equal(f.calls.filter(([action]) => ['refresh', 'checkin'].includes(action)).length, 0)
})
