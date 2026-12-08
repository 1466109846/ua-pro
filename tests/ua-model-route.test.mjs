import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { test } from './harness.mjs'
import { tempDir } from './scratch.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { createUAService } from '../src/ua-service.mjs'
import { protocolForModel } from '../lib/ua-protocol.mjs'
import * as ui from '../ui/pro.js'

async function fixture(t) {
  const store = createUAStore(join(tempDir(t, 'model-route'), 'ua.json'))
  await store.initialize()
  const saved = await store.saveConnection({ connection: { name: 'Site', baseURL: 'https://fixture.invalid/v1', protocol: 'responses', models: ['gpt-one','claude-fable-5-2'], auth: { source: 'stored', mode: 'api-key', key: 'fixture-secret' }, binding: { mode: 'template', id: 'builtin.codex', revision: 1 } } })
  return { store, saved, service: createUAService({ store }) }
}

test('independent site model references use the actual provider prefix', () => {
  assert.equal(typeof ui.gatewayModelReference, 'function')
  assert.equal(ui.gatewayModelReference({ independent: true, siteId: 'any' }, 'claude-fable-5-2'), 'ua-pro-any/claude-fable-5-2')
  assert.equal(ui.gatewayModelReference({ independent: false }, 'gpt-one'), 'ua-pro/gpt-one')
})

test('saving a verified model route updates its protocol and exact template atomically, not other models', async t => {
  const f = await fixture(t)
  const result = await f.service.execute('routes/apply', { connectionId: f.saved.connection.id, model: 'claude-fable-5-2', protocol: 'anthropic', binding: { mode: 'template', id: 'builtin.claude-code', revision: 1 }, expectedGeneration: f.saved.generation })
  const state = await f.store.snapshot({ secrets: true })
  const connection = state.connections[0]
  assert.equal(protocolForModel(connection, 'claude-fable-5-2'), 'anthropic')
  assert.equal(protocolForModel(connection, 'gpt-one'), 'responses')
  assert.equal(connection.binding.id, 'builtin.codex')
  assert.equal(connection.modelBindings['claude-fable-5-2'].id, 'builtin.claude-code')
  assert.equal(connection.auth.key, 'fixture-secret')
  assert.equal(result.generation, f.saved.generation + 1)
  assert.ok(!JSON.stringify(result).includes('fixture-secret'))
})

test('invalid template or stale generation cannot partially save a model protocol', async t => {
  const f = await fixture(t)
  const before = await readFile(f.store.path, 'utf8')
  const data = { connectionId: f.saved.connection.id, model: 'claude-fable-5-2', protocol: 'anthropic', binding: { mode: 'template', id: 'builtin.codex', revision: 99 }, expectedGeneration: f.saved.generation }
  await assert.rejects(f.service.execute('routes/apply', data), /模板/)
  await assert.rejects(f.service.execute('routes/apply', { ...data, expectedGeneration: 999 }), error => error.status === 409)
  assert.equal(await readFile(f.store.path, 'utf8'), before)
})
