import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { createUAStore } from '../src/ua-store.mjs'
import { createUATransport } from '../src/ua-runtime.mjs'
import { createUATestRunner } from '../src/ua-tests.mjs'
import { tempDir } from './scratch.mjs'
import { listenLoopback } from './loopback.mjs'

const model = 'gpt-6-astra-cc-format'

async function fixture(t) {
  const folder = tempDir(t, 'messages-cache-integration')
  const requests = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    requests.push({ path: request.url, headers: request.headers, body })
    response.setHeader('content-type', 'application/json')
    if (request.url === '/v1/messages/count_tokens') return response.end('{"input_tokens":3}')
    if (body.model === model && !body.prompt_cache_key) {
      response.statusCode = 400
      return response.end('{"error":{"message":"prompt_cache_key is required"}}')
    }
    return response.end('{"id":"fixture","type":"message","content":[{"type":"text","text":"OK"}],"usage":{"input_tokens":1,"output_tokens":1}}')
  })
  await listenLoopback(server)
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  const baseURL = `http://127.0.0.1:${server.address().port}`
  const store = createUAStore(join(folder, 'ua-pro.json'))
  await store.initialize()
  const state = await store.snapshot()
  const original = state.templates.find(template => template.id === 'builtin.claude-code')
  const template = { ...structuredClone(original), id: 'custom.cc-cache', name: 'Messages relay cache key', kind: 'custom' }
  template.body.promptCacheKey = 'session'
  template.body.claudeCompatibility = 'off'
  const savedTemplate = await store.saveTemplate({ template })
  const saved = await store.saveConnection({ connection: { name: 'Cache-only fixture', baseURL, protocol: 'auto', models: [model, 'claude-other-fixture'], auth: { source: 'stored', mode: 'api-key', key: 'sk-local-cache-fixture' } } })
  await store.applyModelRoute({ connectionId: saved.connection.id, model, protocol: 'anthropic', binding: { mode: 'template', id: savedTemplate.template.id, revision: savedTemplate.template.revision }, expectedGeneration: saved.generation })
  let sessionID = 'conversation-one'
  const transport = createUATransport({ getSnapshot: () => store.snapshot({ secrets: true }), getConnection: snapshot => snapshot.connections[0], getContext: () => ({ sessionID }) })
  const send = async (selected = model, extra = {}, path = '/v1/messages') => {
    const response = await transport(baseURL + path, { method: 'POST', headers: { 'user-agent': 'claude-cli/2.1.322 (external, cli)', 'content-type': 'application/json' }, body: JSON.stringify({ model: selected, max_tokens: 64, messages: [{ role: 'user', content: 'fixture prompt' }], ...extra }) })
    await response.text()
    return response
  }
  return { store, requests, transport, send, setSession: value => { sessionID = value } }
}

test('production Messages relay receives a stable body cache key for the opted-in model', async t => {
  const f = await fixture(t)
  assert.equal((await f.send()).status, 200)
  const first = f.requests.at(-1)
  assert.equal(first.path, '/v1/messages')
  assert.match(first.body.prompt_cache_key, /^[a-f0-9]{64}$/)
  assert.equal(first.headers['x-api-key'], 'sk-local-cache-fixture')
  assert.equal((await f.send()).status, 200)
  assert.equal(f.requests.at(-1).body.prompt_cache_key, first.body.prompt_cache_key)
  f.setSession('conversation-two')
  assert.equal((await f.send()).status, 200)
  assert.notEqual(f.requests.at(-1).body.prompt_cache_key, first.body.prompt_cache_key)
})

test('other models and count_tokens stay unchanged, while a client-supplied key is preserved', async t => {
  const f = await fixture(t)
  assert.equal((await f.send('claude-other-fixture')).status, 200)
  assert.equal(f.requests.at(-1).body.prompt_cache_key, undefined)
  assert.equal((await f.send(model, { prompt_cache_key: 'client-chosen-cache' })).status, 200)
  assert.equal(f.requests.at(-1).body.prompt_cache_key, 'client-chosen-cache')
  assert.equal((await f.send(model, {}, '/v1/messages/count_tokens')).status, 200)
  assert.equal(f.requests.at(-1).body.prompt_cache_key, undefined)
})

test('management infer uses the same opted-in Messages rule without relying on a sample-only cache field', async t => {
  const f = await fixture(t)
  const snapshot = await f.store.snapshot()
  const run = createUATestRunner({ store: f.store })
  const result = await run({ kind: 'infer', connectionId: snapshot.connections[0].id, model, protocol: 'anthropic', confirmNetwork: true })
  assert.equal(result.status, 'passed')
  assert.equal(result.httpStatus, 200)
  assert.equal(f.requests.at(-1).path, '/v1/messages')
  assert.match(f.requests.at(-1).body.prompt_cache_key, /^[a-f0-9]{64}$/)
  assert.ok(result.changes.some(item => item.path === 'body.prompt_cache_key'))
})
