import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from './harness.mjs'
import { tempDir } from './scratch.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { createUAService } from '../src/ua-service.mjs'
import { createProfileStore } from '../src/store.mjs'
import { startSetupServer } from '../src/setup-server.mjs'

async function fixture(t, extra = {}) {
  const root = tempDir(t, 'ua-server')
  const store = createUAStore(join(root, 'ua.json'))
  const legacyStore = createProfileStore(join(root, 'profile.json'))
  const service = createUAService({ store, legacyStore, fetchImpl: async () => { throw new Error('network must be explicit') } })
  const session = await startSetupServer({ store: legacyStore, uaService: service, finishOnSave: false, shutdownDelayMs: 0, saveRecoveryGraceMs: 0, ...extra })
  t.after(() => session.close())
  const post = (action, data, headers = {}) => fetch(new URL(`api/pro/${action}`, session.url), { method: 'POST', headers: { origin: session.origin, 'content-type': 'application/json', ...headers }, body: JSON.stringify(data) })
  const state = () => fetch(new URL('api/pro/state', session.url)).then(r => r.json())
  return { store, session, post, state }
}

test('UA API state initializes once and mutating routes enforce Origin and operation IDs', async t => {
  const f = await fixture(t)
  assert.deepEqual((await f.state()).templates.filter(t => t.id === 'builtin.claude-code').map(t => [t.revision, t.identity.version]), [[1, '2.1.296'], [2, '2.1.329']])
  assert.equal((await f.state()).generation, 1)
  assert.equal((await f.post('templates/save', {}, { origin: 'https://foreign.example' })).status, 403)
  assert.equal((await f.post('templates/save', {})).status, 400)
  assert.equal((await f.state()).generation, 1)
})

test('browser test modules resolve within the capability path without changing server origin rules', async t => {
  const f = await fixture(t)
  for (const path of ['ui/pro.js','lib/ua-protocol.mjs','lib/ua-test-plan.mjs']) {
    const response = await fetch(new URL(path, f.session.url))
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /javascript/)
  }
  const page = await fetch(new URL('pro', f.session.url)).then(response => response.text())
  assert.ok(page.includes('./ui/pro.js'))
})

test('draft model endpoint requires same-origin confirmation and rejects GET', async t => {
  const f = await fixture(t)
  const payload = { operationId: 'models', confirmNetwork: true, connection: { baseURL: 'https://fixture.example', auth: { mode: 'none', source: 'stored' } } }
  assert.equal((await fetch(new URL('api/pro/connections/models', f.session.url))).status, 405)
  assert.equal((await f.post('connections/models', payload, { origin: 'https://foreign.example' })).status, 403)
  assert.equal((await f.post('connections/models', { ...payload, confirmNetwork: false })).status, 400)
  assert.deepEqual((await f.state()).connections, [])
})

test('an unfinished model query does not block saving a connection', async t => {
  let release, started
  const held = new Promise(resolve => { release = resolve })
  const entered = new Promise(resolve => { started = resolve })
  let saved = false
  const f = await fixture(t, { uaService: { async execute(action) {
    if (action === 'connections/models') { started(); await held; return { models: [] } }
    if (action === 'connections/save') { saved = true; return { saved: true } }
  } } })
  const query = f.post('connections/models', { operationId: 'held-models', confirmNetwork: true })
  await entered
  try {
    const save = await f.post('connections/save', { operationId: 'save-during-query' })
    assert.equal(save.status, 200)
    assert.equal(saved, true)
  } finally { release(); await query }
})

test('template save recovery replays exact result but never duplicates revisions', async t => {
  const f = await fixture(t)
  const template = structuredClone((await f.state()).templates.find(item => item.id === 'builtin.codex'))
  template.id = 'custom.test'
  template.kind = 'custom'
  template.name = 'Test copy'
  const payload = { template, operationId: 'create-one', expectedRevision: 0 }
  const first = await f.post('templates/save', payload)
  assert.equal(first.status, 200)
  const saved = await first.json()
  assert.equal(saved.template.revision, 1)
  assert.deepEqual(await (await f.post('templates/save', payload)).json(), saved)
  assert.equal((await f.post('templates/save', { ...payload, template: { ...template, name: 'changed' } })).status, 409)
  const result = await fetch(new URL('api/pro/operations?id=create-one', f.session.url)).then(r => r.json())
  assert.equal(result.state, 'saved')
  assert.deepEqual(result.result, saved)
  assert.equal((await f.state()).templates.filter(item => item.id === template.id).length, 1)
})

test('only an explicit sync hands the verified accounts back to the opening provider and keeps its recovery receipt', async t => {
  const rows = [
    { connectionId: 'one', provider: 'ua-pro', account: 'ua-pro#a', status: 'registered' },
    { connectionId: 'two', provider: 'ua-pro-site', account: 'ua-pro-site#b', status: 'registered' },
    { connectionId: 'three', provider: 'ua-pro-disabled', status: 'disabled' },
  ]
  let syncs = 0, preparations = 0
  const f = await fixture(t, { hostSyncProvider: 'ua-pro', beforeHostHandoff: async () => { preparations++ }, saveRecoveryGraceMs: 2000,
    uaService: { state: async () => ({}), execute: async action => {
      if (action === 'connections/sync') { syncs++; return { connections: rows, message: '账号记录已核对' } }
      return { registration: 'registered' }
    } },
  })
  assert.equal((await f.post('connections/save', { operationId: 'ordinary-save' })).status, 200)
  assert.equal((await f.state()).session.state, 'active')
  assert.equal((await f.post('connections/sync', { operationId: 'foreign' }, { origin: 'https://foreign.example.invalid' })).status, 403)
  const result = await (await f.post('connections/sync', { operationId: 'sync-once', provider: 'ua-pro-site' })).json()
  assert.deepEqual(result.handoff, { state: 'submitted', provider: 'ua-pro', accounts: ['ua-pro#a'], otherProviders: ['ua-pro-site'] })
  assert.deepEqual(await f.session.finished, { status: 'managed', hostSync: true, provider: 'ua-pro', accounts: ['ua-pro#a'] })
  const receipt = await fetch(new URL('api/pro/operations?id=sync-once', f.session.url)).then(r => r.json())
  assert.deepEqual(receipt, { state: 'saved', result })
  assert.equal((await f.post('connections/sync', { operationId: 'sync-again' })).status, 410)
  assert.deepEqual([syncs, preparations], [1, 1])
})

test('when an independent entry sync includes main-pool overflow, it hands back only itself and reports the main pool', async t => {
  const f = await fixture(t, { hostSyncProvider: 'ua-pro-anyrouter114', uaService: { state: async () => ({}), execute: async () => ({ connections: [
    { connectionId: 'overflow', provider: 'ua-pro', account: 'ua-pro#overflow', status: 'registered', degraded: true },
    { connectionId: 'dedicated', provider: 'ua-pro-anyrouter114', account: 'ua-pro-anyrouter114#dedicated', status: 'registered' },
  ] }) } })
  const result = await (await f.post('connections/sync', { operationId: 'overflow-sync' })).json()
  assert.deepEqual(result.handoff, { state: 'submitted', provider: 'ua-pro-anyrouter114', accounts: ['ua-pro-anyrouter114#dedicated'], otherProviders: ['ua-pro'] })
  assert.match(result.message, /当前供应商 ua-pro-anyrouter114/)
  assert.deepEqual(await f.session.finished, { status: 'managed', hostSync: true, provider: 'ua-pro-anyrouter114', accounts: ['ua-pro-anyrouter114#dedicated'] })
})

test('a disconnected browser still completes a validated handoff to Magpie', async t => {
  let release, entered
  const gate = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { entered = resolve })
  const f = await fixture(t, { hostSyncProvider: 'ua-pro', beforeHostHandoff: async () => { entered(); await gate },
    uaService: { state: async () => ({}), execute: async () => ({ connections: [
      { connectionId: 'one', provider: 'ua-pro', account: 'ua-pro#a', status: 'registered' },
    ] }) } })
  const controller = new AbortController()
  const pending = fetch(new URL('api/pro/connections/sync', f.session.url), { method: 'POST', signal: controller.signal,
    headers: { origin: f.session.origin, 'content-type': 'application/json' }, body: JSON.stringify({ operationId: 'lost-handoff' }) })
  await started
  controller.abort()
  await assert.rejects(pending)
  release()
  assert.deepEqual(await f.session.finished, { status: 'managed', hostSync: true, provider: 'ua-pro', accounts: ['ua-pro#a'] })
})

test('empty, disabled, partial, wrong-provider and non-host syncs never finish a management login', async t => {
  const main = { provider: 'ua-pro', account: 'ua-pro#one', status: 'registered' }
  const other = { provider: 'ua-pro-site', account: 'ua-pro-site#one', status: 'registered' }
  for (const [hostSyncProvider, rows, reason] of [
    ['ua-pro', [], /没有/], ['ua-pro', [{ status: 'disabled' }], /没有/],
    ['ua-pro', [main, { status: 'failed' }], /未全部/], ['ua-pro', [other], /ua-pro-site/],
    [undefined, [main], null],
  ]) {
    const f = await fixture(t, { hostSyncProvider, uaService: { state: async () => ({}), execute: async () => ({ connections: rows }) } })
    const response = await f.post('connections/sync', { operationId: 'pending', hostSyncProvider: 'ua-pro-site', handoff: { state: 'submitted' } })
    const result = await response.json()
    assert.equal(response.status, 200)
    assert.equal(result.handoff, undefined)
    if (reason) assert.match(result.message, reason)
    assert.equal((await f.state()).session.state, 'active')
  }
})

test('a binding conflict at host handoff preserves the session and the failed operation result', async t => {
  const f = await fixture(t, { hostSyncProvider: 'ua-pro', beforeHostHandoff: async () => { throw Object.assign(new Error('绑定已变化'), { status: 409 }) },
    uaService: { state: async () => ({}), execute: async () => ({ connections: [{ provider: 'ua-pro', account: 'ua-pro', status: 'registered' }] }) },
  })
  const r = await f.post('connections/sync', { operationId: 'binding-conflict' })
  assert.equal(r.status, 409)
  const recovery = await fetch(new URL('api/pro/operations?id=binding-conflict', f.session.url)).then(r => r.json())
  assert.equal(recovery.state, 'failed')
  assert.equal((await f.state()).session.state, 'active')
})

test('template import validation is read-only and rejects credentials in header rules', async t => {
  const f = await fixture(t)
  const before = await f.state()
  const template = structuredClone(before.templates[0])
  const valid = await f.post('templates/validate', { template, operationId: 'validate-one' })
  assert.equal(valid.status, 200)
  assert.equal((await valid.json()).template.id, template.id)
  assert.equal((await f.state()).generation, before.generation)
  template.headers.push({ name: 'Authorization', action: 'set', value: 'never-secret', when: 'always', enabled: true })
  assert.equal((await f.post('templates/validate', { template, operationId: 'validate-bad' })).status, 400)
  assert.equal((await f.state()).generation, before.generation)
})

test('network tests cannot be triggered by missing confirmation or mismatched method', async t => {
  const f = await fixture(t)
  assert.equal((await fetch(new URL('api/pro/test', f.session.url))).status, 405)
  const response = await f.post('test', { operationId: 'no-network', kind: 'infer' })
  assert.equal(response.status, 400)
  assert.match((await response.json()).error, /确认/)
  const lookup = await fetch(new URL('api/pro/operations?id=no-network', f.session.url)).then(r => r.json())
  assert.equal(lookup.state, 'failed')
})

test('applying a version and rolling back changes bindings but saving revisions alone does not', async t => {
  const f = await fixture(t)
  const template = structuredClone((await f.state()).templates.find(item => item.id === 'builtin.claude-code'))
  template.id = 'custom.claude'
  template.kind = 'custom'
  const saved = await (await f.post('templates/save', { template, expectedRevision: 0, operationId: 'template-1' })).json()
  const connected = await (await f.post('connections/save', { operationId: 'connection-1', connection: { name: 'Fixture', baseURL: 'https://fixture.example', protocol: 'anthropic', auth: { mode: 'api-key', source: 'stored', key: 'never-real' } } })).json()
  assert.equal(connected.connection.auth.key, '')
  const id = connected.connection.id
  const apply = async (revision, operationId) => f.post('bindings/apply', { connectionIds: [id], binding: { mode: 'template', id: template.id, revision }, expectedGeneration: (await f.state()).generation, operationId })
  assert.equal((await apply(1, 'apply-1')).status, 200)
  const updated = await (await f.post('templates/save', { template: { ...saved.template, name: 'New name' }, expectedRevision: 1, operationId: 'template-2' })).json()
  assert.equal(updated.template.revision, 2)
  assert.equal((await f.state()).connections[0].binding.revision, 1)
  assert.equal((await apply(2, 'apply-2')).status, 200)
  assert.equal((await f.state()).connections[0].binding.revision, 2)
  assert.equal((await apply(1, 'rollback')).status, 200)
  assert.equal((await f.state()).connections[0].binding.revision, 1)
})
