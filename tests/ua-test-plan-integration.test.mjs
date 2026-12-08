import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from './harness.mjs'
import { tempDir } from './scratch.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { createUATestRunner } from '../src/ua-tests.mjs'

async function fixture(t) {
  const store = createUAStore(join(tempDir(t, 'test-plan-integration'), 'ua.json'))
  await store.initialize()
  const { connection } = await store.saveConnection({ connection: { name: 'Protocol test', baseURL: 'https://fixture.example/v1', protocol: 'responses', models: ['gpt-one','claude-one'], auth: { source: 'stored', mode: 'api-key', key: 'only-fixture-key' }, binding: { mode: 'template', id: 'builtin.codex', revision: 1 } } })
  return { store, connection }
}

test('auto test mode can use Messages with Claude template without changing Codex production binding', async t => {
  const f = await fixture(t)
  const before = await readFile(f.store.path, 'utf8')
  const result = await createUATestRunner({ store: f.store })({ kind: 'preview', connectionId: f.connection.id, protocol: 'anthropic', model: 'claude-one', templateMode: 'auto' })
  assert.equal(result.templateId, 'builtin.claude-code')
  assert.equal(result.revision, 2)
  assert.equal(result.request.url, 'https://fixture.example/v1/messages')
  assert.equal(result.resolution.mode, 'compatible')
  assert.equal(result.connectionName, 'Protocol test')
  assert.equal(result.model, 'claude-one')
  assert.ok(result.testedAt)
  assert.equal(await readFile(f.store.path, 'utf8'), before)
})

test('standalone preview and new auto connections resolve the same Claude revision and headers', async t => {
  const { store } = await fixture(t)
  const { connection } = await store.saveConnection({ connection: { name: '自动', baseURL: 'https://fixture.example/v1', protocol: 'anthropic', auth: { mode: 'none' } } })
  const run = createUATestRunner({ store, fetchImpl: () => assert.fail('preview must not send') })
  const input = { kind: 'preview', protocol: 'anthropic', model: 'claude-one' }
  const preview = await run(input)
  const saved = await run({ ...input, connectionId: connection.id })
  assert.equal(preview.revision, 2)
  assert.equal(saved.revision, preview.revision)
  assert.deepEqual(preview.request.headers, saved.request.headers)
})

test('strict binding mismatch and invalid custom samples fail before any network request', async t => {
  const f = await fixture(t)
  let calls = 0
  const run = createUATestRunner({ store: f.store, fetchImpl: async () => { calls++; return Response.json({ output: [] }) } })
  await assert.rejects(run({ kind: 'infer', connectionId: f.connection.id, model: 'claude-one', protocol: 'anthropic', templateMode: 'binding', confirmNetwork: true }), /模板/)
  await assert.rejects(run({ kind: 'infer', connectionId: f.connection.id, model: 'claude-one', protocol: 'anthropic', templateMode: 'auto', request: { body: { model: 'claude-one', input: 'Wrong protocol body' } }, confirmNetwork: true }), /messages/)
  assert.equal(calls, 0)
})

test('a test-specific API root applies only to the exact selected connection request', async t => {
  const f = await fixture(t)
  const result = await createUATestRunner({ store: f.store })({ kind: 'preview', connectionId: f.connection.id, protocol: 'anthropic', model: 'claude-one', templateMode: 'auto', apiPath: '/anthropic/v1' })
  assert.equal(result.request.url, 'https://fixture.example/anthropic/v1/messages')
  assert.deepEqual((await f.store.snapshot()).connections[0].apiPaths, {})
})

test('upstream 404 reports the actual model protocol and path rather than a generic template error', async t => {
  const f = await fixture(t)
  const result = await createUATestRunner({ store: f.store, fetchImpl: async () => new Response('{"error":{"message":"Invalid URL"}}', { status: 404 }) })({ kind: 'infer', connectionId: f.connection.id, protocol: 'anthropic', model: 'claude-one', templateMode: 'auto', confirmNetwork: true })
  assert.equal(result.httpStatus, 404)
  assert.equal(result.templateId, 'builtin.claude-code')
  assert.ok(result.diagnostic)
  assert.match(result.diagnostic.message, /messages|接口/)
  assert.ok(result.diagnostic.suggestions.length)
})

test('connection checks report real HTTP and GET endpoint even without a generation model', async t => {
  const f = await fixture(t)
  const result = await createUATestRunner({ store: f.store, fetchImpl: async () => Response.json({ data: [{ id: 'gpt-one' }] }) })({ kind: 'check', connectionId: f.connection.id, confirmNetwork: true })
  assert.equal(result.httpStatus, 200)
  assert.equal(result.request.method, 'GET')
  assert.equal(result.request.url, 'https://fixture.example/v1/models')
})

test('token counting accepts its own response shape rather than expecting a generated message', async t => {
  const f = await fixture(t)
  const result = await createUATestRunner({ store: f.store, fetchImpl: async () => Response.json({ input_tokens: 7 }) })({ kind: 'infer', connectionId: f.connection.id, model: 'claude-one', protocol: 'anthropic', operation: 'count_tokens', templateMode: 'auto', confirmNetwork: true })
  assert.equal(result.httpStatus, 200)
  assert.equal(result.status, 'passed')
  assert.equal(result.protocolValid, true)
})

test('user cancellation is distinct from a timeout and never replays generation', async t => {
  const f = await fixture(t)
  const controller = new AbortController()
  let calls = 0
  const result = await createUATestRunner({ store: f.store, fetchImpl: async () => { calls++; controller.abort(); throw new DOMException('aborted', 'AbortError') } })({ kind: 'infer', connectionId: f.connection.id, model: 'gpt-one', confirmNetwork: true }, { signal: controller.signal })
  assert.equal(result.status, 'failed')
  assert.match(result.error, /用户已取消/)
  assert.equal(calls, 1)
})

test('configuration changes after the confirmation snapshot are rejected before generation', async t => {
  const f = await fixture(t)
  const run = createUATestRunner({ store: f.store, fetchImpl: async () => { throw new Error('must not fetch') } })
  await assert.rejects(run({ kind: 'infer', connectionId: f.connection.id, model: 'gpt-one', confirmNetwork: true, expectedGeneration: 999 }), error => error.status === 409)
})
