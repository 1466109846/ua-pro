import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from './harness.mjs'
import { tempDir } from './scratch.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { createUATestRunner } from '../src/ua-tests.mjs'
import { prepareUpstream, queryUAModels } from '../src/ua-runtime.mjs'

async function fixture(t, auth, extra = {}) {
  const store = createUAStore(join(tempDir(t), 'ua.json'))
  await store.initialize()
  const { connection } = await store.saveConnection({ connection: { name: 'Boundary fixture', baseURL: 'https://old.example/v1', protocol: 'responses', auth, ...extra } })
  return { store, connection }
}

test('host slot relogged at a different site never supplies its new key to the old connection', async t => {
  const f = await fixture(t, { source: 'host', mode: 'bearer', provider: 'ua-pro', account: 'ua-pro#one' })
  const state = await f.store.snapshot({ secrets: true })
  await assert.rejects(prepareUpstream({ snapshot: state, connection: state.connections[0], input: 'https://old.example/v1/responses', init: { method: 'POST', body: '{"model":"gpt-test","input":"test"}' },
    readAuth: async () => ({ type: 'api', key: 'new-site-key', metadata: { baseURL: 'https://new.example/v1' } }) }), /账号|地址|作用域/)
})

test('host Bearer raw key is removed from response report even when upstream echoes it without scheme', async t => {
  const f = await fixture(t, { source: 'host', mode: 'bearer', provider: 'ua-pro', account: 'ua-pro#one' })
  const run = createUATestRunner({ store: f.store,
    readAuth: async () => ({ type: 'api', key: 'raw-host-key-fixture', metadata: { baseURL: f.connection.baseURL } }),
    fetchImpl: async () => Response.json({ id: 'r', output: [{ type: 'message', content: [{ type: 'output_text', text: 'raw-host-key-fixture' }] }] }),
  })
  const result = await run({ kind: 'infer', connectionId: f.connection.id, model: 'gpt-test', confirmNetwork: true })
  assert.ok(!JSON.stringify(result).includes('raw-host-key-fixture'))
  assert.equal(result.status, 'passed')
})

test('HTTP 200 error envelopes and unrelated JSON are not successful inference', async t => {
  const f = await fixture(t, { source: 'stored', mode: 'api-key', key: 'test-key' })
  for (const value of [{ error: { message: 'denied' } }, { success: false }, { hello: 'world' }]) {
    const run = createUATestRunner({ store: f.store, fetchImpl: async () => Response.json(value) })
    assert.equal((await run({ kind: 'infer', connectionId: f.connection.id, model: 'gpt-test', confirmNetwork: true })).status, 'failed')
  }
  const sse = createUATestRunner({ store: f.store, fetchImpl: async () => new Response('event: error\ndata: {"type":"error","error":{"message":"denied"}}\n\n', { headers: { 'content-type': 'text/event-stream' } }) })
  assert.equal((await sse({ kind: 'infer', connectionId: f.connection.id, protocol: 'anthropic', model: 'claude-test', stream: true, confirmNetwork: true })).status, 'failed')
})

test('protocol-specific models discovery respects custom root and Gemini models shape', async t => {
  const f = await fixture(t, { source: 'stored', mode: 'api-key', key: 'test-key' }, { protocol: 'gemini', apiPaths: { gemini: '/custom/v1beta' } })
  const connection = (await f.store.snapshot({ secrets: true })).connections[0]
  let request
  const models = await queryUAModels(connection, { fetchImpl: async (url, init) => { request = { url, init }; return Response.json({ models: [{ name: 'models/gemini-fixture', displayName: 'Gemini', inputTokenLimit: 32000, outputTokenLimit: 8192 }] }) } })
  assert.equal(request.url, 'https://old.example/custom/v1beta/models')
  assert.equal(request.init.headers.get('x-goog-api-key'), 'test-key')
  assert.equal(models[0].id, 'gemini-fixture')
})
