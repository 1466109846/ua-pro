import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { join } from 'node:path'
import { test } from './harness.mjs'
import { tempDir } from './scratch.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { createUAPlugin } from '../src/ua-plugin.mjs'

// Model discovery and authorization can run in different host proxy contexts.
test('management refresh reuses the discovered connection network context without crossing credentials', async t => {
  const root = tempDir(t, 'proxy-context')
  const store = createUAStore(join(root, 'ua.json'))
  await store.initialize()
  const { connection } = await store.saveConnection({ connection: { name: 'Account proxy', baseURL: 'https://fixture.example/v1', protocol: 'auto', auth: { source: 'stored', mode: 'api-key', key: 'proxy-fixture-key' } } })
  const via = new AsyncLocalStorage()
  const routes = []
  const auths = {}
  let service
  const hooks = await createUAPlugin({ magpie: {}, client: { auth: { set: async ({ path, body }) => { auths[path.id] = body; return { data: true } } } } }, {}, {
    uaStore: store, legacyStore: { path: join(root, 'profile.json'), load: async () => null }, readHostAuth: async () => auths, startScheduler: () => {},
    fetchImpl: async (_url, init) => {
      routes.push({ route: via.getStore(), key: init.headers.get('authorization') })
      if (via.getStore() !== 'account-proxy') throw Object.assign(new Error('fixture refused direct route'), { code: 'ECONNREFUSED' })
      return Response.json({ data: [{ id: 'gpt-proxy-model' }] })
    },
    startSetup: async options => { service = options.uaService; return { url: 'http://127.0.0.1:32123/fixture/', finished: Promise.resolve({ status: 'managed' }), close: async () => {} } },
  })
  await hooks.config({})
  await via.run('account-proxy', () => hooks.provider.models({}, { auth: Object.values(auths)[0] }))
  await via.run('management-default', () => hooks.auth.methods[1].authorize())
  const result = await via.run('management-default', () => service.execute('connections/models', { connection, expectedRevision: connection.revision, confirmNetwork: true }))
  assert.equal(result.source, 'upstream', 'must perform a live request through the known account route')
  assert.equal(result.cached, false)
  assert.deepEqual(routes.map(item => item.route), ['account-proxy', 'account-proxy'])
  assert.deepEqual(routes.map(item => item.key), ['Bearer proxy-fixture-key', 'Bearer proxy-fixture-key'])
  const checked = await via.run('management-default', () => service.execute('test', { kind: 'check', connectionId: connection.id, confirmNetwork: true }))
  assert.equal(checked.result.status, 'passed')
  assert.equal(routes.at(-1).route, 'account-proxy')
  await assert.rejects(via.run('management-default', () => service.execute('connections/models', { connection: { ...connection, auth: { ...connection.auth, key: 'different-key' } }, confirmNetwork: true })), /连接/)
  assert.equal(routes.at(-1).route, 'management-default')
})
