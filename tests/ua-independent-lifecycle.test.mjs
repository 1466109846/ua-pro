import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile, writeFile, rename, stat, utimes } from 'node:fs/promises'
import * as entry from '../index.mjs'
import { join } from 'node:path'
import { createUAPlugin } from '../src/ua-plugin.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { connectionHostView, hostAccountView } from '../ui/pro.js'
import { tempDir } from './scratch.mjs'

const connection = (id, siteId = 'Gemini', baseURL = 'https://gemini.example.invalid') => ({ id, name: id, independent: true, siteId, baseURL, protocol: 'gemini', models: ['gemini-fixture'], auth: { source: 'stored', mode: 'api-key', key: `sk-fixture-${id}` } })
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 20)
const marker = value => ({ type: 'api', key: `ua-pro:connection:${value.id}`, accountId: value.name, metadata: { uaConnectionId: value.id, baseURL: value.baseURL } })

async function fixture(t, connections = [connection('gemini-one'), connection('fgg-one', 'fgg', 'https://fgg.example.invalid')]) {
  const root = tempDir(t, 'independent-lifecycle')
  const store = createUAStore(join(root, 'ua-pro.json'))
  await store.initialize()
  for (const item of connections) await store.saveConnection({ connection: item })
  const authPath = join(root, 'plugin-auth.json')
  await writeFile(authPath, '{}')
  const auths = () => JSON.parse(readFileSync(authPath, 'utf8'))
  const setAuths = value => writeFile(authPath, JSON.stringify(value))
  const removed = [], writes = []
  const services = new Map()
  const input = { directory: root, magpie: {}, client: { auth: {
    set: async ({ path, body }) => { const all = auths(); all[path.id] = structuredClone(body); await setAuths(all); writes.push(path.id); return { data: true } },
    remove: async ({ path }) => { const all = auths(); delete all[path.id]; await setAuths(all); removed.push(path.id); return { data: true } },
  } } }
  const options = { uaFile: store.path, profileFile: join(root, 'profile.json') }
  const dependencies = { uaStore: store, startScheduler: () => {}, fetchImpl: async url => Response.json({ models: [{ name: 'models/gemini-fixture' }] }), startSetup: async value => {
    services.set('current', value.uaService)
    return { url: 'http://127.0.0.1:12345/session/', finished: Promise.resolve({ status: 'cancelled' }), close: async () => {} }
  } }
  async function start() {
    const snapshot = await store.snapshot()
    const sites = [...new Map(snapshot.connections.filter(item => item.independent).map(item => [item.siteId.toLowerCase(), item.siteId])).values()]
    const hooks = [await createUAPlugin(input, options, dependencies)]
    for (const site of sites) hooks.push(await createUAPlugin(input, options, dependencies, site))
    const config = {}
    for (const hook of hooks) await hook.config(config)
    await hooks[0].auth.methods[1].authorize()
    return { hooks, config, service: services.get('current'), providers: () => hooks.map(hook => hook.auth?.provider).filter(Boolean) }
  }
  return { root, store, input, options, dependencies, authPath, auths, setAuths, removed, writes, start }
}

test('new mixed-case sites use a lowercase host identity while keeping the display label and first-start registration', async t => {
  const f = await fixture(t)
  const host = await f.start()
  assert.deepEqual(host.providers().sort(), ['ua-pro', 'ua-pro-fgg', 'ua-pro-gemini'])
  assert.equal(host.config.provider['ua-pro-gemini'].name, 'UA PRO · Gemini')
  assert.ok(Object.keys(f.auths()).some(slot => slot.startsWith('ua-pro-gemini#')))
  assert.ok(!Object.keys(f.auths()).some(slot => slot.startsWith('ua-pro-Gemini')))
})

test('host signOut of the last site account hides its hook immediately and never re-registers it after restart', async t => {
  const f = await fixture(t)
  const host = await f.start()
  const all = f.auths()
  for (const slot of Object.keys(all).filter(slot => slot.split('#')[0].toLowerCase() === 'ua-pro-gemini')) delete all[slot]
  await f.setAuths(all)
  assert.ok(!host.providers().includes('ua-pro-gemini') && !host.providers().includes('ua-pro-Gemini'))
  const restarted = await f.start()
  assert.deepEqual(restarted.providers().sort(), ['ua-pro', 'ua-pro-fgg'])
  assert.deepEqual(f.auths(), all)
  const state = await restarted.service.state()
  assert.equal(state.connections.length, 2, 'sign-out preserves stored keys and template bindings for explicit recovery')
  assert.equal(state.runtime.connections.find(item => item.connectionId === 'gemini-one').status, 'signed-out')
})

test('removing one of two accounts never restores that account or removes the other account and neighboring provider', async t => {
  const f = await fixture(t, [connection('gemini-one'), connection('gemini-two'), connection('fgg-one', 'fgg', 'https://fgg.example.invalid')])
  await f.start()
  const all = f.auths(), slot = Object.keys(all).find(slot => all[slot].metadata.uaConnectionId === 'gemini-one')
  delete all[slot]
  await f.setAuths(all)
  const restarted = await f.start()
  assert.equal(f.auths()[slot], undefined)
  assert.equal(Object.values(f.auths()).filter(auth => auth.metadata.uaConnectionId.startsWith('gemini')).length, 1)
  assert.ok(restarted.providers().includes('ua-pro-gemini'))
  assert.ok(restarted.providers().includes('ua-pro-fgg'))
})

test('explicit sync restores a signed-out connection without changing saved keys, bindings or neighboring accounts', async t => {
  const f = await fixture(t)
  await f.start()
  const all = f.auths(), fgg = Object.entries(all).find(([, auth]) => auth.metadata.uaConnectionId === 'fgg-one')
  for (const slot of Object.keys(all).filter(slot => slot.split('#')[0].toLowerCase() === 'ua-pro-gemini')) delete all[slot]
  await f.setAuths(all)
  const host = await f.start(), before = await f.store.snapshot({ secrets: true })
  const restored = await host.service.execute('connections/sync', {})
  assert.equal(restored.connections.find(item => item.connectionId === 'gemini-one').status, 'registered')
  assert.ok(host.providers().includes('ua-pro-gemini'))
  assert.deepEqual(f.auths()[fgg[0]], fgg[1])
  assert.deepEqual(await f.store.snapshot({ secrets: true }), before)
})

test('deleting the final local site connection retracts only that site hook and its config immediately', async t => {
  const f = await fixture(t)
  const host = await f.start(), before = await f.store.snapshot()
  await host.service.execute('connections/remove', { id: 'gemini-one', expectedRevision: before.connections[0].revision })
  assert.deepEqual(host.providers().sort(), ['ua-pro', 'ua-pro-fgg'])
  assert.equal(host.config.provider['ua-pro-gemini'], undefined)
  assert.ok(host.config.provider['ua-pro-fgg'])
  assert.equal((await f.store.snapshot()).connections[0].id, 'fgg-one')
})

test('legacy missing registrations are preserved and require explicit sync instead of being silently resurrected', async t => {
  const f = await fixture(t)
  const raw = JSON.parse(await readFile(f.store.path, 'utf8'))
  delete raw.registrations
  await writeFile(f.store.path, JSON.stringify(raw))
  const host = await f.start()
  assert.deepEqual(host.providers(), ['ua-pro'])
  assert.deepEqual(f.auths(), {})
  await host.service.execute('connections/sync', {})
  assert.ok(host.providers().includes('ua-pro-gemini'))
})

test('a verified legacy mixed-case marker migrates only its own slot to the canonical provider', async t => {
  const f = await fixture(t)
  const saved = (await f.store.snapshot()).connections.find(item => item.id === 'gemini-one')
  const old = `ua-pro-Gemini#${digest(saved.id)}`
  const raw = JSON.parse(await readFile(f.store.path, 'utf8'))
  delete raw.registrations
  await writeFile(f.store.path, JSON.stringify(raw))
  const native = { type: 'api', key: 'sk-native-preserve', metadata: { baseURL: 'https://fgg.example.invalid' } }
  await f.setAuths({ [old]: marker(saved), 'ua-pro-fgg#native': native, 'other-plugin#one': { type: 'api', key: 'sk-other-preserve' } })
  const host = await f.start()
  const current = f.auths()
  assert.equal(current[old], undefined)
  assert.equal(current[`ua-pro-gemini#${digest(saved.id)}`].key, `ua-pro:connection:${saved.id}`)
  assert.deepEqual(current['ua-pro-fgg#native'], native)
  assert.equal(current['other-plugin#one'].key, 'sk-other-preserve')
  assert.ok(host.providers().includes('ua-pro-gemini'))
})

test('case-colliding legacy sites with different targets are readable and never migrated or deleted automatically', async t => {
  const f = await fixture(t)
  const raw = JSON.parse(await readFile(f.store.path, 'utf8'))
  raw.connections.push({ ...raw.connections[0], id: 'case-collision', siteId: 'gemini', baseURL: 'https://different.example.invalid' })
  delete raw.registrations
  await writeFile(f.store.path, JSON.stringify(raw))
  const original = { 'ua-pro-Gemini#one': marker(raw.connections[0]), 'ua-pro-gemini#two': marker(raw.connections.at(-1)) }
  await f.setAuths(original)
  const host = await f.start()
  assert.deepEqual(f.auths(), original)
  const state = await host.service.state()
  assert.ok(state.runtime.connections.filter(item => item.provider === 'ua-pro-gemini').every(item => item.status === 'conflict'))
  await assert.rejects(f.store.saveConnection({ connection: connection('third', 'GEMINI', 'https://third.example.invalid') }), /大小写|站点/)
})

test('legacy native credentials have a reachable fingerprint-confirmed migration and preserve neighboring accounts', async t => {
  const f = await fixture(t)
  const native = { type: 'api', key: 'sk-legacy-native-preserve', accountId: 'Legacy native', metadata: { baseURL: 'https://gemini.example.invalid', note: 'keep' } }
  await f.setAuths({ 'ua-pro-Gemini#native': native, 'other-plugin': { type: 'api', key: 'sk-other-preserve' } })
  const host = await f.start(), state = await host.service.state()
  const entry = state.runtime.hostAccounts.find(item => item.account === 'ua-pro-Gemini#native')
  assert.ok(entry?.recoverable, 'the main management page must expose the inaccessible native account')
  await assert.rejects(host.service.execute('host-accounts/restore', { account: entry.account, expectedFingerprint: entry.fingerprint }))
  await host.service.execute('host-accounts/restore', { account: entry.account, expectedFingerprint: entry.fingerprint, confirmRestore: true })
  assert.equal(f.auths()['ua-pro-Gemini#native'], undefined)
  assert.deepEqual(f.auths()['ua-pro-gemini#native'], native)
  assert.equal(f.auths()['other-plugin'].key, 'sk-other-preserve')
  const moved = (await f.store.snapshot()).connections.find(item => item.auth.account === 'ua-pro-gemini#native')
  assert.equal(moved.auth.provider, 'ua-pro-gemini')
  assert.ok(host.providers().includes('ua-pro-gemini'))
})

test('legacy native migration rejects a changed credential or occupied destination without deleting either account', async t => {
  const f = await fixture(t)
  const native = { type: 'api', key: 'sk-legacy-native-preserve', metadata: { baseURL: 'https://gemini.example.invalid' } }
  await f.setAuths({ 'ua-pro-Gemini#native': native })
  const host = await f.start(), state = await host.service.state(), entry = state.runtime.hostAccounts.find(item => item.account === 'ua-pro-Gemini#native')
  assert.ok(entry?.recoverable)
  await f.setAuths({ 'ua-pro-Gemini#native': native, 'ua-pro-gemini#native': { ...native, key: 'sk-conflicting-native' } })
  const before = f.auths()
  await assert.rejects(host.service.execute('host-accounts/restore', { account: entry.account, expectedFingerprint: entry.fingerprint, confirmRestore: true }), /占用|冲突/)
  assert.deepEqual(f.auths(), before)
  before['ua-pro-Gemini#native'].key = 'sk-changed-native'
  await f.setAuths(before)
  await assert.rejects(host.service.execute('host-accounts/restore', { account: entry.account, expectedFingerprint: entry.fingerprint, confirmRestore: true }), /变化|重新/)
  assert.deepEqual(f.auths(), before)
})

test('presence cache preserves a live provider through unreadable or half-written auth state, then detects atomic replacement', async t => {
  const f = await fixture(t)
  const host = await f.start()
  assert.ok(host.providers().includes('ua-pro-gemini'))
  const valid = f.auths()
  await writeFile(f.authPath, '{"ua-pro-gemini":')
  assert.ok(host.providers().includes('ua-pro-gemini'), 'a parse error must not look like user removal')
  await assert.rejects(host.service.state(), /无法读取宿主账号/)
  assert.equal(await readFile(f.authPath, 'utf8'), '{"ua-pro-gemini":')
  await f.setAuths(valid)
  const before = await stat(f.authPath)
  const next = { ...valid }
  for (const slot of Object.keys(next).filter(slot => slot.startsWith('ua-pro-gemini'))) delete next[slot]
  const temporary = join(f.root, 'auth-replacement.json')
  await writeFile(temporary, JSON.stringify(next).padEnd(before.size, ' '))
  await utimes(temporary, before.atime, before.mtime)
  await rename(temporary, f.authPath)
  assert.ok(!host.providers().includes('ua-pro-gemini'), 'same-size and same-mtime replacements must still be detected')
  assert.ok(host.providers().includes('ua-pro-fgg'))
})

test('receipts are internal and editing connection JSON cannot spoof or clear host registration', async t => {
  const f = await fixture(t)
  const host = await f.start(), state = await host.service.state()
  assert.equal(state.registrations, undefined)
  assert.ok(state.connections.every(item => item.registration === undefined))
  const raw = JSON.parse(await readFile(f.store.path, 'utf8'))
  assert.equal(raw.registrations['gemini-one'].state, 'registered')
  assert.ok(!JSON.stringify(raw.registrations).includes('sk-fixture'))
  const current = state.connections.find(item => item.id === 'gemini-one')
  await assert.rejects(f.store.saveConnection({ connection: { ...current, registration: { state: 'pending' } }, expectedRevision: current.revision }), /未知字段/)
  await f.store.saveConnection({ connection: { ...current, name: 'Edited after registration' }, expectedRevision: current.revision })
  assert.deepEqual(JSON.parse(await readFile(f.store.path, 'utf8')).registrations['gemini-one'], raw.registrations['gemini-one'])
})

test('public site export slots collapse equivalent mixed-case IDs and preserve the first display label', async t => {
  const f = await fixture(t, [connection('gemini-one'), connection('gemini-two', 'gemini')])
  const providers = []
  for (const factory of Object.values(entry).filter(value => typeof value === 'function')) {
    const hook = await factory({}, f.options)
    await hook.config?.({})
    if (hook.auth?.provider) providers.push(hook.auth.provider)
  }
  assert.deepEqual(providers.sort(), ['ua-pro', 'ua-pro-gemini'])
})

test('verified legacy duplicate marker slots keep every existing suffix during normalization', async t => {
  const f = await fixture(t, [connection('gemini-one')])
  const saved = (await f.store.snapshot()).connections[0]
  const value = marker(saved)
  const raw = JSON.parse(await readFile(f.store.path, 'utf8'))
  delete raw.registrations
  await writeFile(f.store.path, JSON.stringify(raw))
  await f.setAuths({ 'ua-pro-Gemini#one': value, 'ua-pro-Gemini#two': { ...value, accountId: 'Same connection, another retained account' } })
  const host = await f.start(), current = f.auths()
  assert.equal(Object.keys(current).length, 2)
  assert.equal(current['ua-pro-gemini#one'].key, value.key)
  assert.equal(current['ua-pro-gemini#two'].accountId, 'Same connection, another retained account')
  assert.equal(current[`ua-pro-gemini#${digest(saved.id)}`], undefined, 'normalization must not invent an extra default account')
  assert.ok(host.providers().includes('ua-pro-gemini'))
})

test('lifecycle UI identifies canonical providers, signed-out recovery and confirmed legacy native restoration', () => {
  const view = connectionHostView({ runtime: { mode: 'host', connections: [{ connectionId: 'one', status: 'signed-out', provider: 'ua-pro-gemini' }] } }, { ...connection('one'), id: 'one' })
  assert.match(view.detail, /ua-pro-gemini/)
  assert.match(view.label, /移除|退出/)
  const legacy = hostAccountView({}, { status: 'legacy', account: 'ua-pro-Gemini#native', name: 'Legacy', fingerprint: 'a'.repeat(64), recoverable: true, provider: 'ua-pro-gemini' })
  assert.equal(legacy.recoverable, true)
  assert.match(legacy.detail, /ua-pro-gemini/)
})
