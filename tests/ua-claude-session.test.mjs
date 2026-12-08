import assert from 'node:assert/strict'
import { test } from './harness.mjs'
import { builtinTemplates, transformRequest } from '../src/ua-transform.mjs'

const template = () => builtinTemplates().find(t => t.id === 'builtin.claude-code')
const request = async (context = {}, extra = {}) => transformRequest({ template: template(), protocol: 'anthropic', operation: 'messages', input: 'https://fixture.invalid/v1/messages', init: { method: 'POST', body: JSON.stringify({ model: 'claude-fable-5-2', messages: [{ role: 'user', content: 'OK' }], max_tokens: 64 }), ...extra }, context: { baseURL: 'https://fixture.invalid', credentialScope: 'fixture-scope', sessionID: 'host-conversation', ...context } })

test('third-party Claude session header matches the completed body identity', async () => {
  const result = await request()
  const session = JSON.parse(JSON.parse(result.init.body).metadata.user_id).session_id
  assert.equal(result.init.headers.get('x-claude-code-session-id'), session)
  assert.match(session, /^[a-f0-9-]{36}$/)
  assert.ok(result.summary.changes.some(change => change.path === 'headers.x-claude-code-session-id'))
})

test('existing native session headers and billing blocks are not replaced', async () => {
  const native = ' {"model":"claude-fable-5-2","messages":[],"system":[{"type":"text","text":"x-anthropic-billing-header: native-value"}]} '
  const result = await request({}, { headers: { 'user-agent': 'claude-cli/2.1.322 (external, sdk-cli)', 'x-claude-code-session-id': 'f9a774d4-0a24-4408-9b38-b4e1d50df9a3' }, body: native })
  assert.equal(result.init.body, native)
  assert.equal(result.init.headers.get('x-claude-code-session-id'), 'f9a774d4-0a24-4408-9b38-b4e1d50df9a3')
})

test('compatibility session is stable within a host conversation and isolated across conversations and credentials', async () => {
  const a = await request()
  const b = await request()
  const other = await request({ sessionID: 'different-conversation' })
  const credential = await request({ credentialScope: 'different-credential' })
  const header = output => output.init.headers.get('x-claude-code-session-id')
  assert.ok(header(a))
  assert.equal(header(a), header(b))
  assert.notEqual(header(a), header(other))
  assert.notEqual(header(a), header(credential))
})

test('preserve/off session policies do not invent a session header', async () => {
  for (const session of ['preserve', 'off']) {
    const t = template()
    t.identity.session = session
    t.body.claudeCompatibility = 'off'
    const result = await transformRequest({ template: t, protocol: 'anthropic', operation: 'messages', input: 'https://fixture.invalid/v1/messages', init: { method: 'POST', body: '{"messages":[]}' }, context: { credentialScope: 'fixture', sessionID: 'host-conversation' } })
    assert.equal(result.init.headers.has('x-claude-code-session-id'), false)
  }
})
