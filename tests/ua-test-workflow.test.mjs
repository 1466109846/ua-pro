import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from './harness.mjs'
import * as ui from '../ui/pro.js'

test('validation messages are deduplicated and do not repeat the same field error', () => {
  assert.equal(typeof ui.operationErrorText, 'function')
  assert.equal(ui.operationErrorText({ error: '模板协议不匹配', fields: { template: '模板协议不匹配' } }), '模板协议不匹配')
  assert.equal(ui.operationErrorText({ error: '请检查配置', fields: { a: '地址无效', b: '地址无效', c: '模型为空' } }), '请检查配置\n地址无效\n模型为空')
})

test('test result identity changes with protocol, model, connection, paths and samples', () => {
  assert.equal(typeof ui.testRequestIdentity, 'function')
  const source = { kind: 'infer', connectionId: 'one', protocol: 'responses', model: 'gpt-one', operation: 'responses', templateMode: 'auto', request: { body: { model: 'gpt-one', input: [] }, headers: {} } }
  const baseline = ui.testRequestIdentity(source)
  assert.equal(ui.testRequestIdentity(structuredClone(source)), baseline)
  for (const changed of [{ model: 'claude-one' }, { protocol: 'anthropic' }, { connectionId: 'two' }, { apiPath: '/other/v1' }, { templateMode: 'binding' }, { stream: true }, { request: { body: { input: ['changed'] } } }]) assert.notEqual(ui.testRequestIdentity({ ...source, ...changed }), baseline)
})

test('endpoint preview and test-only template policy are visible before sending', async () => {
  const html = await readFile(new URL('../ui/pro.html', import.meta.url), 'utf8')
  assert.ok(html.includes('value="auto">自动适配本次协议'))
  assert.ok(html.includes('id="test-plan"'))
  assert.ok(html.includes('id="test-plan-url"'))
  assert.ok(html.includes('id="test-api-path"'))
  assert.ok(html.includes('id="test-result-stale"'))
  assert.ok(html.includes('id="test-sample-notice"'))
})
