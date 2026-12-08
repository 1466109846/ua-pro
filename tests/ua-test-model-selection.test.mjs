import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from './harness.mjs'
import { tempDir } from './scratch.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { createUAModelCatalog } from '../src/ua-model-catalog.mjs'
import { queryUAModels } from '../src/ua-runtime.mjs'
import { createUATestRunner } from '../src/ua-tests.mjs'

async function fixture(t, extra = {}) {
  const store = createUAStore(join(tempDir(t, 'test-model-selection'), 'ua.json'))
  await store.initialize()
  const saved = await store.saveConnection({ connection: { name: 'Fixture', baseURL: 'https://fixture.example', protocol: 'responses', auth: { source: 'stored', mode: 'api-key', key: 'only-fixture-key' }, models: [], ...extra } })
  return { store, connection: (await store.snapshot({ secrets: true })).connections.find(item => item.id === saved.connection.id) }
}

test('tests select an existing saved model instead of an invented example', async t => {
  const f = await fixture(t, { models: ['gpt-existing'] })
  const result = await createUATestRunner({ store: f.store })({ kind: 'preview', connectionId: f.connection.id })
  assert.equal(JSON.parse(result.request.body).model, 'gpt-existing')
  assert.equal(result.protocol, 'responses')
})

test('tests can select a credential-matched discovered model without a second network query', async t => {
  const f = await fixture(t)
  await queryUAModels(f.connection, { catalog: createUAModelCatalog(f.store.path), source: 'host', fetchImpl: async () => Response.json({ data: [{ id: 'gpt-discovered' }] }) })
  let calls = 0
  const run = createUATestRunner({ store: f.store, fetchImpl: async () => { calls++; throw new Error('preview must not fetch') } })
  const result = await run({ kind: 'preview', connectionId: f.connection.id })
  assert.equal(JSON.parse(result.request.body).model, 'gpt-discovered')
  assert.equal(calls, 0)
})

test('a test with no saved, discovered or explicit model fails before sending generation', async t => {
  const f = await fixture(t)
  let calls = 0
  const run = createUATestRunner({ store: f.store, fetchImpl: async () => { calls++; return Response.json({ output: [] }) } })
  await assert.rejects(run({ kind: 'infer', connectionId: f.connection.id, confirmNetwork: true }), /模型/)
  await assert.rejects(run({ kind: 'preview' }), /模型/)
  assert.equal(calls, 0)
})

test('connection check needs no chosen model and still uses a live model-list request', async t => {
  const f = await fixture(t)
  const calls = []
  const result = await createUATestRunner({ store: f.store, fetchImpl: async (url, init) => { calls.push({ url, method: init.method }); return Response.json({ data: [{ id: 'gpt-existing' }] }) } })({ kind: 'check', connectionId: f.connection.id, confirmNetwork: true })
  assert.equal(result.status, 'passed')
  assert.deepEqual(calls, [{ url: 'https://fixture.example/v1/models', method: 'GET' }])
})

test('explicit model and a supplied model body retain caller intent and override saved selection', async t => {
  const f = await fixture(t, { models: ['gpt-existing'] })
  const run = createUATestRunner({ store: f.store })
  const explicit = await run({ kind: 'preview', connectionId: f.connection.id, model: 'gpt-manual-alias' })
  assert.equal(JSON.parse(explicit.request.body).model, 'gpt-manual-alias')
  const supplied = { model: 'gpt-body-model', input: 'Keep this exact sample', stream: false }
  const fromBody = await run({ kind: 'preview', connectionId: f.connection.id, request: { body: supplied } })
  assert.deepEqual(JSON.parse(fromBody.request.body), supplied)
})

test('default Responses test samples are bounded and compatible with strict model endpoints', async t => {
  const f = await fixture(t, { models: ['gpt-existing'] })
  const result = await createUATestRunner({ store: f.store })({ kind: 'preview', connectionId: f.connection.id })
  const body = JSON.parse(result.request.body)
  assert.ok(Array.isArray(body.input))
  assert.equal(body.max_output_tokens, 128)
  assert.equal(body.store, false)
  assert.equal(body.prompt_cache_key, 'ua-pro-test-session')
})
