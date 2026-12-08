import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from './harness.mjs'
import * as ui from '../ui/pro.js'
import { protocolForModel } from '../src/ua-runtime.mjs'

const saved = { id: 'saved', protocol: 'responses', models: ['gpt-existing'], modelProtocols: {} }
const catalog = { source: 'host-cache', models: [{ id: 'claude-existing', name: 'Claude Existing' }, { id: 'gpt-existing', name: 'GPT Existing' }, { id: 'gemini-existing' }] }

test('test picker uses saved and discovered models instead of inventing an example ID', () => {
  assert.equal(typeof ui.testModelOptions, 'function')
  const models = ui.testModelOptions(saved, catalog)
  assert.deepEqual(models.map(model => model.id), ['gpt-existing', 'claude-existing', 'gemini-existing'])
  assert.equal(models[0].name, 'GPT Existing')
  assert.deepEqual(ui.testModelOptions({ models: [] }, catalog).map(model => model.id), ['claude-existing', 'gpt-existing', 'gemini-existing'])
  assert.deepEqual(ui.testModelOptions({ models: [] }, null), [])
})

test('picker changes selection only when the previous model is not in the new connection', () => {
  assert.equal(typeof ui.selectTestModel, 'function')
  const models = [{ id: 'gpt-first' }, { id: 'gpt-second' }]
  assert.equal(ui.selectTestModel(models, 'gpt-second'), 'gpt-second')
  assert.equal(ui.selectTestModel(models, 'claude-example'), 'gpt-first')
  assert.equal(ui.selectTestModel([], 'gpt-example'), '')
})

test('model protocol follows connection and per-model overrides, not the example name', () => {
  assert.equal(typeof ui.testModelProtocol, 'function')
  for (const connection of [saved, { protocol: 'auto', modelProtocols: {} }, { protocol: 'responses', modelProtocols: { 'claude-existing': 'anthropic' } }]) {
    for (const model of ['gpt-existing', 'claude-existing', 'gemini-existing', 'custom-model']) {
      assert.equal(ui.testModelProtocol(connection, model), protocolForModel(connection, model))
    }
  }
  assert.equal(ui.testModelProtocol(null, '', 'anthropic'), 'anthropic')
})

test('picker safely handles empty and malformed entries without exposing unknown names', () => {
  assert.equal(typeof ui.testModelOptions, 'function')
  assert.deepEqual(ui.testModelOptions({ models: [' a ', 'a', '', null, 'bad\nmodel'] }, { models: [null, { id: 7 }, { id: 'b', name: 9 }] }), [{ id: 'a', name: 'a' }, { id: 'b', name: 'b' }])
})

test('Responses test sample uses compatible array input, short output and a test-only cache key', () => {
  const body = ui.sampleBody('responses', 'gpt-existing', false)
  assert.ok(Array.isArray(body.input))
  assert.equal(body.model, 'gpt-existing')
  assert.equal(body.max_output_tokens, 128)
  assert.equal(body.store, false)
  assert.ok(typeof body.prompt_cache_key === 'string' && body.prompt_cache_key)
  assert.equal(body.input[0].content[0].type, 'input_text')
})

test('UA PRO reuses the original sunburst logo rather than a letter tile', async () => {
  const html = await readFile(new URL('../ui/pro.html', import.meta.url), 'utf8')
  assert.ok(html.includes('class="pro-mark" aria-hidden="true"><img'))
  assert.ok(html.includes('src="./icon.svg"'))
  assert.ok(html.includes('class="pro-eyebrow"'))
  assert.ok(!html.includes('aria-hidden="true">UA</span>'))
})

test('test page offers a primary model select and preserves manual entry as an explicit advanced choice', async () => {
  const html = await readFile(new URL('../ui/pro.html', import.meta.url), 'utf8')
  assert.match(html, /<select[^>]*id="test-model-select"/)
  assert.match(html, /id="test-model-status"[^>]*role="status"/)
  assert.match(html, /id="test-model-fetch"/)
  assert.match(html, /id="test-model-manual"/)
  assert.match(html, /id="test-model"/)
})

test('saved-connection model lookup never serializes auth credentials or secret metadata', () => {
  assert.equal(typeof ui.connectionForModelQuery, 'function')
  const connection = {
    id: 'saved', name: 'Local fixture', baseURL: 'http://127.0.0.1:4321', protocol: 'gemini', revision: 4,
    auth: { source: 'stored', mode: 'api-key', key: 'fixture-api-key', value: 'fixture-auth-value' },
    secrets: { key: 'fixture-api-key', value: 'fixture-auth-value' },
  }
  const safe = ui.connectionForModelQuery(connection)
  assert.equal(safe.id, 'saved')
  assert.equal(safe.auth.key, '')
  assert.equal(safe.auth.value, '')
  assert.equal(Object.hasOwn(safe, 'secrets'), false)
  assert.equal(JSON.stringify(safe).includes('fixture-api-key'), false)
  assert.equal(JSON.stringify(safe).includes('fixture-auth-value'), false)
  assert.equal(connection.auth.key, 'fixture-api-key', 'sanitization must not mutate the saved view model')
})

test('Gemini stream toggles return to generateContent and token counting never streams', () => {
  assert.equal(typeof ui.testOperationSelection, 'function')
  assert.deepEqual(ui.testOperationSelection('gemini', 'generateContent', true), { operation: 'streamGenerateContent', stream: true })
  assert.deepEqual(ui.testOperationSelection('gemini', 'streamGenerateContent', false), { operation: 'generateContent', stream: false })
  assert.deepEqual(ui.testOperationSelection('gemini', 'countTokens', true), { operation: 'countTokens', stream: false })
  assert.deepEqual(ui.testOperationSelection('anthropic', 'count_tokens', true), { operation: 'count_tokens', stream: false })
  assert.deepEqual(ui.testOperationSelection('responses', 'responses', true), { operation: 'responses', stream: true })
})
