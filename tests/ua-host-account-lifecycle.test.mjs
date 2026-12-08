import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createUAPlugin, uaStorePath } from '../src/ua-plugin.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { tempDir } from './scratch.mjs'

async function fixture(t, { native = false, authWrite, authRemove } = {}) {
  const root = tempDir(t, 'host-account-lifecycle')
  const store = createUAStore(join(root, 'ua-pro.json'))
  await store.initialize()
  const auths = {}, writes = [], calls = []
  let service
  const account = { id: 'site-account', name: 'Cookie account', siteUrl: 'https://host-site.example.invalid', userId: '7', enabled: true,
    checkinEnabled: true, unit: 'USD', snapshot: { remaining: 8.25, used: 1.75 }, status: { stale: false }, checkin: { state: 'already' } }
  const manager = {
    get: async id => { assert.equal(id, account.id); return structuredClone(account) },
    refresh: async id => { calls.push(['refresh', id]); return structuredClone(account) },
    checkin: async id => { calls.push(['checkin', id]); return structuredClone(account) },
    list: async () => ({ accounts: [structuredClone(account)] }),
  }
  if (native) auths['ua-pro#native'] = { type: 'api', key: 'sk-native-fixture', accountId: 'Host account', metadata: { baseURL: account.siteUrl, newApiAccountId: '', note: 'preserve' } }
  const nativeAuth = structuredClone(auths['ua-pro#native'])
  const dependencies = {
    uaStore: store, accountManager: manager, readHostAuth: async () => auths, startScheduler: () => {},
    startSetup: async options => { service = options.uaService; return { url: 'http://127.0.0.1:12345/session/', finished: Promise.resolve({ status: 'cancelled' }), close: async () => {} } },
    fetchImpl: async url => { calls.push(['network', new URL(url).pathname]); return Response.json({ code: true, data: {} }) },
  }
  const hooks = await createUAPlugin({ directory: root, magpie: {}, client: { auth: { set: async ({ path, body }) => {
    writes.push({ account: path.id, body: structuredClone(body) })
    if (authWrite) authWrite(auths, path, body)
    else auths[path.id] = structuredClone(body)
    return { data: true }
  }, remove: async ({ path }) => {
    calls.push(['remove', path.id])
    if (authRemove) authRemove(auths, path)
    else delete auths[path.id]
    return { data: true }
  } } } }, { uaFile: store.path, profileFile: join(root, 'profile.json') }, dependencies)
  await hooks.auth.methods[1].authorize()
  return { root, store, auths, nativeAuth, writes, calls, account, hooks, get service() { return service } }
}

const connection = { name: 'Web UI account', baseURL: 'https://host-site.example.invalid/v1', models: ['gpt-fixture'], auth: { source: 'stored', mode: 'api-key', key: 'sk-stored-fixture' } }

test('default host storage uses the stable host directory rather than the replaceable package directory', t => {
  const directory = tempDir(t, 'host-stable-storage')
  assert.equal(uaStorePath({}, {}, { directory, magpie: {} }), join(directory, 'ua-pro', 'ua-pro.json'))
  assert.equal(uaStorePath({ uaFile: join(directory, 'explicit.json') }, {}, { directory, magpie: {} }), join(directory, 'explicit.json'))
  assert.equal(uaStorePath({}, { UA_PRO_FILE: join(directory, 'environment.json') }, { directory, magpie: {} }), join(directory, 'environment.json'))
})

test('a registration no-op cannot make the primary provider disappear during host initialization', async t => {
  const f = await fixture(t, { authWrite: () => {} })
  await f.store.saveConnection({ connection })
  const config = {}
  await f.hooks.config(config)
  assert.equal(config.provider['ua-pro'].name, 'UA PRO')
  assert.equal((await f.service.state()).runtime.connections[0].status, 'unregistered')
})

test('one conflicting host account does not prevent the provider and other configured accounts from loading', async t => {
  const f = await fixture(t)
  const first = await f.service.execute('connections/save', { connection })
  const slot = Object.keys(f.auths)[0]
  f.auths[slot] = { type: 'api', key: 'sk-unrelated-fixture', accountId: 'Unrelated owner' }
  const second = await f.store.saveConnection({ connection: { ...connection, name: 'Second saved account', auth: { ...connection.auth, key: 'sk-second-fixture' } } })
  const config = {}
  await f.hooks.config(config)
  assert.equal(config.provider['ua-pro'].name, 'UA PRO')
  assert.equal(f.auths[slot].key, 'sk-unrelated-fixture')
  assert.ok(Object.values(f.auths).some(auth => auth.metadata?.uaConnectionId === second.connection.id))
  assert.equal((await f.service.state()).runtime.connections.find(item => item.connectionId === first.connection.id).status, 'conflict')
})

test('management lists every owned native host account without a prior models or usage call', async t => {
  const f = await fixture(t, { native: true })
  f.auths['ua-pro#second'] = { ...structuredClone(f.auths['ua-pro#native']), accountId: 'Second host account', key: 'sk-second-native-fixture' }
  f.auths['other-plugin#one'] = { ...structuredClone(f.auths['ua-pro#native']), accountId: 'Do not import' }
  const state = await f.service.state()
  assert.equal(state.connections.length, 2)
  assert.deepEqual(state.connections.map(item => item.auth.account).sort(), ['ua-pro#native', 'ua-pro#second'])
  assert.ok(!JSON.stringify(state).includes(f.nativeAuth.key))
  assert.ok(!JSON.stringify(state).includes('sk-second-native-fixture'))
  assert.equal(f.calls.length, 0)
  assert.equal(f.writes.length, 0)
})

test('native host Base URLs remain mapped after repeated calls with trailing slash, mixed case and default port', async t => {
  const f = await fixture(t, { native: true })
  f.auths['ua-pro#native'].metadata.baseURL = 'https://Host-Site.example.invalid:443/v1/'
  await f.service.state()
  const before = await f.store.snapshot()
  await f.hooks.auth.loader(async () => f.auths['ua-pro#native'], {})
  const after = await f.service.state()
  const mapped = after.connections.find(item => item.baseURL === 'https://host-site.example.invalid/v1')
  assert.ok(mapped)
  assert.equal(after.runtime.hostAccounts[0].status, 'mapped')
  assert.equal(mapped.id, before.connections.find(item => item.baseURL === mapped.baseURL)?.id)
  assert.equal(after.connections.length, before.connections.length)
})

test('disabled native connections never query model lists, balances or return an active loader', async t => {
  const f = await fixture(t, { native: true })
  const state = await f.service.state()
  const native = state.connections[0]
  await f.store.saveConnection({ connection: { ...native, enabled: false }, expectedRevision: native.revision })
  await assert.rejects(f.hooks.auth.loader(async () => f.auths['ua-pro#native'], {}), /停用/)
  await assert.rejects(f.hooks.provider.models({}, { auth: f.auths['ua-pro#native'] }), /停用/)
  assert.equal((await f.hooks.auth.usage(async () => f.auths['ua-pro#native'])).balance, undefined)
  assert.equal(f.calls.filter(([action]) => ['network', 'refresh'].includes(action)).length, 0)
  assert.equal((await f.store.snapshot()).connections[0].enabled, false)
})

test('host initialization never rewrites a native account label or binding merely while mapping its connection', async t => {
  const f = await fixture(t, { native: true })
  delete f.auths['ua-pro#native'].accountId
  await f.service.state()
  const before = structuredClone(f.auths)
  await f.hooks.config({})
  assert.deepEqual(f.auths, before)
  assert.equal(f.writes.length, 0)
})

test('separate host slots using the same key keep separate connection identities and bindings', async t => {
  const f = await fixture(t, { native: true })
  f.auths['ua-pro#second'] = { ...structuredClone(f.auths['ua-pro#native']), accountId: 'Same key, another slot' }
  const firstAuth = f.auths['ua-pro#native']
  const secondAuth = f.auths['ua-pro#second']
  await f.hooks.auth.loader(async () => firstAuth, {})
  await f.hooks.auth.loader(async () => secondAuth, {})
  const state = await f.store.snapshot()
  assert.equal(state.connections.length, 2)
  assert.notEqual(state.connections[0].id, state.connections[1].id)
  assert.deepEqual(state.connections.map(item => item.auth.account).sort(), ['ua-pro#native', 'ua-pro#second'])
})

test('explicit Web UI binding replaces a stale empty host binding and activates Cookie balance for a stored account', async t => {
  const f = await fixture(t)
  const saved = await f.service.execute('connections/save', { connection })
  const slot = Object.keys(f.auths)[0]
  f.auths[slot].metadata.newApiAccountId = ''
  f.auths[slot].metadata.note = 'preserve'
  await f.service.execute('connections/save', { connection: { ...saved.connection, newApiAccountId: f.account.id }, expectedRevision: saved.connection.revision })
  const usage = await f.hooks.auth.usage(async () => f.auths[slot])
  assert.equal(usage.balance, '$8.25')
  assert.equal(f.auths[slot].metadata.newApiAccountId, f.account.id)
  assert.equal(f.auths[slot].metadata.note, 'preserve')
  assert.equal(f.auths[slot].key, `ua-pro:connection:${saved.connection.id}`)
  assert.equal(f.calls.filter(([action]) => action === 'network').length, 0)
})

test('explicit Web UI binding updates exactly its native host slot without copying or changing the Key', async t => {
  const f = await fixture(t, { native: true })
  await f.hooks.auth.loader(async () => f.auths['ua-pro#native'], {})
  const saved = (await f.store.snapshot()).connections[0]
  f.auths['ua-pro#second'] = { type: 'api', key: 'sk-another-account', metadata: { baseURL: f.account.siteUrl, newApiAccountId: '' } }
  await f.service.execute('connections/save', { connection: { ...saved, newApiAccountId: f.account.id }, expectedRevision: saved.revision })
  const usage = await f.hooks.auth.usage(async () => f.auths['ua-pro#native'])
  assert.equal(usage.balance, '$8.25')
  assert.equal(f.auths['ua-pro#native'].key, f.nativeAuth.key)
  assert.equal(f.auths['ua-pro#native'].metadata.newApiAccountId, f.account.id)
  assert.equal(f.auths['ua-pro#native'].metadata.note, 'preserve')
  assert.equal(f.auths['ua-pro#second'].metadata.newApiAccountId, '')
  assert.equal((await f.store.snapshot({ secrets: true })).connections.find(item => item.id === saved.id).auth.key, '')
  assert.equal(f.calls.filter(([action]) => action === 'network').length, 0)
})
