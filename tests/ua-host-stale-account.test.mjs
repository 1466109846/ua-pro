import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createUAPlugin } from '../src/ua-plugin.mjs'
import { createUAService } from '../src/ua-service.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { tempDir } from './scratch.mjs'

async function fixture(t, { removeWrites = true } = {}) {
  const root = tempDir(t, 'host-stale-account')
  const store = createUAStore(join(root, 'ua-pro.json'))
  await store.initialize()
  const auths = {}, removed = []
  let service
  const hooks = await createUAPlugin({ directory: root, magpie: {}, client: { auth: {
    set: async ({ path, body }) => { auths[path.id] = structuredClone(body); return { data: true } },
    remove: async ({ path }) => { removed.push(path.id); if (removeWrites) delete auths[path.id]; return { data: true } },
  } } }, { uaFile: store.path, profileFile: join(root, 'profile.json') }, {
    uaStore: store, readHostAuth: async () => auths, startScheduler: () => {},
    startSetup: async options => { service = options.uaService; return { url: 'http://127.0.0.1:12345/session/', finished: Promise.resolve({ status: 'cancelled' }), close: async () => {} } },
  })
  await hooks.auth.methods[1].authorize()
  return { store, auths, removed, hooks, get service() { return service } }
}

const connection = { name: 'Saved connection', baseURL: 'https://host-site.example.invalid/v1', models: ['gpt-fixture'], auth: { source: 'stored', mode: 'api-key', key: 'sk-stored-fixture' } }
const lost = { type: 'api', key: 'ua-pro:connection:connection.lost-fixture', accountId: 'Lost Web UI account', metadata: { uaConnectionId: 'connection.lost-fixture' } }

test('deleting a connection unregisters exactly its host reference and leaves the other account usable', async t => {
  const f = await fixture(t)
  const first = await f.service.execute('connections/save', { connection })
  const second = await f.service.execute('connections/save', { connection: { ...connection, name: 'Keep this account' } })
  const slot = Object.keys(f.auths).find(key => f.auths[key].metadata.uaConnectionId === first.connection.id)
  await f.service.execute('connections/remove', { id: first.connection.id, expectedRevision: first.connection.revision })
  assert.equal(f.auths[slot], undefined)
  assert.equal(Object.keys(f.auths).length, 1)
  assert.equal(Object.values(f.auths)[0].metadata.uaConnectionId, second.connection.id)
  assert.deepEqual(f.removed, [slot])
  assert.equal((await f.store.snapshot()).connections.length, 1)
})

test('an unconfirmed host removal leaves the saved connection and credentials intact', async t => {
  const f = await fixture(t, { removeWrites: false })
  const saved = await f.service.execute('connections/save', { connection })
  const before = await f.store.snapshot({ secrets: true })
  await assert.rejects(f.service.execute('connections/remove', { id: saved.connection.id, expectedRevision: saved.connection.revision }), /宿主|移除/)
  assert.deepEqual(await f.store.snapshot({ secrets: true }), before)
  assert.equal(Object.keys(f.auths).length, 1)
})

test('a stale connection delete never unregisters a newer host mapping', async t => {
  const f = await fixture(t)
  const saved = await f.service.execute('connections/save', { connection })
  await f.store.saveConnection({ connection: { ...saved.connection, name: 'Updated by another window' }, expectedRevision: saved.connection.revision })
  await assert.rejects(f.service.execute('connections/remove', { id: saved.connection.id, expectedRevision: saved.connection.revision }))
  assert.equal(Object.keys(f.auths).length, 1)
  assert.equal(f.removed.length, 0)
})

test('unresolved marker accounts remain visible and are never imported as Keys or silently deleted', async t => {
  const f = await fixture(t)
  f.auths['ua-pro#native'] = { type: 'api', key: 'sk-native-fixture', accountId: 'Native account', metadata: { baseURL: 'https://host-site.example.invalid' } }
  f.auths['ua-pro#lost'] = structuredClone(lost)
  const state = await f.service.state()
  assert.equal(state.connections.length, 1)
  assert.equal(state.runtime.hostAccounts.length, 2)
  const entry = state.runtime.hostAccounts.find(item => item.account === 'ua-pro#lost')
  assert.equal(entry.status, 'unresolved')
  assert.equal(entry.removable, true)
  assert.match(entry.fingerprint, /^[a-f0-9]{64}$/)
  assert.ok(!JSON.stringify(state).includes('sk-native-fixture'))
  assert.deepEqual(f.auths['ua-pro#lost'], lost)
  assert.equal(f.removed.length, 0)
})

test('removing a stale host reference requires explicit confirmation and an unchanged fingerprint', async t => {
  const f = await fixture(t)
  f.auths['ua-pro#lost'] = structuredClone(lost)
  const state = await f.service.state()
  const entry = state.runtime.hostAccounts.find(item => item.account === 'ua-pro#lost')
  await assert.rejects(f.service.execute('host-accounts/remove', { account: entry.account, expectedFingerprint: entry.fingerprint }))
  assert.ok(f.auths[entry.account])
  f.auths[entry.account].accountId = 'Updated externally'
  await assert.rejects(f.service.execute('host-accounts/remove', { account: entry.account, expectedFingerprint: entry.fingerprint, confirmRemoval: true }))
  assert.ok(f.auths[entry.account])
  const current = (await f.service.state()).runtime.hostAccounts.find(item => item.account === entry.account)
  await f.service.execute('host-accounts/remove', { account: current.account, expectedFingerprint: current.fingerprint, confirmRemoval: true })
  assert.equal(f.auths[entry.account], undefined)
  assert.deepEqual(f.removed, ['ua-pro#lost'])
})

test('a connection deletion holds its revision lock while unregistering, so a concurrent save cannot strand a native credential', async t => {
  const f = await fixture(t)
  const saved = await f.store.saveConnection({ connection })
  let entered, release
  const started = new Promise(resolve => { entered = resolve })
  const held = new Promise(resolve => { release = resolve })
  const service = createUAService({ store: f.store, onConnectionRemoving: async () => { entered(); await held } })
  const removing = service.execute('connections/remove', { id: saved.connection.id, expectedRevision: saved.connection.revision })
  await started
  let writeSettled = false
  const write = f.store.saveConnection({ connection: { ...saved.connection, name: 'Concurrent edit' }, expectedRevision: saved.connection.revision })
  const checkedWrite = write.then(value => { writeSettled = true; return { value } }, error => { writeSettled = true; return { error } })
  let removingError
  const checkedRemoving = removing.catch(error => { removingError = error })
  try {
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(writeSettled, false, 'the save must wait until the delete finishes its captured revision')
  } finally { release(); await Promise.all([checkedRemoving, checkedWrite]) }
  assert.equal(removingError, undefined)
  const result = await checkedWrite
  assert.ok(result.error, 'a stale editor must not resurrect a removed connection')
  assert.equal((await f.store.snapshot()).connections.length, 0)
})

test('active and unrelated host accounts cannot be removed as stale references', async t => {
  const f = await fixture(t)
  const saved = await f.service.execute('connections/save', { connection })
  const state = await f.service.state()
  const active = state.runtime.hostAccounts.find(item => item.connectionId === saved.connection.id)
  await assert.rejects(f.service.execute('host-accounts/remove', { account: active.account, expectedFingerprint: active.fingerprint, confirmRemoval: true }))
  f.auths['other-plugin#one'] = { type: 'api', key: 'ua-pro:connection:missing' }
  await assert.rejects(f.service.execute('host-accounts/remove', { account: 'other-plugin#one', expectedFingerprint: 'a'.repeat(64), confirmRemoval: true }))
  assert.ok(f.auths[active.account])
  assert.ok(f.auths['other-plugin#one'])
  assert.equal(f.removed.length, 0)
})
