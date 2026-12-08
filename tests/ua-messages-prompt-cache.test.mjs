import test from 'node:test'
import assert from 'node:assert/strict'
import { builtinTemplates, transformRequest, validateTemplate } from '../src/ua-transform.mjs'
import { protocolForModel, operationURL } from '../lib/ua-protocol.mjs'

const model = 'gpt-6-astra-cc-format'
const payload = extra => ({ model, max_tokens: 64, messages: [{ role: 'user', content: 'Reply OK.' }], stream: false, ...extra })
const context = { baseURL: 'https://fixture.invalid', credentialScope: 'fixture-scope', sessionID: 'conversation-one', model }
function template(enabled = true) {
  const result = structuredClone(builtinTemplates().find(item => item.id === 'builtin.claude-code'))
  result.id = 'custom.cc-cache'
  result.kind = 'custom'
  result.body.claudeCompatibility = 'off'
  if (enabled) result.body.promptCacheKey = 'session'
  return result
}
async function prepare(extra = {}, changes = {}, init = {}, t = template()) {
  return transformRequest({ template: t, protocol: 'anthropic', operation: 'messages', input: 'https://fixture.invalid/v1/messages',
    init: { method: 'POST', body: JSON.stringify(payload(extra)), ...init }, context: { ...context, ...changes } })
}
const body = result => JSON.parse(result.init.body)

test('the exact user-confirmed cc-format alias auto-routes to Messages, while explicit model routes still win', () => {
  const connection = { baseURL: 'https://fixture.invalid/v1', protocol: 'auto' }
  assert.equal(protocolForModel(connection, model), 'anthropic')
  assert.equal(operationURL(connection, protocolForModel(connection, model), 'messages', model), 'https://fixture.invalid/v1/messages')
  assert.equal(protocolForModel(connection, 'gpt-other-cc-format'), 'responses')
  assert.equal(protocolForModel({ ...connection, modelProtocols: { [model]: 'responses' } }, model), 'responses')
})

test('an explicit Messages cache-key rule fills the final JSON body without replacing message or tool fields', async () => {
  const input = payload({ tools: [{ name: 'fixture', input_schema: { type: 'object' } }], metadata: { user_id: 'client-owned' } })
  const result = await prepare(input)
  const sent = body(result)
  assert.match(sent.prompt_cache_key, /^[a-f0-9]{64}$/)
  for (const key of Object.keys(input)) assert.deepEqual(sent[key], input[key])
  assert.ok(result.summary.changes.some(item => item.path === 'body.prompt_cache_key'))
  assert.equal(result.init.headers.has('prompt_cache_key'), false)
})

test('cache keys remain stable for a conversation and distinct across conversations, credentials and models', async () => {
  const key = async changes => body(await prepare({}, changes)).prompt_cache_key
  assert.equal(await key({}), await key({}))
  assert.notEqual(await key({}), await key({ sessionID: 'conversation-two' }))
  assert.notEqual(await key({}), await key({ credentialScope: 'different-scope' }))
  assert.notEqual(await key({}), await key({ model: 'another-model' }))
})

test('a nonempty incoming cache key is retained, including native Claude requests', async () => {
  const incoming = 'client-conversation-cache'
  const result = await prepare({ prompt_cache_key: incoming }, { sessionID: undefined }, { headers: { 'user-agent': 'claude-cli/2.1.322 (external, cli)' } })
  assert.equal(body(result).prompt_cache_key, incoming)
  assert.ok(!result.summary.changes.some(item => item.path === 'body.prompt_cache_key'))
})

test('empty or null cache keys are filled, but wrong-type keys are not silently reinterpreted', async () => {
  for (const prompt_cache_key of ['', '  ', null]) assert.match(body(await prepare({ prompt_cache_key })).prompt_cache_key, /^[a-f0-9]{64}$/)
  await assert.rejects(() => prepare({ prompt_cache_key: 42 }), /prompt_cache_key/)
})

test('missing session data fails explicitly instead of sharing one cache key across all clients', async () => {
  await assert.rejects(() => prepare({}, { sessionID: undefined }), /session|会话/i)
  await assert.rejects(() => prepare({}, { credentialScope: undefined }), /scope|凭据/i)
  assert.match(body(await prepare({}, { sessionID: undefined }, { headers: { 'x-claude-code-session-id': 'inbound-conversation' } })).prompt_cache_key, /^[a-f0-9]{64}$/)
  assert.match(body(await prepare({ metadata: { user_id: JSON.stringify({ session_id: 'native-body-session' }) } }, { sessionID: undefined })).prompt_cache_key, /^[a-f0-9]{64}$/)
})

test('the default template and counting requests never acquire the nonstandard Messages field', async () => {
  assert.equal(body(await prepare({}, {}, {}, template(false))).prompt_cache_key, undefined)
  const count = await transformRequest({ template: template(), protocol: 'anthropic', operation: 'count_tokens', input: 'https://fixture.invalid/v1/messages/count_tokens',
    init: { method: 'POST', body: JSON.stringify(payload()) }, context: {} })
  assert.equal(body(count).prompt_cache_key, undefined)
})

test('cache-key rewriting keeps caller-owned billing and cleans stale body integrity headers', async () => {
  const billing = { system: [{ type: 'text', text: 'x-anthropic-billing-header: client-owned' }], metadata: { billing: 'existing-value' } }
  const result = await prepare(billing, {}, { headers: { 'user-agent': 'claude-cli/2.1.322', digest: 'stale-body', 'content-md5': 'stale-body' } })
  assert.deepEqual(body(result).system, billing.system)
  assert.deepEqual(body(result).metadata, billing.metadata)
  assert.equal(result.init.headers.has('digest'), false)
  assert.equal(result.init.headers.has('content-md5'), false)
})

test('promptCacheKey configuration is opt-in and accepts only the declared mode', () => {
  assert.equal(validateTemplate(template()).body.promptCacheKey, 'session')
  assert.equal(validateTemplate(template(false)).body.promptCacheKey, undefined)
  const bad = template()
  bad.body.promptCacheKey = 'random-each-request'
  assert.throws(() => validateTemplate(bad))
})
