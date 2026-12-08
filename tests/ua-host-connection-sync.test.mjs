import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import * as entry from '../index.mjs'
import { createUAPlugin } from '../src/ua-plugin.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { syncDraftBeforeHostSync } from '../ui/pro.js'
import { tempDir } from './scratch.mjs'

async function fixture(t, changeWrite) {
  const root = tempDir(t, 'host-connection-sync')
  const store = createUAStore(join(root, 'ua-pro.json'))
  await store.initialize()
  let service
  const auths = {}, writes = [], removed = [], config = {}
  const input = { directory: root, magpie: {}, client: { auth: { set: async ({ path, body }) => {
    if (changeWrite) changeWrite(auths, path, body)
    else auths[path.id] = structuredClone(body)
    await writeFile(join(root, 'plugin-auth.json'), JSON.stringify(auths))
    writes.push(path.id)
    return { data: true }
  }, remove: async ({ path }) => {
    delete auths[path.id]
    await writeFile(join(root, 'plugin-auth.json'), JSON.stringify(auths))
    removed.push(path.id)
    return { data: true }
  } } } }
  const options = { uaFile: store.path, profileFile: join(root, 'profile.json') }
  const hooks = await createUAPlugin(input, options, {
    uaStore: store, readHostAuth: async () => auths, startScheduler: () => {},
    startSetup: async options => { service = options.uaService; return { url: 'http://127.0.0.1:12345/session/', finished: Promise.resolve({ status: 'cancelled' }), close: async () => {} } },
    fetchImpl: async () => Response.json({ data: [{ id: 'gpt-fixture' }] }),
  })
  await hooks.config(config)
  await hooks.auth.methods[1].authorize()
  return { hooks, store, input, options, config, get service() { return service }, auths, writes, removed }
}

const connection = { name: 'Saved in web UI', baseURL: 'https://fixture.example.invalid/v1', models: ['gpt-fixture'], auth: { source: 'stored', mode: 'api-key', key: 'sk-saved-fixture' } }

async function seedFallback(f) {
  const saved = await f.store.saveConnection({ connection: { ...connection, id: 'legacy-openminds', independent: true, siteId: 'openminds' } })
  const account = 'ua-pro#retained-suffix'
  f.auths[account] = { type: 'api', key: `ua-pro:connection:${saved.connection.id}`, accountId: saved.connection.name,
    metadata: { uaConnectionId: saved.connection.id, uaIndependentSite: 'openminds', baseURL: saved.connection.baseURL, note: 'preserve-this' } }
  await writeFile(join(f.input.directory, 'plugin-auth.json'), JSON.stringify(f.auths))
  await f.store.confirmRegistration({ id: saved.connection.id, provider: 'ua-pro', account, expectedRevision: saved.connection.revision })
  return { ...saved, account, original: structuredClone(f.auths[account]) }
}

test('saving through host-opened management registers the connection and reports the actual host account', async t => {
  const f = await fixture(t)
  const result = await f.service.execute('connections/save', { connection })
  assert.equal(result.registration, 'registered')
  assert.equal(Object.keys(f.auths).length, 1)
  const state = await f.service.state()
  const status = state.runtime.connections.find(item => item.connectionId === result.connection.id)
  assert.equal(status.provider, 'ua-pro')
  assert.equal(status.status, 'registered')
  assert.match(status.account, /^ua-pro#/)
  assert.ok(!JSON.stringify(state).includes('sk-saved-fixture'))
})

test('connections saved outside the host can be explicitly synced without rewriting their stored credentials', async t => {
  const f = await fixture(t)
  const saved = await f.store.saveConnection({ connection })
  const before = await f.store.snapshot({ secrets: true })
  assert.equal((await f.service.state()).runtime.connections[0].status, 'unregistered')
  const result = await f.service.execute('connections/sync', {})
  assert.equal(result.connections.find(item => item.connectionId === saved.connection.id).status, 'registered')
  assert.deepEqual(await f.store.snapshot({ secrets: true }), before)
  await f.service.execute('connections/sync', {})
  assert.equal(f.writes.length, 1)
})

test('syncing a dirty draft saves it to the host account before reporting success', async t => {
  const f = await fixture(t)
  const site = await entry.UAProSite1(f.input, f.options)
  await site.config(f.config)
  const draft = { ...connection, name: 'Synced draft site', independent: true, siteId: 'draft-site',
    baseURL: 'https://draft-site.example.invalid/v1', auth: { ...connection.auth, key: 'sk-draft-site' } }
  let result
  const completed = await syncDraftBeforeHostSync({ draft,
    save: async value => { result = await f.service.execute('connections/save', { connection: value }); return result.registration === 'registered' },
    sync: async () => f.service.execute('connections/sync', {}),
  })
  assert.equal(completed, true)
  assert.equal(result.registration, 'registered')
  const state = await f.service.state()
  const saved = state.connections.find(item => item.name === draft.name)
  assert.ok(saved)
  const account = state.runtime.hostAccounts.find(item => item.connectionId === saved.id)
  assert.equal(account.status, 'mapped')
  assert.equal(f.auths[result.host.account].metadata.baseURL, draft.baseURL)
  assert.equal(f.auths[result.host.account].key, `ua-pro:connection:${saved.id}`)
  assert.equal(state.runtime.connections.find(item => item.connectionId === saved.id).status, 'registered')
  assert.ok(!JSON.stringify(state).includes('sk-draft-site'))
})

test('renaming a saved connection updates its own host account label without replacing unrelated metadata', async t => {
  const f = await fixture(t)
  const saved = await f.service.execute('connections/save', { connection })
  const slot = Object.keys(f.auths)[0]
  f.auths[slot].metadata.note = 'preserve-this'
  await f.service.execute('connections/save', { connection: { ...saved.connection, name: 'Renamed in web UI' }, expectedRevision: saved.connection.revision })
  assert.equal(f.auths[slot].accountId, 'Renamed in web UI')
  assert.equal(f.auths[slot].metadata.note, 'preserve-this')
  assert.equal(f.auths[slot].key, `ua-pro:connection:${saved.connection.id}`)
})

test('a host returning true without persisting an account is not reported as registered', async t => {
  const f = await fixture(t, () => {})
  const result = await f.service.execute('connections/save', { connection })
  assert.equal(result.registration, 'pending-reload')
  assert.equal(Object.keys(f.auths).length, 0)
  assert.equal((await f.service.state()).runtime.connections[0].status, 'unregistered')
})

test('sync does not overwrite an account owned by another credential', async t => {
  const f = await fixture(t)
  const saved = await f.service.execute('connections/save', { connection })
  const slot = Object.keys(f.auths)[0]
  f.auths[slot] = { type: 'api', key: 'another-owner-fixture' }
  const result = await f.service.execute('connections/sync', {})
  assert.equal(result.connections.find(item => item.connectionId === saved.connection.id).status, 'failed')
  assert.equal(f.auths[slot].key, 'another-owner-fixture')
  assert.equal(f.writes.length, 1)
})

test('independent sites beyond the first eight keep dedicated providers without changing ordinary accounts', async t => {
  const f = await fixture(t)
  const siteHooks = []
  for (const [name, factory] of Object.entries(entry)) {
    if (!/^UAProSite\d+$/.test(name)) continue
    const site = await factory(f.input, f.options)
    await site.config(f.config)
    siteHooks.push(site)
  }
  const ordinary = await f.service.execute('connections/save', { connection })
  const original = structuredClone(f.auths[ordinary.host.account])

  for (let index = 0; index < siteHooks.length; index++) {
    const siteId = index === 11 ? 'openminds' : `site-${index}`
    const result = await f.service.execute('connections/save', { connection: {
      ...connection, id: `independent-${index}`, name: `Independent ${index}`,
      independent: true, siteId, baseURL: `https://site-${index}.example.invalid/v1`,
      auth: { ...connection.auth, key: `sk-independent-${index}` },
    } })
    assert.equal(result.registration, 'registered')
    assert.equal(result.host.provider, `ua-pro-${siteId}`)
    assert.ok(siteHooks.some(site => site.auth?.provider === result.host.provider))
    assert.equal(f.auths[result.host.account].metadata.uaIndependentSite, undefined)
  }

  assert.deepEqual(f.auths[ordinary.host.account], original)
  assert.deepEqual(Object.keys(f.auths).filter(slot => slot.startsWith('ua-pro#')), [ordinary.host.account])
  const full = structuredClone(f.auths)
  const overflow = await f.service.execute('connections/save', { connection: {
    ...connection, id: 'over-capacity', independent: true, siteId: 'over-capacity',
  } })
  assert.equal(overflow.registration, 'pending-reload')
  assert.match(overflow.message, /槽位.*32/)
  assert.deepEqual(f.auths, full)
})

test('saving the first account for an independent site activates an already installed hook without replacing the main provider', async t => {
  const f = await fixture(t)
  const site = await entry.UAProSite1(f.input, f.options)
  await site.config?.(f.config)
  assert.equal(site.auth?.provider, undefined)
  assert.deepEqual(Object.keys(f.config.provider), ['ua-pro'])

  const previous = await f.service.execute('connections/save', { connection })
  const originalAccount = structuredClone(f.auths[previous.host.account])
  const originalProvider = f.config.provider['ua-pro']
  const result = await f.service.execute('connections/save', { connection: {
    ...connection, id: 'new-fixture', name: 'New independent fixture',
    independent: true, siteId: 'new-fixture', auth: { ...connection.auth, key: 'sk-new-independent-fixture' },
  } })

  assert.equal(result.registration, 'registered')
  assert.equal(site.auth?.provider, 'ua-pro-new-fixture')
  assert.equal(site.provider?.id, 'ua-pro-new-fixture')
  assert.equal(f.config.provider['ua-pro-new-fixture']?.name, 'UA PRO · new-fixture')
  assert.equal(f.config.provider['ua-pro'], originalProvider)
  assert.deepEqual(f.auths[previous.host.account], originalAccount)
  assert.equal(f.auths[result.host.account].key, 'ua-pro:connection:new-fixture')
  assert.deepEqual(f.writes, [previous.host.account, result.host.account])
  assert.ok(!JSON.stringify(await f.service.state()).includes('sk-new-independent-fixture'))
})

test('mounting a site whose account already exists still publishes one auth change, then sync is idempotent', async t => {
  const f = await fixture(t)
  const site = await entry.UAProSite1(f.input, f.options)
  await site.config(f.config)
  const saved = await f.store.saveConnection({ connection: { ...connection, id: 'pending-fixture', independent: true, siteId: 'pending' } })
  const account = 'ua-pro-pending#existing'
  f.auths[account] = { type: 'api', key: 'ua-pro:connection:pending-fixture', accountId: saved.connection.name,
    metadata: { uaConnectionId: saved.connection.id, baseURL: saved.connection.baseURL } }
  await writeFile(join(f.input.directory, 'plugin-auth.json'), JSON.stringify(f.auths))
  const result = await f.service.execute('connections/sync', {})
  assert.equal(result.connections[0].status, 'registered')
  assert.equal(site.auth.provider, 'ua-pro-pending')
  assert.deepEqual(f.writes, [account])
  await f.service.execute('connections/sync', {})
  assert.deepEqual(f.writes, [account])
})

test('full independent slots leave the saved connection pending instead of adding a main-provider account', async t => {
  const f = await fixture(t)
  const site = await entry.UAProSite1(f.input, f.options)
  await site.config(f.config)
  await f.service.execute('connections/save', { connection: { ...connection, id: 'first', independent: true, siteId: 'first' } })
  const before = structuredClone(f.auths)
  const result = await f.service.execute('connections/save', { connection: { ...connection, id: 'overflow', independent: true, siteId: 'overflow' } })
  assert.equal(result.registration, 'pending-reload')
  assert.match(result.message, /槽位/)
  assert.deepEqual(f.auths, before)
  assert.equal((await f.store.snapshot({ secrets: true })).connections.find(item => item.id === 'overflow').auth.key, connection.auth.key)
  const ordinary = await f.service.execute('connections/save', { connection })
  assert.equal(ordinary.host.provider, 'ua-pro')
  assert.equal(ordinary.registration, 'registered')
})

test('sync moves a verified fallback account to its independent provider and preserves credentials and neighboring accounts', async t => {
  const f = await fixture(t)
  const site = await entry.UAProSite1(f.input, f.options)
  await site.config(f.config)
  const ordinary = await f.service.execute('connections/save', { connection })
  const neighbor = structuredClone(f.auths[ordinary.host.account])
  const legacy = await seedFallback(f)
  const before = await f.store.snapshot({ secrets: true })
  const result = await f.service.execute('connections/sync', {})
  const registered = result.connections.find(item => item.connectionId === legacy.connection.id)
  assert.equal(registered.provider, 'ua-pro-openminds')
  assert.equal(registered.status, 'registered')
  assert.equal(registered.account, 'ua-pro-openminds#retained-suffix')
  assert.equal(f.auths[legacy.account], undefined)
  assert.equal(f.auths[registered.account].metadata.note, 'preserve-this')
  assert.equal(f.auths[registered.account].metadata.uaIndependentSite, undefined)
  assert.deepEqual(f.auths[ordinary.host.account], neighbor)
  assert.deepEqual(await f.store.snapshot({ secrets: true }), before)
  assert.deepEqual(f.removed, [legacy.account])
  assert.equal(site.auth.provider, 'ua-pro-openminds')
  const writes = [...f.writes]
  await f.service.execute('connections/sync', {})
  assert.deepEqual(f.writes, writes)
  assert.deepEqual(f.removed, [legacy.account])
})

test('changing the independent switch moves only the confirmed connection account in either direction', async t => {
  const f = await fixture(t)
  const site = await entry.UAProSite1(f.input, f.options)
  await site.config(f.config)
  const saved = await f.service.execute('connections/save', { connection })
  f.auths[saved.host.account].metadata.note = 'preserve-this'
  const independent = await f.service.execute('connections/save', { connection: { ...saved.connection, independent: true, siteId: 'openminds' }, expectedRevision: saved.connection.revision })
  assert.equal(independent.host.provider, 'ua-pro-openminds')
  assert.equal(independent.registration, 'registered')
  assert.equal(f.auths[saved.host.account], undefined)
  assert.equal(f.auths[independent.host.account].metadata.note, 'preserve-this')
  const ordinary = await f.service.execute('connections/save', { connection: { ...independent.connection, independent: false }, expectedRevision: independent.connection.revision })
  assert.equal(ordinary.host.provider, 'ua-pro')
  assert.equal(ordinary.registration, 'registered')
  assert.equal(f.auths[independent.host.account], undefined)
  assert.equal(f.auths[ordinary.host.account].metadata.note, 'preserve-this')
  assert.equal(Object.keys(f.auths).length, 1)
})

test('fallback migration retains the old account when the host does not confirm the new destination', async t => {
  const f = await fixture(t, () => {})
  const site = await entry.UAProSite1(f.input, f.options)
  await site.config(f.config)
  const legacy = await seedFallback(f)
  const result = await f.service.execute('connections/sync', {})
  assert.equal(result.connections.find(item => item.connectionId === legacy.connection.id).status, 'failed')
  assert.deepEqual(f.auths, { [legacy.account]: legacy.original })
  assert.deepEqual(f.removed, [])
  assert.equal((await f.store.snapshot({ lifecycle: true })).registrations[legacy.connection.id].provider, 'ua-pro')
})

test('automatic loading does not restore a signed-out dedicated account from a stale main-provider alias', async t => {
  const f = await fixture(t)
  const legacy = await seedFallback(f)
  const account = 'ua-pro-openminds#signed-out'
  await f.store.confirmRegistration({ id: legacy.connection.id, provider: 'ua-pro-openminds', account, expectedRevision: legacy.connection.revision })
  const before = structuredClone(f.auths)
  const site = await entry.UAProSite1(f.input, f.options)
  await site.config(f.config)
  assert.deepEqual(f.auths, before)
  assert.deepEqual(f.writes, [])
  assert.deepEqual(f.removed, [])
  assert.equal(site.auth?.provider, undefined)
  assert.equal((await f.service.state()).runtime.connections.find(item => item.connectionId === legacy.connection.id).status, 'signed-out')
  const synced = await f.service.execute('connections/sync', {})
  assert.equal(synced.connections.find(item => item.connectionId === legacy.connection.id).status, 'registered')
  assert.equal(f.auths[legacy.account], undefined)
  assert.equal(site.auth.provider, 'ua-pro-openminds')
})

test('colliding legacy aliases are rejected before any host account is written or removed', async t => {
  const f = await fixture(t)
  const site = await entry.UAProSite1(f.input, f.options)
  await site.config(f.config)
  const legacy = await seedFallback(f)
  f.auths['ua-pro-OpenMinds#retained-suffix'] = { ...structuredClone(legacy.original), accountId: 'Keep the other label' }
  const before = structuredClone(f.auths)
  const result = await f.service.execute('connections/sync', {})
  assert.equal(result.connections.find(item => item.connectionId === legacy.connection.id).status, 'failed')
  assert.deepEqual(f.auths, before)
  assert.deepEqual(f.writes, [])
  assert.deepEqual(f.removed, [])
})

test('fallback migration never overwrites an occupied destination or removes the original account', async t => {
  const f = await fixture(t)
  const site = await entry.UAProSite1(f.input, f.options)
  await site.config(f.config)
  const legacy = await seedFallback(f)
  f.auths['ua-pro-openminds#retained-suffix'] = { type: 'api', key: 'another-owner-fixture', accountId: 'Keep this account' }
  const before = structuredClone(f.auths)
  const result = await f.service.execute('connections/sync', {})
  assert.equal(result.connections.find(item => item.connectionId === legacy.connection.id).status, 'failed')
  assert.deepEqual(f.auths, before)
  assert.deepEqual(f.removed, [])
})
