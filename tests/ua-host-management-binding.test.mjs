import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createUAPlugin } from '../src/ua-plugin.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { tempDir } from './scratch.mjs'

async function fixture(t, slots, { pending = false, siteId = '', providerId = 'ua-pro' } = {}) {
  const root = tempDir(t, 'host-management-binding')
  const store = createUAStore(join(root, 'ua-pro.json'))
  await store.initialize()
  const account = { id: 'site-account', name: 'Cookie account', siteUrl: 'https://binding.example.invalid', userId: '7', enabled: true, checkinEnabled: true,
    unit: 'USD', snapshot: { remaining: 8.25, used: 1.75 }, status: { stale: false }, checkin: { state: 'already' } }
  const manager = { get: async () => account, refresh: async () => account, checkin: async () => account, list: async () => ({ accounts: [account] }) }
  const auths = Object.fromEntries(slots.map(slot => [slot, { type: 'api', key: 'sk-management-fixture', accountId: slot, metadata: { baseURL: account.siteUrl, newApiAccountId: '', note: 'preserve' } }]))
  const writes = []
  let setup, finish, retired = 0, closed = 0
  const finished = pending ? new Promise(resolve => { finish = resolve }) : Promise.resolve({ status: 'managed' })
  const hooks = await createUAPlugin({ directory: root, magpie: { option: () => null, options: () => ({}) }, client: { auth: { set: async ({ path, body }) => {
    auths[path.id] = structuredClone(body)
    writes.push(path.id)
    return { data: true }
  } } } }, { uaFile: store.path, profileFile: join(root, 'profile.json') }, {
    uaStore: store, accountManager: manager, readHostAuth: async () => auths, startScheduler: () => {},
    startSetup: async options => { setup = options; return { url: 'http://127.0.0.1:12345/session/', finished, retire: async () => { retired++ }, close: async () => { closed++ } } },
  }, siteId)
  const flow = await hooks.auth.methods[1].authorize()
  return { hooks, store, auths, writes, setup, flow, account, finish, input: { directory: root, magpie: { option: () => null, options: () => ({}) }, client: { auth: { set: async ({ path, body }) => { auths[path.id] = structuredClone(body); writes.push(path.id); return { data: true } } } } }, options: { uaFile: store.path, profileFile: join(root, 'profile.json') }, config: {}, finish, get retired() { return retired }, get closed() { return closed } }
}

test('a host without an account helper can bind its single explicit existing account from the account management page', async t => {
  const f = await fixture(t, ['ua-pro#one'])
  assert.ok(f.setup.hostBinding, 'a single owned account is unambiguous even without magpie.account')
  assert.equal(f.setup.hostBinding.account, 'ua-pro#one')
  f.setup.hostBinding.selected = f.account.id
  f.setup.hostBinding.changed = true
  assert.equal((await f.flow.callback()).type, 'success')
  assert.equal(f.auths['ua-pro#one'].metadata.newApiAccountId, f.account.id)
  assert.equal(f.auths['ua-pro#one'].metadata.note, 'preserve')
  const saved = (await f.store.snapshot()).connections.find(item => item.auth.account === 'ua-pro#one')
  assert.equal(saved.newApiAccountId, f.account.id)
  assert.equal((await f.hooks.auth.usage(async () => f.auths['ua-pro#one'])).balance, '$8.25')
  assert.deepEqual(f.writes, ['ua-pro#one'])
})

test('host sync checks the exact account mapping and finishes pending bindings before releasing the host login', async t => {
  const f = await fixture(t, ['ua-pro#one'], { pending: true })
  const { connections: rows } = await f.setup.uaService.execute('connections/sync', {})
  assert.equal(f.setup.hostSyncProvider, 'ua-pro')
  assert.equal(rows[0].account, 'ua-pro#one')
  f.setup.hostBinding.selected = f.account.id
  f.setup.hostBinding.changed = true
  const finished = f.flow.callback()
  await f.setup.beforeHostHandoff(rows)
  assert.equal(f.auths['ua-pro#one'].metadata.newApiAccountId, f.account.id)
  const checkedState = await f.setup.uaService.state()
  const secretState = await f.store.snapshot({ secrets: true })
  assert.equal(secretState.connections[0].auth.source, 'host')
  assert.equal(secretState.connections[0].auth.account, 'ua-pro#one')
  assert.deepEqual(checkedState.runtime.connections.map(item => [item.provider, item.account, item.status]), [['ua-pro', 'ua-pro#one', 'registered']])
  f.finish({ status: 'managed', hostSync: true, provider: 'ua-pro', accounts: ['ua-pro#one'] })
  const handedOff = await finished
  assert.equal(handedOff.type, 'success', JSON.stringify(handedOff))
  assert.equal(f.retired, 1, 'the host callback leaves the server recovery grace period alive')
  assert.equal(f.closed, 0, 'host handoff must not close the operation recovery endpoint early')
  assert.deepEqual(f.writes, ['ua-pro#one'])
  delete f.auths['ua-pro#one']
  await assert.rejects(f.setup.beforeHostHandoff(rows), { status: 409 })
  assert.deepEqual(Object.keys(f.auths), [])
})

test('independent management sync returns its own row and leaves an overflowed main-pool row for separate handoff', async t => {
  const f = await fixture(t, ['ua-pro-site#dedicated', 'ua-pro#overflow'], { pending: true, siteId: 'site' })
  const saved = await f.store.saveConnection({ connection: {
    name: 'Main-pool overflow', baseURL: 'https://overflow.example.invalid/v1', enabled: true, independent: false, models: ['fixture'],
    auth: { source: 'stored', mode: 'api-key', key: 'sk-overflow-model' },
  } })
  f.auths['ua-pro#overflow'] = { type: 'api', key: `ua-pro:connection:${saved.connection.id}`, accountId: 'Main-pool overflow', metadata: { uaConnectionId: saved.connection.id, baseURL: saved.connection.baseURL } }
  await f.store.confirmRegistration({ id: saved.connection.id, provider: 'ua-pro', account: 'ua-pro#overflow', expectedRevision: saved.connection.revision })
  assert.equal(f.setup.hostSyncProvider, 'ua-pro-site')
  const synced = await f.setup.uaService.execute('connections/sync', {})
  assert.equal(synced.connections.find(row => row.connectionId === saved.connection.id).provider, 'ua-pro')
  f.finish({ status: 'managed', hostSync: true, provider: 'ua-pro-site', accounts: ['ua-pro-site#dedicated'] })
  assert.deepEqual(await f.flow.callback(), { type: 'success', provider: 'ua-pro-site' })
  assert.ok(f.auths['ua-pro#overflow'], 'the main-pool account record remains saved but is not claimed by the independent handoff')
})

test('host callback rejects handoff receipts with missing provider account slots', async t => {
  const f = await fixture(t, ['ua-pro#one'], { pending: true })
  const finished = f.flow.callback()
  f.finish({ status: 'managed', hostSync: true, provider: 'ua-pro-site', accounts: ['ua-pro-site#one'] })
  const result = await finished
  assert.equal(result.type, 'failed')
  assert.match(result.error, /回交信息无效/)
})

test('a new management login scope never redirects a bare-provider write into a second host account', async t => {
  const root = tempDir(t, 'host-management-new-scope')
  const store = createUAStore(join(root, 'ua-pro.json'))
  await store.initialize()
  const context = new AsyncLocalStorage()
  const auths = { 'ua-pro': { type: 'api', key: 'sk-primary-fixture', metadata: { baseURL: 'https://binding.example.invalid' } } }
  const account = { id: 'site-account', name: 'Cookie account', siteUrl: 'https://binding.example.invalid', userId: '7', enabled: true, checkinEnabled: true,
    unit: 'USD', snapshot: { remaining: 8.25, used: 1.75 }, status: {}, checkin: {} }
  let service
  const hooks = await createUAPlugin({ directory: root, magpie: {}, client: { auth: { set: async ({ path, body }) => {
    const scope = context.getStore()
    const slot = scope?.provider === path.id ? scope.key : path.id
    auths[slot] = structuredClone(body)
    return { data: true }
  } } } }, { uaFile: store.path, profileFile: join(root, 'profile.json') }, {
    uaStore: store, readHostAuth: async () => auths, startScheduler: () => {},
    accountManager: { get: async () => account, refresh: async () => account, list: async () => ({ accounts: [account] }) },
    startSetup: async options => { service = options.uaService; return { url: 'http://127.0.0.1:12345/session/', finished: Promise.resolve({ status: 'cancelled' }), close: async () => {} } },
  })
  await context.run({ provider: 'ua-pro', key: 'ua-pro#management-new' }, () => hooks.auth.methods[1].authorize())
  const saved = (await service.state()).connections[0]
  const result = await context.run({ provider: 'ua-pro', key: 'ua-pro#management-new' }, () => service.execute('connections/save', {
    connection: { ...saved, newApiAccountId: account.id }, expectedRevision: saved.revision,
  }))
  assert.equal(result.registration, 'registered')
  assert.deepEqual(Object.keys(auths), ['ua-pro'])
  assert.equal(auths['ua-pro'].metadata.newApiAccountId, account.id)
  assert.equal(auths['ua-pro'].key, 'sk-primary-fixture')
  assert.equal((await hooks.auth.usage(async () => auths['ua-pro'])).balance, '$8.25')
})

test('management with multiple host accounts never guesses a current account for the old account-page binding button', async t => {
  const f = await fixture(t, ['ua-pro#one', 'ua-pro#two'])
  assert.equal(f.setup.hostBinding, undefined)
  assert.equal((await f.setup.uaService.state()).connections.length, 2)
  assert.equal((await f.flow.callback()).type, 'success')
  assert.equal(f.writes.length, 0)
})
