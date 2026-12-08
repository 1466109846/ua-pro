import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from './harness.mjs'
import { tempDir } from './scratch.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { prepareUpstream } from '../src/ua-runtime.mjs'

test('stored Bearer uses the same key field as native auth and survives blank-key edits', async t => {
  const store = createUAStore(join(tempDir(t), 'ua.json'))
  await store.initialize()
  const { connection } = await store.saveConnection({ connection: { name: 'Bearer', baseURL: 'https://fixture.example', protocol: 'responses', auth: { mode: 'bearer', source: 'stored', key: 'bearer-fixture-key', value: '' } } })
  assert.equal(connection.secrets.key, true)
  const edit = await store.saveConnection({ connection: { ...connection, name: 'Renamed' }, expectedRevision: connection.revision })
  const snapshot = await store.snapshot({ secrets: true })
  const prepared = await prepareUpstream({ snapshot, connection: snapshot.connections[0], input: 'https://fixture.example/v1/responses', init: { method: 'POST', body: '{"model":"gpt-test","input":"hi"}' } })
  assert.equal(prepared.init.headers.get('authorization'), 'Bearer bearer-fixture-key')
  assert.equal(prepared.init.headers.get('x-api-key'), null)
  assert.equal(edit.connection.auth.key, '')
})

test('count_tokens never receives template generation parameter edits', async t => {
  const store = createUAStore(join(tempDir(t), 'ua.json'))
  await store.initialize()
  const baseline = (await store.snapshot()).templates.find(item => item.id === 'custom.claude-vscode-2316')
  const saved = await store.saveTemplate({ template: { ...baseline, id: 'custom.token-safe', body: { ...baseline.body, parameters: { defaults: {}, overrides: { max_tokens: 2048 }, remove: [] } } } })
  const result = await store.saveConnection({ connection: { name: 'Tokens', baseURL: 'https://fixture.example', protocol: 'anthropic', auth: { mode: 'none', source: 'stored' }, binding: { mode: 'template', id: saved.template.id, revision: 1 } } })
  const snapshot = await store.snapshot({ secrets: true })
  const body = '{ "model":"claude-test", "messages": [] }'
  const prepared = await prepareUpstream({ snapshot, connection: snapshot.connections[0], input: 'https://fixture.example/v1/messages/count_tokens', init: { method: 'POST', body } })
  assert.equal(prepared.init.body, body)
  assert.equal(result.connection.binding.id, saved.template.id)
})

test('saved API paths must be supported protocol roots rather than unused operation fields', async t => {
  const store = createUAStore(join(tempDir(t), 'ua.json'))
  await store.initialize()
  for (const apiPaths of [{ messages: '/custom' }, { anthropic: 'relative' }, { anthropic: '/v1?x=1' }, { anthropic: '//elsewhere' }]) {
    await assert.rejects(store.saveConnection({ connection: { name: 'Bad', baseURL: 'https://fixture.example', protocol: 'anthropic', auth: { mode: 'none', source: 'stored' }, apiPaths } }))
  }
})
