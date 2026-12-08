import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createUAPlugin } from '../src/ua-plugin.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { connectionHostView, hostSyncDetails } from '../ui/pro.js'
import { tempDir } from './scratch.mjs'

const OLD = 'https://old.example.invalid/v1', NEW = 'https://new.example.invalid/v1'

// A native Magpie account: its upstream Key lives only in the host, never in UA PRO.
async function fixture(t) {
  const root = tempDir(t, 'host-native-stale')
  const store = createUAStore(join(root, 'ua-pro.json'))
  await store.initialize()
  const auths = { 'ua-pro#native': { type: 'api', key: 'sk-native-fixture', accountId: 'Native', metadata: { baseURL: OLD } } }
  const removed = []
  let service
  const hooks = await createUAPlugin({ directory: root, magpie: {}, client: { auth: {
    set: async ({ path, body }) => { auths[path.id] = structuredClone(body); return { data: true } },
    remove: async ({ path }) => { removed.push(path.id); delete auths[path.id]; return { data: true } },
  } } }, { uaFile: store.path, profileFile: join(root, 'profile.json') }, {
    uaStore: store, readHostAuth: async () => auths, startScheduler: () => {},
    startSetup: async options => { service = options.uaService; return { url: 'http://127.0.0.1:12345/session/', finished: Promise.resolve({ status: 'cancelled' }), close: async () => {} } },
    fetchImpl: async () => Response.json({ data: [] }),
  })
  await hooks.auth.methods[1].authorize()
  const old = (await service.state()).connections.find(item => item.baseURL === OLD)
  assert.equal(old.auth.source, 'host')
  return { auths, removed, old, get service() { return service } }
}

const statusOf = (state, id) => state.runtime.connections.find(item => item.connectionId === id)

test('deleting the old connection of a native account that moved upstream keeps the live host account', async t => {
  const f = await fixture(t)
  f.auths['ua-pro#native'].metadata.baseURL = NEW
  const state = await f.service.state()
  const live = state.connections.find(item => item.baseURL === NEW)
  assert.equal(statusOf(state, live.id).status, 'registered')
  const stale = state.connections.find(item => item.id === f.old.id)
  await f.service.execute('connections/remove', { id: stale.id, expectedRevision: stale.revision })
  assert.deepEqual(f.removed, [])
  assert.equal(f.auths['ua-pro#native'].key, 'sk-native-fixture')
  assert.equal(statusOf(await f.service.state(), live.id).status, 'registered')
})

test('deleting a native connection that still owns its host account removes that account as before', async t => {
  const f = await fixture(t)
  await f.service.execute('connections/remove', { id: f.old.id, expectedRevision: f.old.revision })
  assert.deepEqual(f.removed, ['ua-pro#native'])
})

test('sync names each stale native connection and says why syncing cannot restore it', async t => {
  for (const [change, pattern] of [
    [auths => { delete auths['ua-pro#native'] }, /Magpie 中已没有宿主账号 ua-pro#native.*同步无法恢复.*删除这个连接/],
    [auths => { auths['ua-pro#native'].metadata.baseURL = NEW }, /宿主账号 ua-pro#native 已改用其他上游地址.*删除它不影响该宿主账号/],
    [auths => { auths['ua-pro#native'].key = '' }, /宿主账号 ua-pro#native 缺少可用的 API Key 或上游地址.*在 Magpie 重新登录/],
  ]) {
    const f = await fixture(t)
    change(f.auths)
    const result = await f.service.execute('connections/sync', {})
    const stale = result.connections.find(item => item.connectionId === f.old.id)
    assert.equal(stale.status, 'signed-out')
    assert.equal(stale.name, 'Native')
    assert.match(stale.message, pattern)
    assert.ok(!JSON.stringify(result).includes('sk-native-fixture'))
    assert.match(hostSyncDetails(result), new RegExp(`^Native（${f.old.id.replace('.', '\\.')}）: `))
  }
})

test('a stale native connection card points to Magpie or deletion instead of the sync button', () => {
  const message = '宿主账号 ua-pro#native 已改用其他上游地址，这个连接是旧地址的记录，同步不会更新；删除它不影响该宿主账号'
  for (const status of ['signed-out', 'unregistered']) {
    const view = connectionHostView({ runtime: { mode: 'host', connections: [{ connectionId: 'host.x', status, provider: 'ua-pro', message }] } },
      { id: 'host.x', auth: { source: 'host', account: 'ua-pro#native' } })
    assert.equal(view.label, '宿主账号已失效')
    assert.equal(view.detail, message)
  }
  const stored = connectionHostView({ runtime: { mode: 'host', connections: [{ connectionId: 'one', status: 'signed-out', provider: 'ua-pro' }] } }, { id: 'one', auth: { source: 'stored' } })
  assert.match(stored.detail, /同步到宿主/)
})
