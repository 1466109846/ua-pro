import assert from 'node:assert/strict'
import { test } from './harness.mjs'
import { join } from 'node:path'
import { tempDir } from './scratch.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { protocolForModel, apiBase, operationURL, prepareUpstream, createUATransport, lookupUAModels, queryUAModels } from '../src/ua-runtime.mjs'
import { createUATestRunner } from '../src/ua-tests.mjs'
import { createUAService } from '../src/ua-service.mjs'
import { createUAPlugin } from '../src/ua-plugin.mjs'
import { createDefaultProfile } from '../src/profile.mjs'

async function fixture(t, extra = {}) {
  const store = createUAStore(join(tempDir(t, 'ua-runtime'), 'ua.json'))
  await store.initialize()
  const saved = await store.saveConnection({ connection: { name: 'Fixture', baseURL: 'https://fixture.example/prefix', protocol: 'auto', models: [], auth: { mode: 'api-key', source: 'stored', key: 'secret-fixture-key' }, ...extra } })
  const snapshot = await store.snapshot({ secrets: true })
  return { store, snapshot, connection: snapshot.connections.find(item => item.id === saved.connection.id) }
}
const messages = model => JSON.stringify({ model, max_tokens: 100, messages: [{ role: 'user', content: 'hello' }], stream: false })

test('four protocol selection and configured API roots preserve deployment prefix', () => {
  const c = { baseURL: 'https://fixture.example/prefix/v1', protocol: 'auto', modelProtocols: { alias: 'gemini' }, apiPaths: { anthropic: '/anthropic/v1' } }
  for (const [model, protocol] of [['claude-test','anthropic'],['gpt-test','responses'],['gemini-test','gemini'],['other','chat-completions'],['alias','gemini']]) assert.equal(protocolForModel(c, model), protocol)
  assert.equal(apiBase(c, 'anthropic'), 'https://fixture.example/prefix/anthropic/v1')
  assert.equal(operationURL(c, 'gemini', 'generateContent', 'gemini-test'), 'https://fixture.example/prefix/v1beta/models/gemini-test:generateContent')
  assert.throws(() => protocolForModel({ protocol: 'bad' }), /协议/)
  assert.throws(() => apiBase({ ...c, apiPaths: { anthropic: '/../escape' } }, 'anthropic'), /路径/)
})

test('shared preparation applies native or third-party template and final account auth', async t => {
  const f = await fixture(t)
  const prepared = await prepareUpstream({ ...f, input: 'https://fixture.example/prefix/v1/messages', init: { method: 'POST', headers: { authorization: 'Bearer caller', 'user-agent': 'third-party' }, body: messages('claude-test') } })
  assert.equal(prepared.init.headers.get('x-api-key'), 'secret-fixture-key')
  assert.equal(prepared.init.headers.get('authorization'), null)
  assert.match(prepared.init.headers.get('user-agent'), /^claude-cli\//)
  assert.equal(prepared.init.body, messages('claude-test'))
  assert.equal(prepared.summary.revision, 2)
  assert.equal(prepared.summary.templateId, 'builtin.claude-code')
  assert.equal(prepared.generation, f.snapshot.generation)
  assert.equal(prepared.init.redirect, 'manual')
})

test('Gemini loader v1 URL rewrites to its target path and removes caller URL key', async t => {
  const f = await fixture(t)
  const p = await prepareUpstream({ ...f, input: 'https://fixture.example/prefix/v1/models/gemini-test:generateContent?key=caller&alt=sse', init: { method: 'POST', body: '{"contents":[]}' } })
  assert.equal(String(p.input), 'https://fixture.example/prefix/v1beta/models/gemini-test:generateContent?alt=sse')
  assert.equal(p.init.headers.get('x-goog-api-key'), 'secret-fixture-key')
  assert.equal(p.init.body, '{"contents":[]}')
  // Fresh auto bindings now pin the Antigravity CLI persona for Gemini.
  assert.equal(p.summary.templateId, 'builtin.antigravity')
})

test('Gemini model resource names are normalized before URL construction', () => {
  const connection = { baseURL: 'https://fixture.example', apiPaths: {} }
  assert.equal(operationURL(connection, 'gemini', 'generateContent', 'models/gemini-test'), 'https://fixture.example/v1beta/models/gemini-test:generateContent')
})

test('Gemini model lookup follows page tokens and merges later pages', async t => {
  const f = await fixture(t, { protocol: 'gemini' })
  const urls = []
  const models = await queryUAModels(f.connection, { fetchImpl: async input => {
    const url = new URL(input)
    urls.push(url.href)
    if (url.searchParams.get('pageToken') === 'page-2') return Response.json({ models: [{ name: 'models/gemini-b', displayName: 'Gemini B' }] })
    return Response.json({ models: [{ name: 'models/gemini-a', displayName: 'Gemini A' }], nextPageToken: 'page-2' })
  } })
  assert.deepEqual(models.map(item => item.id), ['gemini-a', 'gemini-b'])
  assert.equal(urls.length, 2)
  assert.equal(new URL(urls[1]).searchParams.get('pageToken'), 'page-2')
})

test('Gemini URL model remains authoritative over a public host alias', async t => {
  const f = await fixture(t)
  const prepared = await prepareUpstream({ ...f, input: 'https://fixture.example/prefix/v1beta/models/gemini-real:generateContent', init: { method: 'POST', body: '{"contents":[]}' }, context: { model: 'public-alias' }, template: null })
  assert.equal(new URL(String(prepared.input)).pathname, '/prefix/v1beta/models/gemini-real:generateContent')
  assert.equal(prepared.model, 'gemini-real')
})

test('Gemini stream tests require candidates with a finish reason', async t => {
  const f = await fixture(t)
  const run = response => createUATestRunner({ store: f.store, fetchImpl: async () => response })({ kind: 'infer', connectionId: f.connection.id, protocol: 'gemini', model: 'gemini-test', stream: true, confirmNetwork: true })
  const invalid = await run(new Response('data: {"candidates":[]}\n\n', { headers: { 'content-type': 'text/event-stream' } }))
  assert.equal(invalid.status, 'failed')
  assert.equal(invalid.protocolValid, false)
  const valid = await run(new Response('data: {"candidates":[{"content":{"parts":[{"text":"OK"}]}}]}\n\ndata: {"candidates":[{"finishReason":"STOP"}]}\n\n', { headers: { 'content-type': 'text/event-stream' } }))
  assert.equal(valid.status, 'passed')
  assert.equal(valid.protocolValid, true)
})

test('a request freezes its template version while later requests observe new bindings', async t => {
  const f = await fixture(t, { protocol: 'anthropic' })
  const base = structuredClone(f.snapshot.templates.find(item => item.id === 'custom.claude-vscode-2316'))
  delete base.id
  const first = await f.store.saveTemplate({ template: { ...base, name: 'Test version' } })
  await f.store.applyBinding({ connectionIds: [f.connection.id], binding: { mode: 'template', id: first.template.id, revision: 1 }, expectedGeneration: first.generation })
  const calls = []
  let release
  const held = new Promise(resolve => { release = resolve })
  const transport = createUATransport({ getSnapshot: () => f.store.snapshot({ secrets: true }), getConnection: state => state.connections[0], fetchImpl: async (_url, init) => { calls.push(init.headers.get('x-version')); if (calls.length === 1) await held; return new Response('ok') } })
  const initial = transport('https://fixture.example/prefix/v1/messages', { method: 'POST', body: messages('claude-test') })
  while (!calls.length) await new Promise(resolve => setImmediate(resolve))
  const second = await f.store.saveTemplate({ template: { ...first.template, headers: [...first.template.headers, { name: 'x-version', action: 'set', value: 'two', enabled: true, when: 'always' }] }, expectedRevision: 1 })
  await f.store.applyBinding({ connectionIds: [f.connection.id], binding: { mode: 'template', id: first.template.id, revision: 2 }, expectedGeneration: second.generation })
  release()
  await initial
  await transport('https://fixture.example/prefix/v1/messages', { method: 'POST', body: messages('claude-test') })
  assert.deepEqual(calls, [null, 'two'])
})

test('invalid target, mismatched protocol, disabled and missing template fail before network', async t => {
  const f = await fixture(t)
  const args = { ...f, input: 'https://fixture.example/prefix/v1/messages', init: { method: 'POST', body: messages('claude-test') } }
  await assert.rejects(prepareUpstream({ ...args, input: 'https://other.example/v1/messages' }), /拒绝/)
  await assert.rejects(prepareUpstream({ ...args, protocol: 'responses' }), /协议/)
  await assert.rejects(prepareUpstream({ ...args, connection: { ...f.connection, enabled: false } }), /停用/)
  await assert.rejects(prepareUpstream({ ...args, templateRef: { id: 'custom.missing', revision: 1 } }), /不存在/)
})

test('preview never calls network and hides credentials; check and infer require explicit network action', async t => {
  const f = await fixture(t)
  let calls = 0
  const run = createUATestRunner({ store: f.store, fetchImpl: async () => { calls++; return Response.json({ data: [] }) } })
  const preview = await run({ kind: 'preview', connectionId: f.connection.id, protocol: 'anthropic', model: 'claude-test' })
  assert.equal(calls, 0)
  assert.equal(preview.scope, 'local-preview')
  assert.ok(!JSON.stringify(preview).includes('secret-fixture-key'))
  for (const kind of ['check','infer']) await assert.rejects(run({ kind, connectionId: f.connection.id }), /确认/)
  assert.equal(calls, 0)
  const result = await run({ kind: 'check', connectionId: f.connection.id, confirmNetwork: true })
  assert.equal(result.status, 'passed')
  assert.equal(calls, 1)
})

test('direct model test uses the same transformed body and never changes a binding', async t => {
  const f = await fixture(t)
  const before = await f.store.snapshot()
  const calls = []
  const run = createUATestRunner({ store: f.store, fetchImpl: async (input, init) => { calls.push({ input, init }); return Response.json({ type: 'message', content: [{ type: 'text', text: 'OK' }], usage: { input_tokens: 1 } }) } })
  const preview = await run({ kind: 'preview', connectionId: f.connection.id, protocol: 'anthropic', model: 'claude-test' })
  const result = await run({ kind: 'infer', connectionId: f.connection.id, protocol: 'anthropic', model: 'claude-test', confirmNetwork: true })
  assert.deepEqual(JSON.parse(preview.request.body), JSON.parse(result.request.body), 'preview and send must use the same credential-scoped identity')
  assert.equal(calls.length, 1)
  assert.equal(result.status, 'passed')
  assert.equal(result.scope, 'direct-connection')
  assert.equal(result.request.headers['x-api-key'], '[redacted]')
  assert.deepEqual(JSON.parse(result.request.body), JSON.parse(calls[0].init.body))
  assert.deepEqual(await f.store.snapshot(), before)
})

test('stream tests preserve upstream failure and never retry', async t => {
  const f = await fixture(t)
  let calls = 0
  const run = createUATestRunner({ store: f.store, fetchImpl: async () => { calls++; return new Response('data: {"usage":{"input_tokens":1}}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }) } })
  const result = await run({ kind: 'infer', connectionId: f.connection.id, protocol: 'responses', model: 'gpt-test', stream: true, confirmNetwork: true })
  assert.equal(result.status, 'passed')
  assert.equal(result.usage.input_tokens, 1)
  assert.equal(calls, 1)
  const fail = createUATestRunner({ store: f.store, fetchImpl: async () => new Response('denied', { status: 403 }) })
  assert.equal((await fail({ kind: 'infer', connectionId: f.connection.id, model: 'claude-test', confirmNetwork: true })).status, 'failed')
})

test('model check does not use manual model shortcuts and 401 marks auth expired', async t => {
  const f = await fixture(t, { models: ['manual'] })
  let url
  const list = await queryUAModels(f.connection, { fetchImpl: async input => { url = input; return Response.json({ data: [{ id: 'live' }] }) } })
  assert.equal(url, 'https://fixture.example/prefix/v1/models')
  assert.equal(list[0].id, 'live')
  await assert.rejects(queryUAModels(f.connection, { fetchImpl: async () => new Response('', { status: 401 }) }), cause => cause.signIn === 'expired')
})

test('provider registers stored connections with non-secret markers and serves exact model protocols', async t => {
  const f = await fixture(t, { models: ['claude-test','gpt-test','gemini-test','other'] })
  const auths = {}
  const input = { client: { auth: { set: async ({ path, body }) => { auths[path.id] = body; return { data: true } } } } }
  const hooks = await createUAPlugin(input, {}, { uaStore: f.store, readHostAuth: async () => auths, legacyStore: { path: join(tempDir(t), 'old.json'), load: async () => null } })
  await hooks.config({})
  const [account] = Object.values(auths)
  assert.ok(account.key.startsWith('ua-pro:connection:'))
  assert.ok(!JSON.stringify(auths).includes('secret-fixture-key'))
  const list = await hooks.provider.models({}, { auth: account })
  assert.equal(list['claude-test'].api.npm, '@ai-sdk/anthropic')
  assert.equal(list['gpt-test'].api.npm, '@ai-sdk/openai')
  assert.equal(list['gemini-test'].api.npm, '@ai-sdk/google')
  assert.equal(list.other.api.npm, '@ai-sdk/openai-compatible')
})

test('native accounts without host account helper bind to their own auth slot', async t => {
  const f = await fixture(t)
  const auths = {
    'ua-pro': { type: 'api', key: 'first-key', metadata: { baseURL: 'https://fixture.example' } },
    'ua-pro#second': { type: 'api', key: 'second-key', metadata: { baseURL: 'https://second.example' } },
  }
  const hooks = await createUAPlugin({}, {}, { uaStore: f.store, readHostAuth: async () => auths, legacyStore: { path: join(tempDir(t), 'old.json'), load: async () => null }, fetchImpl: async () => Response.json({ data: [{ id: 'gpt-test' }] }) })
  await hooks.provider.models({}, { auth: auths['ua-pro#second'] })
  const native = (await f.store.snapshot()).connections.find(item => item.auth.source === 'host')
  assert.equal(native.auth.account, 'ua-pro#second')
  assert.equal(native.auth.key, '')
})

test('migration is preview-first and copies legacy headers/body rules without touching old storage', async t => {
  const f = await fixture(t)
  const profile = createDefaultProfile()
  profile.upstream.baseUrl = 'https://legacy.example/v1'
  profile.upstream.apiKey = 'legacy-key'
  profile.headers.userAgent = 'legacy-custom-ua'
  profile.parameters.overrides = { max_tokens: 2048 }
  const service = createUAService({ store: f.store, legacyStore: { load: async () => structuredClone(profile) } })
  const preview = await service.execute('migration/preview', {})
  assert.equal(preview.available, true)
  assert.ok(!JSON.stringify(preview).includes('legacy-key'))
  const result = await service.execute('migration/apply', { fingerprint: preview.fingerprint })
  assert.equal(result.connection.baseURL, profile.upstream.baseUrl)
  const state = await f.store.snapshot({ secrets: true })
  const migrated = state.connections.find(item => item.id === result.connection.id)
  assert.equal(migrated.auth.key, 'legacy-key')
  assert.equal(state.templates.find(item => item.id === migrated.binding.id).body.parameters.overrides.max_tokens, 2048)
  await assert.rejects(service.execute('migration/apply', { fingerprint: preview.fingerprint }), /已经迁移/)
})
