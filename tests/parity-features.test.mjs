import assert from 'node:assert/strict'
import { test } from './harness.mjs'
import { _internal } from '../index.mjs'
const plugin = (input, options) => _internal.createPlugin(input, options)
import { createDefaultProfile } from '../src/profile.mjs'
import { tempDir } from './scratch.mjs'
import { join } from 'node:path'

test('provider offers account-scoped model discovery and optional graphical configuration', async () => {
  const hooks = await plugin({}, { baseURL: 'https://fixture.example/v1' })
  assert.equal(typeof hooks.provider?.models, 'function', 'automatic account-scoped model discovery is required')
  assert.equal(hooks.auth.methods[0].type, 'api')
  assert.ok(hooks.auth.methods.some(method => method.type === 'oauth' && /配置/.test(method.label)))
  assert.ok(hooks.auth.methods.some(method => /New API/.test(method.label)))
  assert.equal(typeof hooks.auth.usage, 'function')
  assert.equal(typeof hooks.auth.checkin, 'function')
  assert.equal(typeof hooks['chat.headers'], 'function')
})

test('partial host configuration receives missing Messages defaults without replacing user values', async () => {
  const hooks = await plugin({}, { baseURL: 'https://fixture.example/v1' })
  const own = { models: { mine: { name: 'Mine' } } }
  const cfg = { provider: { 'claude-code-ua': own } }
  await hooks.config(cfg)
  assert.equal(cfg.provider['claude-code-ua'], own)
  assert.equal(own.npm, '@ai-sdk/anthropic')
  assert.equal(own.api, 'https://fixture.example/v1')
  assert.deepEqual(own.models, { mine: { name: 'Mine' } })
})

test('chat context is one-use and never leaks its private transport token', async (t) => {
  const calls = []
  const hooks = await _internal.createPlugin({}, { baseURL: 'https://fixture.example/v1' }, {
    store: { path: join(tempDir(t), 'profile.json'), load: async () => null },
    fetchImpl: async (input, init) => { calls.push(init.headers); return new Response('{}') },
  })
  const out = { headers: {} }
  await hooks['chat.headers']({ sessionID: 'real-session', model: { providerID: 'claude-code-ua', id: 'claude' } }, out)
  assert.equal(Object.keys(out.headers).length, 1)
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key: 'fake-key' }))
  await loaded.fetch('https://fixture.example/v1/messages', { method: 'POST', headers: out.headers, body: '{}' })
  assert.equal(calls[0].get('x-claude-code-session-id'), 'real-session')
  assert.ok([...calls[0].keys()].every(name => !name.startsWith('x-magpie-')))
  await loaded.fetch('https://fixture.example/v1/messages', { method: 'POST', headers: out.headers, body: '{}' })
  assert.equal(calls[1].get('x-claude-code-session-id'), null)
  const other = { headers: {} }
  await hooks['chat.headers']({ model: { providerID: 'other' } }, other)
  assert.deepEqual(other.headers, {})
})

test('standalone profile marker and optional auto-setup never replace an existing native account', async (t) => {
  const profile = createDefaultProfile()
  profile.upstream.baseUrl = 'https://fixture.example/v1'
  profile.upstream.apiKey = 'stored-fixture-key'
  profile.models = ['fixture-model']
  const records = {}
  const writes = []
  const store = { path: join(tempDir(t), 'profile.json'), load: async () => profile }
  const deps = { store, startScheduler: () => ({ stop() {} }), readHostAuth: async () => records }
  const input = { magpie: {}, client: { auth: { set: async ({ path, body }) => { records[path.id] = body; writes.push(body); return { data: true } } } } }
  const hooks = await _internal.createPlugin(input, {}, deps)
  await hooks.config({})
  assert.equal(writes.length, 1)
  assert.notEqual(writes[0].key, profile.upstream.apiKey)
  assert.equal((await hooks.auth.loader(async () => records['claude-code-ua'])).apiKey, 'stored-fixture-key')
  records['claude-code-ua'] = { type: 'api', key: 'native-fixture-key' }
  await hooks.config({})
  assert.equal(writes.length, 1)
  assert.equal(records['claude-code-ua'].key, 'native-fixture-key')
})
