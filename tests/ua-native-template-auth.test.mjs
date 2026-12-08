import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from './harness.mjs'
import { tempDir } from './scratch.mjs'
import { createUAPlugin } from '../src/ua-plugin.mjs'
import { createUAStore } from '../src/ua-store.mjs'

function template(id = 'custom.native-auth', protocols = ['anthropic']) {
  const operations = { anthropic: 'messages', responses: 'responses', 'chat-completions': 'chat/completions', gemini: 'generateContent' }
  return { schemaVersion: 1, id, name: '已保存 WebUA 模板', kind: 'custom', revision: 1, protocols,
    operations: protocols.map(protocol => operations[protocol]), identity: { mode: 'preserve', detector: 'none', session: 'off' },
    headers: [{ name: 'user-agent', action: 'set', value: 'native-auth-fixture/1' }], body: {} }
}

async function fixture(t) {
  const root = tempDir(t, 'native-template-auth')
  const store = createUAStore(join(root, 'ua-pro.json'))
  await store.initialize()
  let networkCalls = 0
  const hooks = await createUAPlugin({ directory: root, magpie: {} }, { uaFile: store.path, profileFile: join(root, 'profile.json') }, {
    uaStore: store, readHostAuth: async () => ({}), startScheduler: () => {},
    fetchImpl: async () => { networkCalls++; throw new Error('模板选择不能发网络请求') },
  })
  return { root, store, hooks, method: hooks.auth.methods[0], get networkCalls() { return networkCalls } }
}

// Mirrors host.js save(): inputs are merged before result.metadata, then serialized.
function hostSaved(inputs, result, legacyKey) {
  return JSON.parse(JSON.stringify({ type: 'api', key: result.key ?? legacyKey, metadata: { ...inputs, ...result.metadata } }))
}

const inputs = { baseURL: 'http://127.0.0.1:41991/v1', upstreamKey: 'sk-native-auth-virtual', uaTemplate: 'template:custom.native-auth@1' }

test('原生 API key 登录按地址、隐藏 Key、动态模板的顺序提问且不访问网络', async t => {
  const f = await fixture(t)
  assert.equal(f.method.type, 'api')
  assert.equal(f.method.label, '连接上游 API key')
  assert.equal(f.method.keyless, true)
  assert.equal(typeof f.method.authorize, 'function')
  assert.equal((await f.method.ask({})).key, 'baseURL')
  const key = await f.method.ask({ baseURL: inputs.baseURL })
  assert.equal(key.key, 'upstreamKey')
  assert.equal(key.type, 'password')
  assert.equal(f.method.prompts.find(item => item.key === 'upstreamKey').type, 'password')
  const question = await f.method.ask({ baseURL: inputs.baseURL, upstreamKey: inputs.upstreamKey })
  assert.equal(question.key, 'uaTemplate')
  assert.equal(question.type, 'select')
  assert.ok(!JSON.stringify(question).includes(inputs.upstreamKey))
  assert.equal(await f.method.ask({ ...inputs, uaTemplate: 'auto' }), null)
  assert.equal(f.networkCalls, 0)
})

test('同一个已加载登录方法立即列出 WebUI 新保存的自定义模板和每个精确版本', async t => {
  const f = await fixture(t)
  const current = { baseURL: inputs.baseURL, upstreamKey: inputs.upstreamKey }
  assert.ok(!(await f.method.ask(current)).options.some(item => item.value === inputs.uaTemplate))
  const saved = await f.store.saveTemplate({ template: template() })
  const first = await f.method.ask(current)
  assert.ok(first.options.some(item => item.value === inputs.uaTemplate && item.label.includes('@1')))
  await f.store.saveTemplate({ template: { ...saved.template, headers: [{ name: 'user-agent', action: 'set', value: 'native-auth-fixture/2' }] }, expectedRevision: 1 })
  await f.store.saveTemplate({ template: template('custom.same-name') })
  const updated = await f.method.ask(current)
  for (const value of [inputs.uaTemplate, 'template:custom.native-auth@2', 'template:custom.same-name@1', 'template:builtin.claude-code@1', 'template:builtin.claude-code@2']) {
    assert.ok(updated.options.some(item => item.value === value), value)
  }
  assert.equal(new Set(updated.options.map(item => item.label)).size, updated.options.length)
  assert.equal(f.networkCalls, 0)
})

test('原生 authorize 精确固定模板和协议，按真实宿主的合并顺序落盘时 Key 仅存一次', async t => {
  const f = await fixture(t)
  await f.store.saveTemplate({ template: template() })
  const original = structuredClone(inputs)
  const result = await f.method.authorize(inputs)
  assert.equal(result.type, 'success')
  assert.equal(result.key, inputs.upstreamKey)
  const auth = hostSaved(inputs, result)
  assert.equal(auth.metadata.baseURL, inputs.baseURL)
  assert.equal(auth.metadata.uaTemplate, inputs.uaTemplate)
  assert.equal(auth.metadata.protocol, 'anthropic')
  assert.match(auth.metadata.uaTemplateSelectionId, /^[A-Za-z0-9._-]+$/)
  assert.equal(Object.hasOwn(auth.metadata, 'upstreamKey'), false)
  assert.equal(JSON.stringify(auth).split(inputs.upstreamKey).length - 1, 1)
  assert.deepEqual(inputs, original)
  assert.ok(!JSON.stringify(await f.store.snapshot({ secrets: true })).includes(inputs.upstreamKey))
  assert.equal(f.networkCalls, 0)
})

test('每次明确登录都有独立选择标识，同 Key 同地址也不会混淆两个账号', async t => {
  const f = await fixture(t)
  const choice = { ...inputs, uaTemplate: 'template:builtin.claude-code@2' }
  const one = await f.method.authorize(choice)
  const two = await f.method.authorize(choice)
  assert.equal(one.type, 'success')
  assert.equal(two.type, 'success')
  assert.notEqual(one.metadata.uaTemplateSelectionId, two.metadata.uaTemplateSelectionId)
})

test('已归档模板不供新登录选择，点击旧选项也不能悄悄切换到 auto 或其他版本', async t => {
  const f = await fixture(t)
  await f.store.saveTemplate({ template: template() })
  await f.store.archiveTemplate({ id: 'custom.native-auth' })
  const prompt = await f.method.ask({ baseURL: inputs.baseURL, upstreamKey: inputs.upstreamKey })
  assert.ok(!prompt.options.some(item => item.value === inputs.uaTemplate))
  const result = await f.method.authorize(inputs)
  assert.equal(result.type, 'failed')
  assert.match(result.error, /归档/)
  assert.equal(result.key, undefined)
  assert.equal((await f.store.snapshot()).connections.length, 0)
})

test('拒绝缺失、拼错、损坏或不存在的模板版本，错误不回显 Key', async t => {
  const f = await fixture(t)
  await f.store.saveTemplate({ template: template() })
  for (const uaTemplate of [undefined, '', 'Claude Code', 'builtin.claude-code', 'template:custom.native-auth@0', 'template:custom.native-auth@9007199254740992', 'template:custom.native-auth@999', 'template:custom.unknown@1']) {
    const result = await f.method.authorize({ ...inputs, uaTemplate })
    assert.equal(result.type, 'failed', String(uaTemplate))
    assert.ok(!JSON.stringify(result).includes(inputs.upstreamKey))
    assert.equal(result.key, undefined)
  }
  assert.equal(f.networkCalls, 0)
})

test('单协议模板固定该协议并拒绝不兼容的显式协议', async t => {
  const f = await fixture(t)
  await f.store.saveTemplate({ template: template() })
  const result = await f.method.authorize({ ...inputs, uaProtocol: 'responses' })
  assert.equal(result.type, 'failed')
  assert.match(result.error, /协议/)
})

test('多协议模板继续用原生 select 明确选择上游协议并从 metadata 移除临时答案', async t => {
  const f = await fixture(t)
  await f.store.saveTemplate({ template: template('custom.multi-native', ['anthropic', 'responses']) })
  const selected = { ...inputs, uaTemplate: 'template:custom.multi-native@1' }
  const question = await f.method.ask(selected)
  assert.equal(question.key, 'uaProtocol')
  assert.equal(question.type, 'select')
  assert.deepEqual(question.options.map(item => item.value).sort(), ['anthropic', 'responses'])
  assert.equal((await f.method.authorize(selected)).type, 'failed')
  assert.equal((await f.method.authorize({ ...selected, uaProtocol: 'gemini' })).type, 'failed')
  const complete = { ...selected, uaProtocol: 'responses' }
  assert.equal(await f.method.ask(complete), null)
  const result = await f.method.authorize(complete)
  assert.equal(result.type, 'success')
  const auth = hostSaved(complete, result)
  assert.equal(auth.metadata.protocol, 'responses')
  assert.equal(Object.hasOwn(auth.metadata, 'uaProtocol'), false)
  assert.equal(Object.hasOwn(auth.metadata, 'upstreamKey'), false)
})

test('旧版 inputs.baseURL 加独立 key RPC 仍成功且不覆盖旧账号已应用模板', async t => {
  const f = await fixture(t)
  const legacy = { baseURL: inputs.baseURL }
  const result = await f.method.authorize(legacy)
  assert.equal(result.type, 'success')
  assert.equal(result.key, undefined)
  const auth = hostSaved(legacy, result, 'sk-legacy-rpc-virtual')
  assert.equal(auth.key, 'sk-legacy-rpc-virtual')
  assert.equal(auth.metadata.baseURL, legacy.baseURL)
  assert.equal(Object.hasOwn(auth.metadata, 'uaTemplate'), false)
  assert.equal(Object.hasOwn(auth.metadata, 'uaTemplateSelectionId'), false)
})

test('地址与隐藏 Key 在提交前校验，错误不包含凭据或非法目标', async t => {
  const f = await fixture(t)
  const address = f.method.prompts.find(item => item.key === 'baseURL')
  const key = f.method.prompts.find(item => item.key === 'upstreamKey')
  assert.equal(address.validate(inputs.baseURL), undefined)
  assert.equal(key.validate(inputs.upstreamKey), undefined)
  for (const upstreamKey of ['', '   ', 'virtual\r\nmalformed', 'x'.repeat(16385)]) {
    assert.equal(typeof key.validate(upstreamKey), 'string')
    assert.equal((await f.method.authorize({ ...inputs, upstreamKey, uaTemplate: 'auto' })).type, 'failed')
  }
  for (const baseURL of ['http://remote.invalid', 'https://fixture.invalid/v1/messages', 'https://user:virtual@fixture.invalid', 'https://fixture.invalid?key=virtual']) {
    assert.equal(typeof address.validate(baseURL), 'string')
    const result = await f.method.authorize({ ...inputs, baseURL, uaTemplate: 'auto' })
    assert.equal(result.type, 'failed')
    assert.ok(!JSON.stringify(result).includes(inputs.upstreamKey))
  }
  assert.equal(f.networkCalls, 0)
})

export { template }
