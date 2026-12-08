import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from './harness.mjs'
import { SDK_BY_PROTOCOL, PATHS, protocolForModel, siteRoot, apiBase, operationURL } from '../lib/ua-protocol.mjs'
import { createTestPlan, createTestSample, validateTestSample } from '../lib/ua-test-plan.mjs'

const codex = { schemaVersion: 1, id: 'builtin.codex', name: 'Codex', revision: 1, kind: 'builtin', protocols: ['responses'], operations: ['responses'], headers: [], body: {} }
const claude = { schemaVersion: 1, id: 'builtin.claude-code', name: 'Claude Code', revision: 1, kind: 'builtin', protocols: ['anthropic'], operations: ['messages', 'count_tokens'], headers: [], body: {} }
const claude2 = { ...claude, revision: 2, identity: { version: '2.1.329' } }
const custom = { ...claude, id: 'custom.claude', name: '工作模板', revision: 3, kind: 'custom', operations: ['messages'] }
const antigravity = { schemaVersion: 1, id: 'builtin.antigravity', name: 'Antigravity CLI', revision: 1, kind: 'builtin', protocols: ['gemini'], operations: ['generateContent', 'streamGenerateContent', 'countTokens'], headers: [], body: {} }
const autoBinding = () => ({ mode: 'auto', resolvedVersions: { responses: { id: codex.id, revision: 1 }, anthropic: { id: claude.id, revision: 1 } } })
const fixture = () => ({
  snapshot: { templates: structuredClone([codex, claude, custom, { ...claude, revision: 9, archived: true }, claude2, antigravity]) },
  connection: { id: 'connection-a', name: '测试连接', baseURL: 'https://upstream.invalid/proxy/v1', protocol: 'auto', apiPaths: {}, modelProtocols: {}, modelBindings: {}, binding: autoBinding(), auth: { key: 'fixture-only-do-not-copy', value: 'fixture-only-value' } },
})
const invalid = (field, message) => error => {
  assert.equal(error.status, 400)
  assert.equal(error.code, 'test-plan-invalid')
  assert.equal(Object.keys(error.fields).length, 1)
  if (field) assert.equal(Object.keys(error.fields)[0], field)
  assert.equal(Object.values(error.fields)[0], error.message)
  if (message) assert.match(error.message, message)
  return true
}
const freeze = object => {
  if (object && typeof object === 'object') {
    Object.values(object).forEach(freeze)
    Object.freeze(object)
  }
  return object
}

test('protocol primitives preserve runtime routing and exact connection root', () => {
  assert.equal(SDK_BY_PROTOCOL.anthropic, '@ai-sdk/anthropic')
  assert.equal(PATHS.gemini, '/v1beta')
  for (const [model, protocol] of [['claude-x', 'anthropic'], ['anthropic/other', 'anthropic'], ['gpt-5', 'responses'], ['o3', 'responses'], ['org/gemini-2', 'gemini'], ['other', 'chat-completions']]) {
    assert.equal(protocolForModel({ protocol: 'auto' }, model), protocol)
  }
  assert.equal(protocolForModel({ modelProtocols: { special: 'responses' }, protocol: 'anthropic' }, 'special'), 'responses')
  assert.equal(protocolForModel({}), 'chat-completions')
  assert.throws(() => protocolForModel({ protocol: 'unknown' }), /不支持/)
  assert.equal(siteRoot('https://upstream.invalid/proxy/v1///'), 'https://upstream.invalid/proxy')
  assert.equal(apiBase({ baseURL: 'https://upstream.invalid/proxy/v1beta', apiPaths: { anthropic: '/custom/v2/' } }, 'anthropic'), 'https://upstream.invalid/proxy/custom/v2')
  assert.equal(operationURL({ baseURL: 'https://upstream.invalid' }, 'anthropic', 'count_tokens', 'claude-x'), 'https://upstream.invalid/v1/messages/count_tokens')
  assert.equal(operationURL({ baseURL: 'https://upstream.invalid' }, 'gemini', 'countTokens', 'team/model'), 'https://upstream.invalid/v1beta/models/team%2Fmodel:countTokens')
  assert.throws(() => operationURL({ baseURL: 'https://upstream.invalid' }, 'gemini', 'messages', 'x'), /操作/)
  assert.throws(() => operationURL({ baseURL: 'https://upstream.invalid' }, 'responses', '../messages', 'x'), /操作/)
  assert.throws(() => createTestPlan({ ...fixture(), model: 'claude-x', apiPath: '/v1/messages' }), invalid('apiPath', /根路径/))
})

test('URLs reject remote HTTP, credentials, query/hash, and unsafe API paths without HTTP', () => {
  for (const baseURL of ['bad', 'http://upstream.invalid', 'ftp://upstream.invalid', 'https://user:password@upstream.invalid', 'https://upstream.invalid/?x=1', 'https://upstream.invalid/#x']) {
    assert.throws(() => siteRoot(baseURL))
    const options = fixture()
    options.connection.baseURL = baseURL
    assert.throws(() => createTestPlan({ ...options, model: 'gpt-5' }), invalid())
  }
  for (const baseURL of ['http://localhost:1234', 'http://127.0.0.1:1234', 'http://[::1]:1234']) assert.equal(siteRoot(baseURL), baseURL)
  for (const apiPath of ['https://other.invalid/v1', '//other.invalid', '/v1//proxy', '/v1/../admin', '/%2e%2e/admin', '/v1?x=1', '/v1#x', '/v1\\admin', 'v1', null, 5]) {
    assert.throws(() => createTestPlan({ ...fixture(), model: 'gpt-5', apiPath }), invalid('apiPath'))
  }
  assert.throws(() => apiBase({ baseURL: 'https://upstream.invalid', apiPaths: { responses: '/bad?x' } }, 'responses'), /根路径/)
})

test('infer plan uses actual API paths, exposes no credentials, and supports one-test override', () => {
  const options = fixture()
  options.connection.apiPaths.responses = '/openai/v2/'
  Object.defineProperty(options.connection, 'auth', { get() { assert.fail('plan must not read credentials') } })
  const plan = createTestPlan({ ...options, model: 'gpt-5' })
  assert.equal(plan.kind, 'infer')
  assert.equal(plan.connectionId, 'connection-a')
  assert.equal(plan.connectionName, '测试连接')
  assert.equal(plan.protocol, 'responses')
  assert.equal(plan.operation, 'responses')
  assert.equal(plan.method, 'POST')
  assert.equal(plan.url, 'https://upstream.invalid/proxy/openai/v2/responses')
  assert.equal(plan.templateId, codex.id)
  assert.equal(plan.revision, 1)
  assert.equal(plan.templateMode, 'binding')
  assert.equal(plan.resolution.mode, 'binding')
  assert.deepEqual(plan.warnings, [])
  assert.ok(!Object.hasOwn(plan, 'connection'))
  assert.ok(!Object.hasOwn(plan, 'auth'))
  const override = createTestPlan({ ...options, model: 'gpt-5', apiPath: '/test-v3' })
  assert.equal(override.url, 'https://upstream.invalid/proxy/test-v3/responses')
  assert.equal(options.connection.apiPaths.responses, '/openai/v2/')
  assert.equal(createTestPlan({ ...options, model: 'gpt-5', apiPath: '/' }).url, 'https://upstream.invalid/proxy/responses')
})

test('check is model-free GET using connection default protocol, without resolving templates', () => {
  const options = fixture()
  options.connection.protocol = 'gemini'
  options.connection.apiPaths.gemini = '/google/custom'
  options.connection.binding = { mode: 'template', id: 'missing', revision: 999 }
  const plan = createTestPlan({ ...options, kind: 'check', protocol: 'anthropic', stream: true })
  assert.equal(plan.model, '')
  assert.equal(plan.protocol, 'gemini')
  assert.equal(plan.operation, 'models')
  assert.equal(plan.method, 'GET')
  assert.equal(plan.stream, false)
  assert.equal(plan.template, null)
  assert.equal(plan.templateId, null)
  assert.equal(plan.revision, null)
  assert.equal(plan.url, 'https://upstream.invalid/proxy/google/custom/models')
  options.connection.protocol = 'auto'
  assert.equal(createTestPlan({ ...options, kind: 'check' }).protocol, 'chat-completions')
})

test('automatic compatibility changes Codex to pinned Claude only for this test', () => {
  const options = fixture()
  options.connection.binding = { mode: 'template', id: codex.id, revision: 1 }
  const before = JSON.stringify(options)
  freeze(options)
  const plan = createTestPlan({ ...options, model: 'claude-x', templateMode: 'auto' })
  assert.equal(plan.templateId, claude.id)
  assert.equal(plan.revision, 2)
  assert.equal(plan.resolution.mode, 'compatible')
  assert.match(plan.resolution.message, /Claude Code @2（CLI 2\.1\.329）.*Codex@1/)
  assert.ok(plan.warnings.some(warning => /不.*修改|不.*改变/.test(warning)))
  assert.equal(JSON.stringify(options), before)
  const source = options.snapshot.templates.find(t => t.id === plan.templateId && t.revision === plan.revision)
  assert.notEqual(plan.template, source)
  assert.ok(!Object.hasOwn(plan.template, 'archived'))
  plan.template.name = 'only plan changed'
  assert.equal(source.name, 'Claude Code')
})

test('compatible bindings retain exact revision and model binding wins', () => {
  const options = fixture()
  options.connection.modelBindings['claude-x'] = { mode: 'template', id: custom.id, revision: 3 }
  options.snapshot.templates[2].archived = true
  const plan = createTestPlan({ ...options, model: 'claude-x', templateMode: 'auto' })
  assert.equal(plan.templateId, custom.id)
  assert.equal(plan.revision, 3)
  assert.equal(plan.resolution.mode, 'binding')
  assert.ok(!Object.hasOwn(plan.template, 'archived'))
  assert.equal(options.snapshot.templates[2].archived, true)
  options.connection.modelBindings['claude-x'] = { mode: 'passthrough' }
  assert.equal(createTestPlan({ ...options, model: 'claude-x', templateMode: 'auto' }).template, null)
})

test('auto compatibility can honor a configured exact reference, never latest', () => {
  const options = fixture()
  options.connection.binding.resolvedVersions.anthropic = { id: custom.id, revision: 3 }
  options.connection.modelBindings['claude-x'] = { mode: 'template', id: codex.id, revision: 1 }
  assert.equal(createTestPlan({ ...options, model: 'claude-x', templateMode: 'auto' }).templateId, custom.id)
  options.connection.binding.resolvedVersions.anthropic.revision = 999
  assert.throws(() => createTestPlan({ ...options, model: 'claude-x', templateMode: 'auto' }), invalid())
})

test('strict binding and explicit templates never silently change protocol or operation', () => {
  const options = fixture()
  options.connection.binding = { mode: 'template', id: codex.id, revision: 1 }
  assert.throws(() => createTestPlan({ ...options, model: 'claude-x' }), invalid('template', /选择.*模板不支持当前协议/))
  // An explicit pick is honoured across protocols: no silent swap, just a visible warning.
  for (const explicit of [{ template: codex }, { templateRef: { id: codex.id, revision: 1 } }]) {
    const plan = createTestPlan({ ...options, ...explicit, model: 'claude-x', templateMode: 'auto' })
    assert.equal(plan.template.id, codex.id)
    assert.equal(plan.resolution.mode, 'explicit')
    assert.match(plan.warnings.join(' '), /跨协议套用/)
  }
  options.connection.binding = { mode: 'template', id: custom.id, revision: 3 }
  for (const templateMode of ['binding', 'auto']) {
    assert.throws(() => createTestPlan({ ...options, model: 'claude-x', operation: 'count_tokens', templateMode }), invalid('template', /选择.*模板不支持当前.*操作/))
  }
  options.connection.binding = autoBinding()
  assert.equal(createTestPlan({ ...options, model: 'claude-x', operation: 'count_tokens' }).operation, 'count_tokens')
})

test('invalid or missing references do not fall back, even under automatic compatibility', () => {
  for (const binding of [null, { mode: 'unknown' }, { mode: 'auto', resolvedVersions: {} }, { mode: 'auto', resolvedVersions: { anthropic: null } }, { mode: 'template', id: 'missing', revision: 1 }, { mode: 'template', id: codex.id }, { mode: 'template', id: codex.id, revision: '1' }, { mode: 'template', id: codex.id, revision: 999 }]) {
    const options = fixture()
    options.connection.binding = binding
    assert.throws(() => createTestPlan({ ...options, model: 'claude-x', templateMode: 'auto' }), invalid())
  }
  for (const changes of [{ protocols: null }, { operations: [] }, { protocols: ['invalid'] }, { operations: ['../messages'] }, { schemaVersion: 2 }]) {
    const options = fixture()
    Object.assign(options.snapshot.templates[0], changes)
    options.connection.binding = { mode: 'template', id: codex.id, revision: 1 }
    assert.throws(() => createTestPlan({ ...options, model: 'claude-x', templateMode: 'auto' }), invalid())
  }
  const options = fixture()
  options.connection.binding = { mode: 'template', id: codex.id, revision: 1 }
  options.snapshot.templates = [codex, { ...claude, revision: 9 }]
  assert.throws(() => createTestPlan({ ...options, model: 'claude-x', templateMode: 'auto' }), invalid())
  options.snapshot.templates = [codex, { ...claude2, archived: true }]
  assert.throws(() => createTestPlan({ ...options, model: 'claude-x', templateMode: 'auto' }), invalid())
})

test('passthrough, explicit draft and explicit reference selection are deterministic', () => {
  const options = fixture()
  const draft = createTestPlan({ ...options, model: 'claude-x', template: custom })
  assert.equal(draft.resolution.mode, 'explicit')
  assert.equal(draft.revision, 3)
  assert.notEqual(draft.template, custom)
  assert.equal(createTestPlan({ ...options, model: 'claude-x', templateRef: { id: custom.id, revision: 3 } }).templateId, custom.id)
  assert.equal(createTestPlan({ ...options, model: 'claude-x', template: null, templateRef: { id: 'missing', revision: 1 } }).resolution.mode, 'passthrough')
  // Gemini auto now selects the Antigravity persona; Chat Completions still has no builtin persona.
  // Existing auto pins without a gemini entry stay passthrough; new pins include Antigravity.
  assert.equal(createTestPlan({ ...options, model: 'gemini-x', protocol: 'gemini' }).template, null)
  options.connection.binding = { mode: 'auto', resolvedVersions: { ...autoBinding().resolvedVersions, gemini: { id: antigravity.id, revision: 1 } } }
  assert.equal(createTestPlan({ ...options, model: 'gemini-x', protocol: 'gemini' }).templateId, antigravity.id)
  options.connection.binding = autoBinding()
  for (const protocol of ['chat-completions']) {
    assert.equal(createTestPlan({ ...options, model: 'some-model', protocol }).template, null)
    options.connection.binding = { mode: 'template', id: codex.id, revision: 1 }
    const plan = createTestPlan({ ...options, model: 'some-model', protocol, templateMode: 'auto' })
    assert.equal(plan.template, null)
    assert.equal(plan.resolution.mode, 'compatible')
    assert.match(plan.resolution.message, /本次测试改用.*普通转发；连接仍绑定.*Codex@1/)
    options.connection.binding = autoBinding()
  }
})

test('plan rejects invalid selections and supports standalone explicit preview', () => {
  for (const model of ['', '  ', null, 42, 'gpt-5\n', 'gpt-\u00005', 'gpt-\u007f5']) assert.throws(() => createTestPlan({ ...fixture(), model }), invalid('model'))
  for (const changes of [{ kind: 'unknown' }, { protocol: 'unknown' }, { operation: '../responses' }, { stream: 'true' }, { templateMode: 'unknown' }, { template: [] }, { templateRef: null }, { snapshot: {} }, { connection: null }]) {
    assert.throws(() => createTestPlan({ ...fixture(), model: 'gpt-5', ...changes }), invalid())
  }
  const options = fixture()
  options.snapshot.templates.push(structuredClone(codex))
  assert.throws(() => createTestPlan({ ...options, model: 'gpt-5' }), invalid())
  assert.throws(() => createTestPlan({ kind: 'preview', model: 'gpt-5', template: codex }), invalid('protocol'))
  const preview = createTestPlan({ kind: 'preview', protocol: 'responses', model: 'gpt-5', template: codex })
  assert.equal(preview.url, 'https://preview.invalid/v1/responses')
  assert.equal(preview.connectionId, null)
})

test('detached Messages preview uses Claude @2 while an existing auto pin still selects @1', () => {
  const { snapshot, connection } = fixture()
  const input = { kind: 'preview', snapshot, protocol: 'anthropic', model: 'claude-test' }
  assert.equal(createTestPlan(input).revision, 2)
  assert.equal(createTestPlan({ ...input, connection }).revision, 1)
})

test('Gemini plan owns streaming operation choice and preserves countTokens', () => {
  const options = fixture()
  const plan = createTestPlan({ ...options, model: 'gemini-2', stream: true })
  assert.equal(plan.operation, 'streamGenerateContent')
  assert.equal(plan.url, 'https://upstream.invalid/proxy/v1beta/models/gemini-2:streamGenerateContent?alt=sse')
  assert.equal(createTestPlan({ ...options, model: 'gemini-2', operation: 'countTokens' }).operation, 'countTokens')
  assert.throws(() => createTestPlan({ ...options, model: 'gemini-2', operation: 'generateContent', stream: true }), invalid('stream'))
  assert.throws(() => createTestPlan({ ...options, model: 'claude-x', operation: 'count_tokens', stream: true }), invalid('stream'))
})

test('samples match current protocol, model, operation and stream without model replacement', () => {
  const messages = [{ role: 'user', content: 'Reply with OK.' }]
  for (const protocol of ['anthropic', 'chat-completions']) {
    assert.deepEqual(createTestSample(protocol, 'chosen', true), { model: 'chosen', max_tokens: 128, messages, stream: true })
  }
  assert.deepEqual(createTestSample('anthropic', 'claude-x', false, 'count_tokens'), { model: 'claude-x', messages })
  const responses = createTestSample('responses', 'gpt-5', true)
  assert.equal(responses.model, 'gpt-5')
  assert.ok(Array.isArray(responses.input))
  assert.equal(responses.max_output_tokens, 128)
  assert.equal(responses.store, false)
  assert.equal(responses.prompt_cache_key, 'ua-pro-test-session')
  assert.equal(responses.stream, true)
  const gemini = createTestSample('gemini', 'gemini-2')
  assert.deepEqual(gemini, { contents: [{ role: 'user', parts: [{ text: 'Reply with OK.' }] }], generationConfig: { maxOutputTokens: 128 } })
  assert.deepEqual(createTestSample('gemini', 'gemini-2', false, 'countTokens'), { contents: gemini.contents })
  for (const model of ['gpt-4', 'gpt-5']) assert.equal(createTestSample('responses', model).model, model)
  assert.throws(() => createTestSample('invalid', 'x'), invalid('protocol'))
})

test('sample validation is nonmutating, with only structural/model/stream checks', () => {
  for (const [protocol, model] of [['anthropic', 'claude-x'], ['responses', 'gpt-5'], ['chat-completions', 'custom'], ['gemini', 'gemini-2']]) {
    const plan = createTestPlan({ ...fixture(), protocol, model, stream: true })
    const sample = createTestSample(protocol, model, true, plan.operation)
    sample.tools = [{ arbitrary: 'business data' }]
    sample.vendor_extension = { nested: true }
    freeze(sample)
    const before = JSON.stringify(sample)
    assert.equal(validateTestSample(sample, plan), sample)
    assert.equal(JSON.stringify(sample), before)
    for (const body of [null, [], 'text', 1]) assert.throws(() => validateTestSample(body, plan), invalid('request.body'))
    assert.throws(() => validateTestSample({}, plan), invalid())
    assert.throws(() => validateTestSample({ ...sample, model: 'different' }, plan), invalid('request.body.model', /模型不一致/))
    assert.throws(() => validateTestSample({ ...sample, stream: 'true' }, plan), invalid('request.body.stream', /布尔/))
    assert.throws(() => validateTestSample({ ...sample, stream: false }, plan), invalid('request.body.stream', /不一致/))
  }
  const plan = createTestPlan({ ...fixture(), model: 'gpt-5' })
  const sample = { model: 'gpt-5', input: 'arbitrary input', max_output_tokens: 999, custom: true }
  assert.equal(validateTestSample(sample, plan), sample)
  assert.throws(() => validateTestSample({ input: 42 }, plan), invalid('request.body.input'))
})

test('shared modules import without Node, Request or fetch dependencies and perform no HTTP', async () => {
  for (const filename of ['ua-protocol.mjs', 'ua-test-plan.mjs']) {
    const source = await readFile(new URL(`../lib/${filename}`, import.meta.url), 'utf8')
    assert.doesNotMatch(source, /from\s*['"]node:|import\s*\(\s*['"]node:|\b(?:fetch|Request|XMLHttpRequest|WebSocket)\s*\(/)
  }
  const originalFetch = globalThis.fetch
  const originalRequest = globalThis.Request
  try {
    globalThis.fetch = () => assert.fail('planning must not perform HTTP')
    globalThis.Request = undefined
    const { createTestPlan: importedPlan } = await import('../lib/ua-test-plan.mjs')
    assert.equal(importedPlan({ ...fixture(), model: 'gpt-5' }).method, 'POST')
  } finally {
    globalThis.fetch = originalFetch
    globalThis.Request = originalRequest
  }
})
