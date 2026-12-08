import assert from 'node:assert/strict'
import { test } from './harness.mjs'
import { builtinTemplates } from '../src/ua-transform.mjs'
import { templateGroups, forkTemplate, jsonObject, modelProtocolLines, differences, safeTemplate, sampleBody, requestOperation, fillSelectedModels, modelCatalogStatus, catalogFor, catalogModels } from '../ui/pro.js'

test('new template is a full independent baseline copy with provenance and no old id', () => {
  const base = builtinTemplates()[0]
  const copy = forkTemplate(base, ' My copy ')
  assert.equal(copy.kind, 'custom')
  assert.equal(copy.id, undefined)
  assert.equal(copy.name, 'My copy')
  assert.deepEqual(copy.basedOn, { id: base.id, revision: base.revision })
  assert.deepEqual(copy.headers, base.headers)
  copy.headers[0].value = 'changed'
  assert.notEqual(base.headers[0].value, 'changed')
})

test('history groups immutable versions and differences expose paths rather than secret values', () => {
  const groups = templateGroups([{ id: 'a', revision: 1 }, { id: 'b', revision: 1 }, { id: 'a', revision: 2 }])
  assert.equal(groups[0][0].revision, 2)
  assert.deepEqual(differences({ a: 1 }, { a: 2, b: true }), [{ path: 'a', action: '修改' }, { path: 'b', action: '新增' }])
  assert.ok(!JSON.stringify(safeTemplate({ headers: [{ name: 'x-secret', value: 'secret' }] })).includes('"value":"secret"'))
})

test('form helpers reject invalid object JSON and unsupported protocol mappings', () => {
  assert.deepEqual(jsonObject('', 'value'), {})
  for (const text of ['[]', 'null', '{bad']) assert.throws(() => jsonObject(text, '字段'))
  assert.deepEqual(modelProtocolLines('gpt-x = responses\nclaude-x=anthropic'), { 'gpt-x': 'responses', 'claude-x': 'anthropic' })
  for (const text of ['x', 'x=bad', '__proto__=responses']) assert.throws(() => modelProtocolLines(text))
})

test('fetched model selection appends without duplicates or explicitly replaces manual entries', () => {
  assert.equal(fillSelectedModels('manual\ngpt-one', ['gpt-one', 'gpt-two']), 'manual\ngpt-one\ngpt-two')
  assert.equal(fillSelectedModels('manual', ['gpt-two', 'gpt-two'], true), 'gpt-two')
  assert.equal(fillSelectedModels('manual', []), 'manual')
})

test('test samples use the selected protocol without aliasing message structures', () => {
  assert.equal(sampleBody('anthropic','claude',false).max_tokens,128)
  assert.equal(sampleBody('responses','gpt',true).stream,true)
  assert.equal(sampleBody('chat-completions','chat',false).messages[0].role,'user')
  assert.equal(sampleBody('gemini','gemini',true).contents[0].parts[0].text,'Reply with OK.')
})

test('uncertain writes never masquerade as failure safe to retry', async () => {
  const sent = []
  const fetcher = async (url, init) => { sent.push({ url, init }); return Response.json({ saved: true }) }
  const result = await requestOperation(fetcher, 'templates/save', { template: {} }, 'op-1')
  assert.equal(result.ok,true)
  assert.equal(JSON.parse(sent[0].init.body).operationId,'op-1')
  assert.equal((await requestOperation(async()=>{throw new Error('network')},'templates/save',{},'op-2')).unknown,true)
  assert.equal((await requestOperation(async()=>Response.json({ code:'save-pending' },{status:409}),'templates/save',{},'op-3')).unknown,true)
  assert.equal((await requestOperation(async()=>Response.json({error:'invalid'},{status:400}),'templates/save',{},'op-4')).unknown,false)
})

const catalogTime = new Date(2026, 10, 8, 9, 5)
const catalog = (extra = {}) => ({ models: [{ id: 'claude-a', name: 'Claude A' }, { id: 'claude-b', name: 'Claude B' }], count: 2, checkedAt: catalogTime.toISOString(), source: 'host-cache', cached: true, stale: true, ...extra })

test('saved connection catalog names host or last-fetch source and time and never claims a fresh fetch', () => {
  const host = modelCatalogStatus(catalog())
  for (const part of ['宿主已发现的模型', '2026-11-08 09:05', '2 个', '这是缓存，不代表本次刷新成功']) assert.ok(host.includes(part), host)
  assert.ok(!host.includes('已获取') && !host.includes('刷新失败'), host)
  const management = modelCatalogStatus(catalog({ source: 'management-cache', checkedAt: catalogTime.getTime() }))
  assert.ok(management.includes('上次获取的模型') && management.includes('2026-11-08 09:05'), management)
  assert.ok(modelCatalogStatus(catalog({ checkedAt: 'not-a-date' })).includes('时间未知'))
})

test('refresh failure with retained cache reports the safe reason, kept count, source and time', () => {
  const status = modelCatalogStatus(catalog({ refreshError: { code: 'network', message: '上游连接被重置' } }))
  for (const part of ['刷新失败', '上游连接被重置', '2 个', '宿主已发现的模型', '2026-11-08 09:05', '这是缓存，不代表本次刷新成功']) assert.ok(status.includes(part), status)
  assert.ok(!status.includes('已获取'), status)
  const coded = modelCatalogStatus(catalog({ source: 'management-cache', refreshError: { code: 'upstream-unavailable' } }))
  assert.ok(coded.includes('刷新失败') && coded.includes('upstream-unavailable') && coded.includes('上次获取的模型'), coded)
  const masked = modelCatalogStatus(catalog({ refreshError: { message: 'denied Bearer abc123secretvalue ' + 'x'.repeat(400) } }))
  assert.ok(!masked.includes('abc123secretvalue') && masked.length < 400, masked)
  const unflagged = modelCatalogStatus({ models: [], refreshError: { message: 'socket reset' } })
  assert.ok(unflagged.includes('刷新失败') && unflagged.includes('缓存为空') && !unflagged.includes('已获取'), unflagged)
})

test('live fetch keeps the existing success wording and empty results stay honest', () => {
  assert.equal(modelCatalogStatus({ models: [{ id: 'a' }, { id: 'b' }], source: 'upstream', cached: false, stale: false }), '已获取 2 个模型。选择后追加或替换，下方手填内容尚未改变。')
  assert.equal(modelCatalogStatus({ models: [{ id: 'a' }] }), '已获取 1 个模型。选择后追加或替换，下方手填内容尚未改变。')
  assert.equal(modelCatalogStatus({ models: [], source: 'upstream', cached: false, stale: false }), '上游返回空模型列表，手填内容已保留。')
  assert.match(modelCatalogStatus({ models: [{ id: 'a' }], catalogWarning: '模型目录未能保存' }), /已获取 1 个模型.*模型目录未能保存/)
  const emptyCache = modelCatalogStatus(catalog({ models: [], count: 0 }))
  assert.ok(emptyCache.includes('缓存为空') && emptyCache.includes('不代表本次刷新成功') && !emptyCache.includes('已获取'), emptyCache)
})

test('cached catalogs come only from modelCatalogs of the saved connection id, never from saved manual models', () => {
  const state = { connections: [{ id: 'c1', models: ['manual-only'] }], modelCatalogs: { c1: catalog({ cached: false, refreshError: { message: 'old' } }) } }
  const entry = catalogFor(state, 'c1')
  assert.equal(entry.cached, true)
  assert.equal(entry.refreshError, undefined)
  assert.deepEqual(catalogModels(entry), ['claude-a', 'claude-b'])
  assert.ok(!modelCatalogStatus(entry).includes('已获取'))
  for (const [value, id] of [[state, 'c2'], [state, undefined], [{ connections: state.connections }, 'c1'], [{ modelCatalogs: {} }, '__proto__'], [{ modelCatalogs: { c1: { models: 'bad' } } }, 'c1']]) assert.equal(catalogFor(value, id), null)
  assert.deepEqual(catalogModels({ models: [{ id: ' a ' }, { id: 'a' }, { name: 'no id' }, null, { id: '' }] }), ['a'])
  assert.deepEqual(catalogModels({}), [])
})
