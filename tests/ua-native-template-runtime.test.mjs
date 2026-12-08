import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from './harness.mjs'
import { tempDir } from './scratch.mjs'
import { listenLoopback } from './loopback.mjs'
import { createUAPlugin } from '../src/ua-plugin.mjs'
import { createUAStore, resolveTemplate } from '../src/ua-store.mjs'

function webTemplate(id = 'custom.native-loopback', userAgent = 'webua-loopback/1') {
  return { schemaVersion: 1, id, name: '原生运行时模板', kind: 'custom', revision: 1, protocols: ['anthropic'], operations: ['messages', 'count_tokens'],
    identity: { mode: 'preserve', detector: 'none', session: 'off' }, headers: [{ name: 'user-agent', action: 'set', value: userAgent }, { name: 'x-webua-selected', action: 'set', value: userAgent }], body: {} }
}

async function fixture(t, { siteId = '' } = {}) {
  const root = tempDir(t, 'native-template-runtime')
  const requests = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push({ url: req.url, headers: req.headers, body })
    res.setHeader('content-type', 'application/json')
    res.end(req.method === 'GET' ? '{"data":[{"id":"gpt-template-route"},{"id":"claude-template-route"}]}' : '{"id":"native-loopback","content":[]}')
  })
  const address = await listenLoopback(server)
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const baseURL = `http://127.0.0.1:${address.port}`
  const store = createUAStore(join(root, 'ua-pro.json'))
  await store.initialize()
  const auths = {}
  const hooks = await createUAPlugin({ directory: root, magpie: {} }, { uaFile: store.path, profileFile: join(root, 'profile.json') }, {
    uaStore: store, readHostAuth: async () => auths, startScheduler: () => {},
  }, siteId)
  const provider = siteId ? `ua-pro-${siteId}` : 'ua-pro'
  return { store, hooks, auths, provider, baseURL, requests }
}

function savedAuth(baseURL, uaTemplate, token = 'native-selection-fixture', protocol = 'anthropic', key = 'sk-native-runtime-virtual') {
  return { type: 'api', key, metadata: { baseURL, uaTemplate, protocol, uaTemplateSelectionId: token } }
}

async function send(f, account, model = 'gpt-template-route', body) {
  const loader = await f.hooks.auth.loader(async () => f.auths[account], {})
  const payload = body ?? JSON.stringify({ model, max_tokens: 64, system: [{ type: 'text', text: '保留系统提示' }], messages: [{ role: 'user', content: '原样保留' }], tools: [{ name: 'fixture', input_schema: { type: 'object' } }], stream: false })
  const response = await loader.fetch(f.baseURL + '/v1/messages', { method: 'POST', headers: { 'user-agent': 'magpie/template-test', 'content-type': 'application/json' }, body: payload })
  assert.equal(response.status, 200)
  await response.text()
  return payload
}

test('主池原生模板选择在模型 SDK 和真实回环推理请求中按精确版本生效', async t => {
  const f = await fixture(t)
  await f.store.saveTemplate({ template: webTemplate() })
  const first = (await f.store.snapshot()).templates.find(item => item.id === 'custom.native-loopback')
  await f.store.saveTemplate({ template: { ...first, headers: [{ name: 'user-agent', action: 'set', value: 'webua-loopback/2' }] }, expectedRevision: 1 })
  f.auths[f.provider] = savedAuth(f.baseURL, 'template:custom.native-loopback@1')
  const models = await f.hooks.provider.models({}, { auth: f.auths[f.provider] })
  assert.equal(models['gpt-template-route'].api.npm, '@ai-sdk/anthropic')
  assert.equal(models['gpt-template-route'].api.url, f.baseURL + '/v1')
  const body = await send(f, f.provider)
  assert.equal(f.requests.at(-1).headers['user-agent'], 'webua-loopback/1')
  assert.equal(f.requests.at(-1).headers['x-api-key'], 'sk-native-runtime-virtual')
  assert.equal(f.requests.at(-1).headers.authorization, undefined)
  assert.equal(f.requests.at(-1).body, body)
  const snapshot = await f.store.snapshot({ secrets: true })
  assert.deepEqual(snapshot.connections[0].binding, { mode: 'template', id: first.id, revision: 1 })
  assert.equal(snapshot.connections[0].auth.account, f.provider)
  assert.ok(!JSON.stringify(snapshot).includes('sk-native-runtime-virtual'))
})

test('独立供应商原生账号采用自己的 Key 和模板，已保存站点连接不替代其登录选择', async t => {
  const f = await fixture(t, { siteId: 'template-site' })
  const old = await f.store.saveConnection({ connection: { name: '站点已有连接', baseURL: f.baseURL, siteId: 'template-site', independent: true, protocol: 'responses', auth: { source: 'stored', mode: 'bearer', key: 'sk-site-stored-virtual' } } })
  await f.store.saveTemplate({ template: webTemplate() })
  f.auths[f.provider] = savedAuth(f.baseURL, 'template:custom.native-loopback@1', 'independent-native-choice', 'anthropic', 'sk-site-native-virtual')
  const models = await f.hooks.provider.models({}, { auth: f.auths[f.provider] })
  assert.equal(models['gpt-template-route'].api.npm, '@ai-sdk/anthropic')
  await send(f, f.provider)
  assert.equal(f.requests.at(-1).headers['user-agent'], 'webua-loopback/1')
  assert.equal(f.requests.at(-1).headers['x-api-key'], 'sk-site-native-virtual')
  const snapshot = await f.store.snapshot({ secrets: true })
  assert.deepEqual(snapshot.connections.find(item => item.id === old.connection.id).binding, old.connection.binding)
  assert.equal(snapshot.connections.find(item => item.auth.source === 'host').independent, true)
})

test('同地址和同 Key 的两个原生账号仍按登录选择标识隔离模板', async t => {
  const f = await fixture(t)
  await f.store.saveTemplate({ template: webTemplate('custom.account-a', 'account-a/1') })
  await f.store.saveTemplate({ template: webTemplate('custom.account-b', 'account-b/1') })
  const key = 'sk-shared-native-virtual'
  f.auths[f.provider] = savedAuth(f.baseURL, 'template:custom.account-a@1', 'account-a-selection', 'anthropic', key)
  f.auths[f.provider + '#two'] = savedAuth(f.baseURL, 'template:custom.account-b@1', 'account-b-selection', 'anthropic', key)
  await send(f, f.provider)
  assert.equal(f.requests.at(-1).headers['user-agent'], 'account-a/1')
  await send(f, f.provider + '#two')
  assert.equal(f.requests.at(-1).headers['user-agent'], 'account-b/1')
  const connections = (await f.store.snapshot()).connections
  assert.equal(connections.length, 2)
  assert.notEqual(connections[0].id, connections[1].id)
  assert.deepEqual(new Set(connections.map(item => item.auth.account)), new Set(Object.keys(f.auths)))
})

test('旧原生账号保留已有连接和 WebUI 应用版本，无模板 metadata 不会改成新默认', async t => {
  const f = await fixture(t)
  await f.store.saveTemplate({ template: webTemplate() })
  f.auths[f.provider] = { type: 'api', key: 'sk-legacy-native-virtual', metadata: { endpoint: f.baseURL } }
  await send(f, f.provider, 'claude-template-route')
  let snapshot = await f.store.snapshot()
  await f.store.applyBinding({ connectionIds: [snapshot.connections[0].id], binding: { mode: 'template', id: 'custom.native-loopback', revision: 1 }, expectedGeneration: snapshot.generation })
  await send(f, f.provider, 'claude-template-route')
  assert.equal(f.requests.at(-1).headers['user-agent'], 'webua-loopback/1')
  snapshot = await f.store.snapshot()
  assert.equal(snapshot.connections.length, 1)
  assert.equal(snapshot.connections[0].binding.id, 'custom.native-loopback')
})

test('明确重新登录旧账号的新模板覆盖旧模型绑定且只影响该账号，后续 WebUI 应用持续生效', async t => {
  const f = await fixture(t)
  await f.store.saveTemplate({ template: webTemplate() })
  await f.store.saveTemplate({ template: webTemplate('custom.reselected', 'reselected/1') })
  f.auths[f.provider] = { type: 'api', key: 'sk-relogin-virtual', metadata: { baseURL: f.baseURL } }
  await f.hooks.auth.loader(async () => f.auths[f.provider], {})
  let snapshot = await f.store.snapshot()
  const id = snapshot.connections[0].id
  await f.store.applyModelRoute({ connectionId: id, model: 'gpt-template-route', protocol: 'responses', binding: { mode: 'template', id: 'builtin.codex', revision: 1 }, expectedGeneration: snapshot.generation })
  f.auths[f.provider] = savedAuth(f.baseURL, 'template:custom.native-loopback@1', 'login-new-selection', 'anthropic', 'sk-relogin-virtual')
  await send(f, f.provider)
  assert.equal(f.requests.at(-1).headers['user-agent'], 'webua-loopback/1')
  snapshot = await f.store.snapshot()
  assert.equal(snapshot.connections.length, 1)
  assert.equal(snapshot.connections[0].id, id)
  assert.deepEqual(snapshot.connections[0].modelBindings, {})
  assert.deepEqual(snapshot.connections[0].modelProtocols, {})
  const unchanged = structuredClone(snapshot)
  await send(f, f.provider)
  assert.deepEqual(await f.store.snapshot(), unchanged)
  await f.store.applyBinding({ connectionIds: [id], binding: { mode: 'template', id: 'custom.reselected', revision: 1 }, expectedGeneration: unchanged.generation })
  await send(f, f.provider)
  assert.equal(f.requests.at(-1).headers['user-agent'], 'reselected/1')
})

test('原生账号选择已不存在的版本时模型与推理安全失败，连接不写入且不回退 auto', async t => {
  const f = await fixture(t)
  f.auths[f.provider] = savedAuth(f.baseURL, 'template:custom.missing@3')
  await assert.rejects(f.hooks.auth.loader(async () => f.auths[f.provider], {}), /模板.*(?:不存在|缺失)/)
  await assert.rejects(f.hooks.provider.models({}, { auth: f.auths[f.provider] }), /模板.*(?:不存在|缺失)/)
  assert.equal(f.requests.length, 0)
  assert.equal((await f.store.snapshot()).connections.length, 0)
})

test('原生 metadata 的协议与所选模板不匹配时不能建立连接或发出请求', async t => {
  const f = await fixture(t)
  await f.store.saveTemplate({ template: webTemplate() })
  f.auths[f.provider] = savedAuth(f.baseURL, 'template:custom.native-loopback@1', 'bad-protocol-choice', 'responses')
  await assert.rejects(f.hooks.auth.loader(async () => f.auths[f.provider], {}), /协议/)
  assert.equal(f.requests.length, 0)
  assert.equal((await f.store.snapshot()).connections.length, 0)
})

test('已应用版本归档后原账号继续用原版本，新模板修订不会替换它', async t => {
  const f = await fixture(t)
  const first = await f.store.saveTemplate({ template: webTemplate() })
  f.auths[f.provider] = savedAuth(f.baseURL, 'template:custom.native-loopback@1')
  await send(f, f.provider)
  await f.store.saveTemplate({ template: { ...first.template, headers: [{ name: 'user-agent', action: 'set', value: 'webua-loopback/2' }] }, expectedRevision: 1 })
  await f.store.archiveTemplate({ id: first.template.id })
  await send(f, f.provider)
  assert.equal(f.requests.at(-1).headers['user-agent'], 'webua-loopback/1')
  const snapshot = await f.store.snapshot()
  assert.equal(resolveTemplate(snapshot, snapshot.connections[0], 'anthropic').revision, 1)
})

test('同一账号并发首次模型与请求绑定不会用旧 snapshot 互相覆盖', async t => {
  const f = await fixture(t)
  await f.store.saveTemplate({ template: webTemplate() })
  f.auths[f.provider] = savedAuth(f.baseURL, 'template:custom.native-loopback@1')
  const [models] = await Promise.all([
    f.hooks.provider.models({}, { auth: f.auths[f.provider] }),
    f.hooks.auth.loader(async () => f.auths[f.provider], {}),
    f.hooks.auth.loader(async () => f.auths[f.provider], {}),
  ])
  assert.equal(models['gpt-template-route'].api.npm, '@ai-sdk/anthropic')
  const snapshot = await f.store.snapshot()
  assert.equal(snapshot.connections.length, 1)
  assert.equal(snapshot.connections[0].revision, 1)
  assert.deepEqual(snapshot.connections[0].binding, { mode: 'template', id: 'custom.native-loopback', revision: 1 })
})

test('原生显式 passthrough 不应用任何默认模板', async t => {
  const f = await fixture(t)
  f.auths[f.provider] = savedAuth(f.baseURL, 'passthrough', 'native-passthrough', 'auto')
  await send(f, f.provider, 'claude-template-route')
  assert.equal(f.requests.at(-1).headers['user-agent'], 'magpie/template-test')
  const snapshot = await f.store.snapshot()
  assert.deepEqual(snapshot.connections[0].binding, { mode: 'passthrough' })
})
