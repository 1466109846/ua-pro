import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from './harness.mjs'
import { tempDir } from './scratch.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { createUAService } from '../src/ua-service.mjs'
import { createUAPlugin } from '../src/ua-plugin.mjs'
import { queryUAModels } from '../src/ua-runtime.mjs'

const upstreamModels = [{ id: 'gpt-one' }, { id: 'claude-two' }]
const networkFailure = () => new TypeError('fetch failed: private-fixture-key', { cause: Object.assign(new Error('private-fixture-key'), { code: 'ECONNREFUSED' }) })
async function fixture(t) {
  const root = tempDir(t, 'model-parity')
  const store = createUAStore(join(root, 'ua.json'))
  await store.initialize()
  const saved = await store.saveConnection({ connection: { name: 'Fixture', baseURL: 'https://fixture.example/v1', protocol: 'responses', models: [], auth: { source: 'stored', mode: 'api-key', key: 'private-fixture-key' } } })
  const auths = {}
  const legacyStore = { path: join(root, 'profile.json'), load: async () => null }
  const hooks = await createUAPlugin({ client: { auth: { set: async ({ path, body }) => { auths[path.id] = body; return { data: true } } } } }, {}, {
    uaStore: store, legacyStore, readHostAuth: async () => auths,
    fetchImpl: async () => Response.json({ data: upstreamModels }),
  })
  await hooks.config({})
  const hostModels = await hooks.provider.models({}, { auth: Object.values(auths)[0] })
  const service = createUAService({ store, legacyStore, fetchImpl: async () => { throw networkFailure() } })
  return { store, service, hostModels, connection: saved.connection }
}

test('host discovery is visible to another management service without changing the saved connection', async t => {
  const f = await fixture(t)
  const before = await readFile(f.store.path, 'utf8')
  const state = await f.service.state()
  const catalog = state.modelCatalogs?.[f.connection.id]
  assert.ok(catalog, 'management must show the models the host just discovered')
  assert.deepEqual(catalog.models.map(model => model.id), Object.keys(f.hostModels))
  assert.equal(catalog.source, 'host-cache')
  assert.equal(catalog.cached, true)
  assert.equal(catalog.stale, true)
  assert.ok(Number.isFinite(Date.parse(catalog.checkedAt)))
  assert.deepEqual(state.connections[0].models, [], 'discovery is not a manual model selection')
  assert.equal(await readFile(f.store.path, 'utf8'), before)
  assert.ok(!JSON.stringify(state).includes('private-fixture-key'))
})

test('a failed refresh can show the same credential-scoped host list but must report the failure', async t => {
  const f = await fixture(t)
  const before = await readFile(f.store.path, 'utf8')
  const result = await f.service.execute('connections/models', { connection: { ...f.connection, protocol: 'auto' }, expectedRevision: f.connection.revision, confirmNetwork: true })
  assert.deepEqual(result.models.map(model => model.id), Object.keys(f.hostModels))
  assert.equal(result.source, 'host-cache')
  assert.equal(result.cached, true)
  assert.equal(result.stale, true)
  assert.equal(result.refreshError.code, 'connection-refused')
  assert.match(result.refreshError.message, /连接|代理/)
  assert.ok(!JSON.stringify(result).includes('private-fixture-key'))
  assert.equal(await readFile(f.store.path, 'utf8'), before)
})

test('changing a draft key, target, authentication header or API root cannot reuse another catalog', async t => {
  const f = await fixture(t)
  const auth = { source: 'stored', mode: 'api-key', key: 'private-fixture-key' }
  for (const changed of [
    { auth: { ...auth, key: 'different-key' } },
    { baseURL: 'https://other.example/v1', auth },
    { protocol: 'anthropic' },
    { apiPaths: { responses: '/custom/v1' } },
  ]) {
    await assert.rejects(f.service.execute('connections/models', { connection: { ...f.connection, ...changed }, confirmNetwork: true }), error => error.code === 'connection-refused')
  }
  await f.store.saveConnection({ connection: { ...f.connection, auth: { ...auth, key: 'different-key' } }, expectedRevision: f.connection.revision })
  assert.equal((await f.service.state()).modelCatalogs?.[f.connection.id], undefined)
})

test('authentication rejection and explicit cancellation never fall back to cached success', async t => {
  const f = await fixture(t)
  for (const status of [401, 403]) {
    const service = createUAService({ store: f.store, fetchImpl: async () => new Response('private-fixture-key', { status }) })
    await assert.rejects(service.execute('connections/models', { connection: f.connection, confirmNetwork: true }), error => error.code === 'upstream-http' && error.message.includes(String(status)))
  }
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(f.service.execute('connections/models', { connection: f.connection, confirmNetwork: true }, { signal: controller.signal }), error => error.status === 408)
})

test('a successful empty upstream list replaces the old catalog instead of reviving old models', async t => {
  const f = await fixture(t)
  const service = createUAService({ store: f.store, fetchImpl: async () => Response.json({ data: [] }) })
  const result = await service.execute('connections/models', { connection: f.connection, confirmNetwork: true })
  assert.equal(result.source, 'upstream')
  assert.equal(result.cached, false)
  assert.deepEqual(result.models, [])
  const cached = (await f.service.state()).modelCatalogs[f.connection.id]
  assert.deepEqual(cached.models, [])
  assert.equal(cached.source, 'management-cache')
})

test('an internal timeout can show a labeled catalog while explicit cancellation cannot', async t => {
  const f = await fixture(t)
  const { lookupUAModels } = await import('../src/ua-runtime.mjs')
  const { createUAModelCatalog } = await import('../src/ua-model-catalog.mjs')
  const saved = (await f.store.snapshot({ secrets: true })).connections[0]
  const controller = new AbortController()
  const result = await lookupUAModels(saved, { catalog: createUAModelCatalog(f.store.path), allowCached: true, signal: controller.signal, fetchImpl: async () => { controller.abort(new DOMException('fixture timeout', 'TimeoutError')); controller.signal.throwIfAborted() } })
  assert.equal(result.cached, true)
  assert.equal(result.refreshError.code, 'timeout')
  assert.deepEqual(result.models.map(model => model.id), Object.keys(f.hostModels))
})

test('model lists exceeding the catalog bound fail explicitly instead of silently diverging', async () => {
  await assert.rejects(queryUAModels({ baseURL: 'https://fixture.example', protocol: 'auto', auth: { source: 'stored', mode: 'none' } }, { fetchImpl: async () => Response.json({ data: Array.from({ length: 2049 }, (_, index) => ({ id: `model-${index}` })) }) }), /2048/)
})

test('catalog write failure keeps the live list but reports that sharing was not saved', async () => {
  const { lookupUAModels } = await import('../src/ua-runtime.mjs')
  const result = await lookupUAModels({ baseURL: 'https://fixture.example', protocol: 'auto', auth: { source: 'stored', mode: 'none' } }, { catalog: { write: async () => { throw new Error('private filesystem path') } }, fetchImpl: async () => Response.json({ data: [{ id: 'gpt-one' }] }) })
  assert.equal(result.source, 'upstream')
  assert.equal(result.cached, false)
  assert.deepEqual(result.models.map(model => model.id), ['gpt-one'])
  assert.match(result.catalogWarning, /目录.*保存/)
  assert.ok(!JSON.stringify(result).includes('private filesystem path'))
})

test('connection checks remain live-only even when the shared catalog exists', async t => {
  const f = await fixture(t)
  const response = await f.service.execute('test', { kind: 'check', connectionId: f.connection.id, confirmNetwork: true })
  assert.equal(response.result.status, 'failed')
  assert.ok(!JSON.stringify(response).includes('private-fixture-key'))
})

test('model discovery provides safe network categories instead of raw errors or credentials', async () => {
  const connection = { baseURL: 'https://fixture.example', protocol: 'responses', auth: { source: 'stored', mode: 'api-key', key: 'private-fixture-key' } }
  for (const [causeCode, expected] of [['ENOTFOUND', 'dns'], ['ECONNREFUSED', 'connection-refused'], ['ECONNRESET', 'connection-reset'], ['CERT_HAS_EXPIRED', 'tls'], ['UNRECOGNIZED', 'network']]) {
    await assert.rejects(queryUAModels(connection, { fetchImpl: async () => { throw new TypeError('private-fixture-key', { cause: { code: causeCode } }) } }), error => error.code === expected && !error.message.includes('private-fixture-key'))
  }
})

test('host and management normalize identical model IDs and never expose reflected credentials', async () => {
  const models = await queryUAModels({ baseURL: 'https://fixture.example', protocol: 'responses', auth: { source: 'stored', mode: 'bearer', key: 'private-fixture-key' } }, {
    fetchImpl: async () => Response.json({ data: [{ id: ' gpt-one ', name: 'One' }, { id: 'gpt-one' }, { id: 'x'.repeat(257) }, { id: 'bad\u0085model' }, { id: 'private-fixture-key' }, { id: 'claude-two', name: 'private-fixture-key' }] }),
  })
  assert.deepEqual(models.map(model => model.id), ['gpt-one', 'claude-two'])
  assert.ok(!JSON.stringify(models).includes('private-fixture-key'))
})
