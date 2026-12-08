import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { tempDir } from './scratch.mjs'
import { listenLoopback } from './loopback.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { createProfileStore } from '../src/store.mjs'
import { createUAService } from '../src/ua-service.mjs'
import { startSetupServer } from '../src/setup-server.mjs'
import { test } from './harness.mjs'
import { viewFromHash, protocolLabel, connectionCardSummary, sessionRows, operationFieldTarget, bindingTemplateLabel, testTemplateLabel, templateGroups } from '../ui/pro.js'
import * as ui from '../ui/pro.js'
import { createTestPlan } from '../lib/ua-test-plan.mjs'
import { builtinTemplates } from '../src/ua-transform.mjs'

const source = () => readFile(new URL('../ui/pro.js', import.meta.url), 'utf8')

test('hash routing maps every known view and falls back to overview', () => {
  for (const view of ['overview', 'connections', 'templates', 'tests', 'settings']) assert.equal(viewFromHash(`#${view}`), view)
  assert.equal(viewFromHash('templates'), 'templates', 'internal callers pass bare view names')
  for (const hash of ['', '#', '#unknown', '#__proto__', '#Templates', '##templates']) assert.equal(viewFromHash(hash), 'overview')
  assert.equal(viewFromHash(undefined), 'overview')
})

test('protocol IDs are shown with the same names the form selectors use', () => {
  assert.equal(protocolLabel('anthropic'), 'Messages')
  assert.equal(protocolLabel('responses'), 'Responses')
  assert.equal(protocolLabel('chat-completions'), 'Chat Completions')
  assert.equal(protocolLabel('gemini'), 'Gemini')
  assert.equal(protocolLabel('auto'), '自动（按请求协议）')
  assert.equal(protocolLabel('custom-x'), 'custom-x')
  assert.equal(protocolLabel(''), '未选择')
})

test('connection cards keep the address apart from the protocol and credential source', () => {
  const card = connectionCardSummary({ baseURL: 'https://relay.example.invalid/v1', protocol: 'anthropic', auth: { source: 'stored' } })
  assert.deepEqual(card, { address: 'https://relay.example.invalid/v1', detail: '默认协议 Messages · 本地连接凭据' })
  assert.equal(connectionCardSummary({ baseURL: 'x', protocol: 'auto', auth: { source: 'host' } }).detail, '默认协议 自动（按请求协议） · 宿主凭据')
})

test('session information uses readable labels and hides internal fields', () => {
  assert.deepEqual(sessionRows({ mode: 'editor', state: 'active', savedAt: null, saveStatus: true }), [['会话类型', '编辑会话'], ['状态', '进行中'], ['本次保存', '尚未保存']])
  const rows = sessionRows({ mode: 'authorization', state: 'saved', savedAt: '2026-11-12T08:05:00.000Z', saveStatus: true })
  assert.deepEqual(rows.slice(0, 2), [['会话类型', '授权会话'], ['状态', '已保存']])
  assert.equal(rows[2][0], '本次保存')
  assert.match(rows[2][1], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  assert.deepEqual(sessionRows({ mode: 'other', state: 'odd' }).slice(0, 2), [['会话类型', 'other'], ['状态', 'odd']])
  assert.deepEqual(sessionRows(undefined), [])
  assert.ok(sessionRows({ saveStatus: true }).every(([label]) => label !== 'saveStatus'))
})

test('server field errors map to the connection form control that caused them', () => {
  assert.equal(operationFieldTarget('connections/save', { siteId: 'x' }), 'conn-site')
  assert.equal(operationFieldTarget('connections/save', { name: 'x' }), 'conn-name')
  assert.equal(operationFieldTarget('connections/save', { baseURL: 'x' }), 'conn-base')
  assert.equal(operationFieldTarget('connections/save', { auth: 'x' }), 'conn-auth-mode')
  assert.equal(operationFieldTarget('connections/save', { modelProtocols: 'x' }), 'conn-model-protocols')
  assert.equal(operationFieldTarget('connections/save', { newApiAccountId: 'x' }), 'conn-site-account')
  assert.equal(operationFieldTarget('templates/save', { name: 'x' }), 'tpl-name')
  assert.equal(operationFieldTarget('bindings/apply', { connectionIds: 'x' }), '')
  assert.equal(operationFieldTarget('connections/save', { unknownField: 'x' }), '')
  assert.equal(operationFieldTarget('connections/save', undefined), '')
})

test('a matching binding is described once without duplicating the template label', () => {
  const templates = builtinTemplates()
  const connection = { id: 'c', name: 'C', baseURL: 'https://relay.example.invalid', protocol: 'anthropic', apiPaths: {}, models: ['claude-x'], modelProtocols: {}, modelBindings: {}, binding: { mode: 'template', id: 'builtin.claude-code', revision: 1 } }
  const plan = createTestPlan({ snapshot: { templates, connections: [connection] }, connection, kind: 'preview', protocol: 'anthropic', model: 'claude-x', operation: 'messages', stream: false, templateMode: 'binding' })
  assert.equal(plan.resolution.mode, 'binding')
  assert.equal(plan.resolution.message, '按连接绑定选择')
})

test('template labels keep the revision and the real client version distinct', () => {
  const rev1 = { id: 'builtin.claude-code', name: 'Claude Code', revision: 1, identity: { version: '2.1.296' } }
  const rev2 = { id: 'builtin.claude-code', name: 'Claude Code', revision: 2, identity: { version: '2.1.329' } }
  const custom = { id: 'custom.browser', name: 'Browser Claude', revision: 1, identity: { version: '2.1.296' } }
  assert.equal(bindingTemplateLabel({ mode: 'template', id: 'builtin.claude-code', revision: 2 }, [rev1, rev2]), 'Claude Code @2（CLI 2.1.329）')
  assert.equal(bindingTemplateLabel({ mode: 'template', id: 'builtin.claude-code', revision: 1 }, [rev1, rev2]), 'Claude Code @1（CLI 2.1.296）')
  assert.equal(bindingTemplateLabel({ mode: 'template', id: 'custom.browser', revision: 1 }, [custom]), 'Browser Claude@1', 'custom names keep their existing label')
  assert.equal(bindingTemplateLabel({ mode: 'template', id: 'missing.template', revision: 9 }, [rev1, rev2]), 'missing.template @ 9')
  assert.equal(bindingTemplateLabel({ mode: 'auto' }, []), '自动：固定 Codex / Claude 版本')
  assert.equal(bindingTemplateLabel({ mode: 'passthrough' }, []), '普通转发')
  assert.equal(testTemplateLabel({ templateId: 'builtin.claude-code', revision: 2 }, [rev1, rev2]), 'Claude Code @2（CLI 2.1.329）')
  assert.equal(testTemplateLabel({ templateId: 'custom.preview-draft', revision: 1, template: { id: 'custom.preview-draft', name: 'Draft', revision: 1, identity: { version: '2.1.296' } } }), 'Draft@1')
  assert.equal(testTemplateLabel({ templateId: null, revision: null }), '普通转发')
})

test('template groups list the newest revision first for bindings and previews', () => {
  const rev1 = { id: 'builtin.claude-code', name: 'Claude Code', revision: 1, identity: { version: '2.1.296' } }
  const rev2 = { id: 'builtin.claude-code', name: 'Claude Code', revision: 2, identity: { version: '2.1.329' } }
  assert.deepEqual(templateGroups([rev1, rev2])[0].map(item => item.revision), [2, 1])
})

test('built-in Claude revisions and a detached preview show the exact CLI version', () => {
  const templates = builtinTemplates()
  assert.equal(bindingTemplateLabel({ mode: 'template', id: 'builtin.claude-code', revision: 2 }, templates), 'Claude Code @2（CLI 2.1.329）')
  assert.equal(bindingTemplateLabel({ mode: 'template', id: 'builtin.claude-code', revision: 1 }, templates), 'Claude Code @1（CLI 2.1.296）')
  const plan = createTestPlan({ snapshot: { templates, connections: [] }, connection: null, kind: 'preview', protocol: 'anthropic', model: 'claude-x', operation: 'messages', stream: false, templateMode: 'auto' })
  assert.equal(plan.revision, 2)
  assert.equal(testTemplateLabel(plan), 'Claude Code @2（CLI 2.1.329）')
})

test('an auto binding keeps its saved old pin and still labels the old CLI version', () => {
  const templates = builtinTemplates()
  const pin = { id: 'builtin.claude-code', revision: 1 }
  const connection = { id: 'c', name: 'C', baseURL: 'https://relay.example.invalid', protocol: 'anthropic', apiPaths: {}, models: ['claude-x'], modelProtocols: {}, modelBindings: {}, binding: { mode: 'auto', resolvedVersions: { anthropic: pin } } }
  const plan = createTestPlan({ snapshot: { templates, connections: [connection] }, connection, kind: 'preview', protocol: 'anthropic', model: 'claude-x', operation: 'messages', stream: false, templateMode: 'auto' })
  assert.equal(plan.revision, 1)
  assert.equal(testTemplateLabel(plan), 'Claude Code @1（CLI 2.1.296）')
  assert.deepEqual(connection.binding.resolvedVersions.anthropic, { id: 'builtin.claude-code', revision: 1 })
})

test('template entry points reuse the shared label and do not pin revision 1', async () => {
  const code = await source()
  assert.match(code, /formatTemplateLabel \} from '\.\.\/lib\/ua-test-plan\.mjs'/)
  assert.match(code, /node\('h3', formatTemplateLabel\(latest\)\)/)
  assert.match(code, /map\(item => \[String\(item\.revision\), formatTemplateLabel\(item\)\]\)/)
  assert.match(code, /map\(items => \[keyOf\(items\[0\]\), formatTemplateLabel\(items\[0\]\)\]\)/)
  assert.match(code, /text\('tpl-revision', item\.id \? formatTemplateLabel\(item\)/)
  assert.match(code, /const connection = selectedTestConnection\(\) \?\? null/)
  assert.doesNotMatch(code, /builtin\.codex@1/)
  assert.doesNotMatch(code, /id: 'builtin\.claude-code', revision: 1/)
})

test('operation feedback reaches the form the user is looking at', async () => {
  const code = await source()
  assert.match(code, /addEventListener\('hashchange'/, 'navigation must follow hash changes')
  assert.doesNotMatch(code, /history\.replaceState\(null, '', `#\$\{next\}`\)/, 'view changes must create history entries')
  assert.match(code, /function revealPanel\(/, 'opened panels must be revealed')
  assert.match(code, /'templates\/remove': 'history-error'/, 'history dialog errors must stay inside the dialog')
  assert.match(code, /'connections\/save': 'connection-form-error'/, 'connection save errors must stay inside the form')
  assert.match(code, /text\('connection-form-status', ?connectionSaveMessage\(/, 'connection saves must report next to the save button')
  assert.match(code, /\$\('tpl-save'\)\.hidden = item\.kind === 'builtin'/, 'read-only templates hide draft actions')
  const sync = code.slice(code.indexOf('  async function syncToHost()'), code.indexOf("  $('host-sync').addEventListener"))
  assert.match(sync, /syncDraftBeforeHostSync/)
  assert.match(sync, /dirtyConnection/)
  assert.doesNotMatch(sync, /allowLeave\(/, 'sync must not ask to discard the very draft it should save')
})

test('a saved-connection test opens a direct model request and confirms the exact saved target', async () => {
  const code = await source()
  const openTest = code.slice(code.indexOf('function openTest('), code.indexOf('function renderTest('))
  assert.match(openTest, /\$\('test-kind'\)\.value\s*=\s*connectionId\s*\?\s*'infer'\s*:\s*'preview'/)
  assert.match(code, /payload\.expectedGeneration = state\.generation/)
  assert.match(code, /payload\.expectedConnectionRevision = selectedTestConnection\(\)\?\.revision/)
  assert.match(code, /payload\.confirmNetwork = true/)

  let request
  const response = await ui.requestOperation(async (url, options) => {
    request = { url, options }
    return { ok: true, json: async () => ({ result: { status: 'passed' } }) }
  }, 'test', { kind: 'infer', connectionId: 'saved-connection', model: 'gemini-flash', confirmNetwork: true }, 'op-direct-test')
  assert.equal(response.ok, true)
  assert.equal(request.url, './api/pro/test')
  assert.deepEqual(JSON.parse(request.options.body), {
    kind: 'infer', connectionId: 'saved-connection', model: 'gemini-flash', confirmNetwork: true, operationId: 'op-direct-test',
  })
})

test('switching passthrough to a test template exposes the route-save action', () => {
  assert.equal(typeof ui.testRouteNeedsSave, 'function')
  const plan = { protocol: 'gemini', templateId: 'custom.gemini', revision: 3 }
  assert.equal(ui.testRouteNeedsSave({ mode: 'passthrough' }, 'gemini', plan), true)
  assert.equal(ui.testRouteNeedsSave({ mode: 'passthrough' }, 'gemini', { protocol: 'gemini', templateId: null }), false)
  assert.equal(ui.testRouteNeedsSave({ mode: 'template', id: 'custom.gemini', revision: 3 }, 'gemini', plan), false)
  assert.equal(ui.testRouteNeedsSave({ mode: 'template', id: 'custom.gemini', revision: 2 }, 'gemini', plan), true)
  assert.equal(ui.testRouteNeedsSave({ mode: 'passthrough' }, 'responses', plan), true)
  assert.equal(ui.testRouteNeedsSave({ mode: 'auto', resolvedVersions: { gemini: { id: 'custom.gemini', revision: 3 } } }, 'gemini', plan), false)
  assert.equal(ui.testRouteNeedsSave({ mode: 'auto', resolvedVersions: {} }, 'gemini', plan), true)
  assert.equal(ui.testRouteNeedsSave({ mode: 'template', id: 'custom.gemini', revision: 3 }, 'gemini', { protocol: 'gemini', templateId: null }), true)
})

test('host sync saves a dirty connection draft first and skips sync when saving fails', async () => {
  assert.equal(typeof ui.syncDraftBeforeHostSync, 'function')
  const calls = []
  const draft = { name: 'Fixture site', siteId: 'fixture-site', auth: { key: 'fixture-key' } }
  const synced = await ui.syncDraftBeforeHostSync({ draft,
    save: async value => { calls.push(['save', value]); return true },
    sync: async () => { calls.push(['sync']); return { connections: [{ connectionId: 'fixture', status: 'registered' }] } },
  })
  assert.equal(synced, true)
  assert.deepEqual(calls, [['save', draft], ['sync']])

  calls.length = 0
  const failedSave = await ui.syncDraftBeforeHostSync({ draft,
    save: async value => { calls.push(['save', value]); return false },
    sync: async () => { calls.push(['sync']); return { connections: [{ status: 'registered' }] } },
  })
  assert.equal(failedSave, false)
  assert.deepEqual(calls, [['save', draft]])

  calls.length = 0
  const failedSync = await ui.syncDraftBeforeHostSync({ draft,
    save: async value => { calls.push(['save', value]); return true },
    sync: async () => { calls.push(['sync']); return { connections: [{ connectionId: 'fixture', status: 'failed', message: 'credential conflict' }] } },
  })
  assert.equal(failedSync, false)
  assert.deepEqual(calls, [['save', draft], ['sync']])
  assert.equal(ui.hostSyncConfirmed({ connections: [{ status: 'registered' }, { status: 'disabled' }] }), true)
  assert.equal(ui.hostSyncConfirmed({ connections: [{ status: 'registered' }, { status: 'failed' }] }), false)
  assert.equal(ui.hostSyncConfirmed({}), false)
})

// Exercise the actual click handlers together with run/recover, without a live host.
async function hostSyncInteraction({ result, respond } = {}) {
  const code = await source()
  const elements = new Map()
  const makeElement = id => ({ id, value: '', checked: false, hidden: false, disabled: false, dataset: {}, children: [], attributes: {}, listeners: {}, ownText: '',
    get textContent() { return this.ownText + this.children.map(child => child.textContent).join('\n') },
    set textContent(value) { this.ownText = String(value); this.children = [] },
    replaceChildren(...children) { this.ownText = ''; this.children = children; this.replaced = true },
    append(...children) { this.children.push(...children) },
    setAttribute(name, value) { this.attributes[name] = value },
    addEventListener(type, callback) { (this.listeners[type] ??= []).push(callback) },
    async dispatch(type) { if (this.disabled) return; for (const listener of this.listeners[type] ?? []) await listener({ preventDefault() {}, target: this }) },
    querySelectorAll() { return [] }, closest() { return null }, focus() {}, scrollIntoView() {},
  })
  const element = id => { if (!elements.has(id)) elements.set(id, makeElement(id)); return elements.get(id) }
  const body = makeElement('body')
  const draft = { id: 'saved-one', name: '客户端过期账号名', baseURL: 'http://127.0.0.1:4321', revision: 1, auth: { mode: 'api-key', key: '' } }
  const calls = [], windowEvents = {}
  const lookup = id => body.replaced ? null : element(id)
  const scope = { ...ui, loading: false, pending: null, operation: null, modelQuery: null, view: 'overview', location: { hash: '#connections' },
    dirtyConnection: false, dirtyTemplate: false, dirtyTestSample: false, dirtyConnectionAccount: false,
    connection: structuredClone(draft), connectionBaseline: ui.connectionDraftFingerprint(draft),
    state: { connections: [structuredClone(draft)], templates: [], runtime: { mode: 'host' }, generation: 1 },
    crypto: { randomUUID: () => 'original-sync-operation' },
    document: { body, getElementById: lookup, createElement: () => makeElement(''), querySelectorAll: () => [...elements.values()] },
    $: lookup, node: (tag, content, className) => { const node = makeElement(''); node.tag = tag; node.className = className; if (content !== undefined) node.textContent = content; return node },
    text: (id, value) => { element(id).textContent = value },
    status: value => { element('pro-status').textContent = value },
    showError: error => { element('pro-error').hidden = !error; element('pro-error').textContent = error?.message ?? error ?? '' },
    showFormError: (_action, error) => { element('connection-form-error').textContent = error.error; return true },
    clearFormFeedback() {}, renderState() {}, connectionDraft: () => structuredClone(draft),
    editConnection: connection => { scope.connection = connection; Object.assign(draft, connection); scope.connectionBaseline = ui.connectionDraftFingerprint(draft) },
    window: { confirm: () => true, addEventListener: (type, callback) => { windowEvents[type] = callback } },
  }
  const reply = (data, ok = true) => ({ ok, json: async () => data })
  scope.fetch = async (url, options) => {
    const call = { url, body: options?.body ? JSON.parse(options.body) : null }
    calls.push(call)
    if (respond) return respond(call, scope, reply)
    if (url === './api/pro/state') return reply(scope.state)
    if (url === './api/pro/connections/save') return reply({ connection: { ...draft, revision: 2 }, registration: 'registered', host: { provider: 'ua-pro-MiXeD' } })
    if (url === './api/pro/connections/sync') return reply(result)
    throw new Error(`Unexpected request: ${url}`)
  }
  element('connection-form').hidden = true
  for (const id of ['host-sync', 'pro-close', 'pro-reload', 'pro-recover', 'pro-pending', 'pro-pending-text', 'test-cancel', 'connection-save']) element(id)
  const operations = code.slice(code.indexOf('  function isDirty()'), code.indexOf('  function navigate('))
  const sync = code.slice(code.indexOf('  async function saveConnectionDraft('), code.indexOf("  for (const form of ['connection-form'"))
  const save = code.slice(code.indexOf("  $('connection-form').addEventListener('submit', async event =>"), code.indexOf("  $('connection-cancel').addEventListener"))
  const windowGuards = code.slice(code.indexOf("  window.addEventListener('beforeunload'"), code.indexOf('\n  try { await refresh();navigate'))
  runInNewContext(`${operations}\n${sync}\n${save}\n${windowGuards}`, scope)
  return { scope, element, body, calls, draft, reply, windowEvents,
    async click(id) { await element(id).dispatch('click'); for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)) },
    async save() { await element('connection-form').dispatch('submit') },
  }
}

function submittedSync(overrides = {}) {
  return { connections: [{ connectionId: 'saved-one', name: '服务端写入账号', account: 'host-account', provider: 'ua-pro-MiXeD', status: 'registered' }],
    message: '账号已写入', handoff: { state: 'submitted', provider: 'ua-pro-MiXeD', otherProviders: [] }, ...overrides }
}

test('sync click shows a server-confirmed handoff terminal without refreshing or cancelling the ended session', async () => {
  const f = await hostSyncInteraction({ result: submittedSync() })
  await f.click('host-sync')
  assert.equal(f.body.replaced, true, 'successful handoff must replace the editable management page')
  assert.match(f.body.textContent, /账号已写入/)
  assert.match(f.body.textContent, /已交回 Magpie.*当前供应商/)
  assert.match(f.body.textContent, /ua-pro-MiXeD/)
  assert.match(f.body.textContent, /服务端写入账号/)
  assert.doesNotMatch(f.body.textContent, /客户端过期账号名|ua-pro-mixed/)
  assert.match(f.body.textContent, /不代表.*可见|未.*核验.*可见/)
  assert.deepEqual(f.calls, [{ url: './api/pro/connections/sync', body: { operationId: 'original-sync-operation' } }])
})

test('a submitted terminal survives browser history changes and no longer prompts about unsaved work', async () => {
  const f = await hostSyncInteraction({ result: submittedSync() })
  await f.click('host-sync')
  assert.equal(f.body.replaced, true)
  assert.doesNotThrow(() => f.windowEvents.hashchange())
  let prompted = false
  f.windowEvents.beforeunload({ preventDefault() { prompted = true } })
  assert.equal(prompted, false)
  assert.equal(f.calls.length, 1)
})

test('submitted handoff requires all rows confirmed and calls out other registered providers and degradation', async () => {
  const result = submittedSync({ connections: [
    { ...submittedSync().connections[0], degraded: true, message: '当前供应商账号已写入，另有降级项需核对' },
    { connectionId: 'other', name: '其他范围账号', provider: 'ua-pro-OtherCase', status: 'registered' },
    { connectionId: 'disabled', provider: 'ua-pro-MiXeD', status: 'disabled' },
  ], handoff: { state: 'submitted', provider: 'ua-pro-MiXeD', otherProviders: ['ua-pro-OtherCase'] } })
  const f = await hostSyncInteraction({ result })
  await f.click('host-sync')
  assert.equal(f.body.replaced, true)
  assert.match(f.body.textContent, /当前供应商：ua-pro-MiXeD/)
  assert.match(f.body.textContent, /ua-pro-OtherCase/)
  assert.match(f.body.textContent, /另行核对/)
  assert.match(f.body.textContent, /降级/)
  assert.match(f.body.textContent, /其他范围账号/)
  assert.equal(f.calls.length, 1)
})

test('partial and wrong-provider receipts never complete the page on click or original-operation recovery', async () => {
  const receipts = [
    ...['ua-pro-mixed', 'ua-pro', undefined].map(provider => submittedSync({ connections: [{ ...submittedSync().connections[0], provider, degraded: true, message: '未注册当前入口供应商' }] })),
    submittedSync({ connections: [{ provider: 'ua-pro-MiXeD', status: 'disabled' }, { provider: 'ua-pro-other', status: 'registered' }] }),
    ...['failed', 'reload-required', 'running', undefined].map(status => submittedSync({ connections: [submittedSync().connections[0], { provider: 'ua-pro-other', status, message: '其他范围尚未全部写入' }] })),
  ]
  for (const result of receipts) {
    for (const recovering of [false, true]) {
      const f = await hostSyncInteraction(recovering ? { respond: (call, _scope, reply) => {
        if (call.url === './api/pro/connections/sync') throw new Error('lost response')
        if (call.url === './api/pro/operations?id=original-sync-operation') return reply({ state: 'saved', result })
        throw new Error(`Unexpected request: ${call.url}`)
      } } : { result })
      await f.click('host-sync')
      if (recovering) await f.click('pro-recover')
      assert.notEqual(f.body.replaced, true, JSON.stringify({ result, recovering }))
      assert.equal(f.scope.pending, null)
      assert.equal(f.element('host-sync').disabled, false)
      assert.match(f.element('pro-status').textContent, /未确认回交/)
      assert.doesNotMatch(f.element('pro-status').textContent, /同步成功|已确认原操作完成/)
      assert.equal(f.calls.filter(call => call.url === './api/pro/connections/sync').length, 1)
      assert.equal(f.calls.length, recovering ? 2 : 1)
    }
  }
})

test('missing or incomplete handoff keeps the page editable and never reports sync success', async () => {
  const cases = [
    { connections: [], message: '旧后端同步成功' },
    { connections: submittedSync().connections, message: '旧后端同步成功' },
    { connections: [{ ...submittedSync().connections[0], status: 'failed', message: '当前账号写入冲突' }] },
    { connections: [submittedSync().connections[0], { connectionId: 'partial', status: 'failed', message: '部分账号未写入' }] },
    { connections: [{ connectionId: 'other', provider: 'ua-pro-OtherCase', status: 'reload-required', message: '不属于当前入口' }] },
    submittedSync({ connections: [] }),
    submittedSync({ connections: [{ provider: 'ua-pro-MiXeD', status: 'disabled' }] }),
    submittedSync({ handoff: { state: 'pending', provider: 'ua-pro-MiXeD' } }),
    { connections: [submittedSync().connections[0], { provider: 'ua-pro-MiXeD', status: 'failed', message: '当前范围部分失败' }] },
  ]
  for (const result of cases) {
    const f = await hostSyncInteraction({ result })
    await f.click('host-sync')
    assert.notEqual(f.body.replaced, true, JSON.stringify(result))
    assert.equal(f.element('host-sync').disabled, false)
    const feedback = f.element('pro-status').textContent + f.element('pro-error').textContent
    assert.match(feedback, /未.*确认|未完成|没有.*账号/)
    assert.doesNotMatch(feedback, /同步成功|宿主同步完成|已交回 Magpie/)
    for (const item of result.connections.filter(item => item.status === 'failed' || item.status === 'reload-required')) assert.ok(feedback.includes(item.message))
    assert.equal(f.calls.length, 1)
  }
  assert.equal(ui.hostSyncConfirmed({ connections: [] }), false, 'an empty set cannot confirm a sync')
  assert.equal(ui.hostSyncConfirmed({ connections: [{ status: 'disabled' }] }), false, 'disabled-only responses did not write an account')
})

test('lost sync response recovers the original operation into exactly the same terminal without another sync', async () => {
  const result = submittedSync()
  const direct = await hostSyncInteraction({ result })
  await direct.click('host-sync')
  const f = await hostSyncInteraction({ respond: (call, _scope, reply) => {
    if (call.url === './api/pro/connections/sync') throw new Error('response lost after submission')
    if (call.url === './api/pro/operations?id=original-sync-operation') return reply({ state: 'saved', result })
    throw new Error(`Ended sessions must not be refreshed: ${call.url}`)
  } })
  await f.click('host-sync')
  assert.equal(f.scope.pending?.id, 'original-sync-operation')
  assert.match(f.element('pro-status').textContent, /未知/)
  assert.equal(f.body.replaced, undefined)
  await f.click('host-sync')
  await f.click('pro-close')
  await f.click('pro-reload')
  assert.equal(f.calls.length, 1, 'unknown operations stay locked')
  await f.click('pro-recover')
  assert.equal(f.body.replaced, true)
  assert.equal(f.body.textContent, direct.body.textContent)
  assert.equal(f.scope.pending, null)
  assert.deepEqual(f.calls.map(call => call.url), ['./api/pro/connections/sync', './api/pro/operations?id=original-sync-operation'])
})

test('recovery retains the original lock for running or unavailable operations and directs closed sessions back to Magpie', async () => {
  for (const outcome of ['running', 'not-found', 'closed', 'network-error']) {
    const f = await hostSyncInteraction({ respond: (call, _scope, reply) => {
      if (call.url === './api/pro/connections/sync') throw new Error('lost response')
      if (call.url.includes('/operations?')) {
        if (outcome === 'network-error') throw new Error('closed server')
        return reply(outcome === 'closed' ? { error: '管理会话已关闭' } : { state: outcome }, outcome !== 'closed')
      }
      throw new Error(`Unexpected request: ${call.url}`)
    } })
    await f.click('host-sync')
    await f.click('pro-recover')
    assert.equal(f.scope.pending?.id, 'original-sync-operation')
    assert.equal(f.element('host-sync').disabled, true)
    assert.notEqual(f.body.replaced, true)
    const feedback = f.element('pro-pending-text').textContent + f.element('pro-error').textContent
    assert.match(feedback, /不.*重复提交/)
    if (outcome !== 'running') assert.match(feedback, /回.*Magpie.*核对/)
    await f.click('host-sync')
    await f.click('pro-close')
    assert.equal(f.calls.filter(call => call.url === './api/pro/connections/sync').length, 1)
    assert.equal(f.calls.length, 2)
  }
})

test('recovered partial or other-scope sync results retain the page without claiming handoff', async () => {
  for (const result of [
    { connections: [{ connectionId: 'partial', status: 'failed', message: '部分写入失败' }] },
    { connections: [{ connectionId: 'other', provider: 'ua-pro-other', status: 'registered' }] },
  ]) {
    const f = await hostSyncInteraction({ respond: (call, _scope, reply) => {
      if (call.url === './api/pro/connections/sync') throw new Error('lost response')
      if (call.url.includes('/operations?')) return reply({ state: 'saved', result })
      throw new Error(`Unexpected request: ${call.url}`)
    } })
    await f.click('host-sync')
    await f.click('pro-recover')
    assert.notEqual(f.body.replaced, true)
    assert.equal(f.scope.pending, null)
    assert.match(f.element('pro-status').textContent, /未.*确认|未完成/)
    assert.doesNotMatch(f.element('pro-status').textContent, /已确认原操作完成|同步成功/)
    assert.equal(f.calls.length, 2)
  }
})

test('sync click saves its dirty connection first but preserves failed or unknown saves and unrelated drafts', async () => {
  const f = await hostSyncInteraction({ result: submittedSync() })
  f.element('connection-form').hidden = false
  f.draft.name = '新的连接名'
  f.scope.dirtyConnection = true
  await f.click('host-sync')
  assert.deepEqual(f.calls.map(call => call.url), ['./api/pro/connections/save', './api/pro/state', './api/pro/connections/sync'])
  assert.equal(f.body.replaced, true)
  for (const unknown of [false, true]) {
    const failed = await hostSyncInteraction({ respond: (_call, _scope, reply) => {
      if (unknown) throw new Error('save response lost')
      return reply({ error: '名称冲突' }, false)
    } })
    failed.element('connection-form').hidden = false
    failed.draft.name = '未保存连接'
    failed.scope.dirtyConnection = true
    await failed.click('host-sync')
    assert.deepEqual(failed.calls.map(call => call.url), ['./api/pro/connections/save'])
    assert.equal(failed.scope.dirtyConnection, true)
    assert.notEqual(failed.body.replaced, true)
    assert.equal(Boolean(failed.scope.pending), unknown)
  }
  for (const flag of ['dirtyTemplate', 'dirtyTestSample', 'dirtyConnectionAccount', 'modelQuery', 'loading']) {
    const blocked = await hostSyncInteraction({ result: submittedSync() })
    blocked.scope[flag] = true
    await blocked.click('host-sync')
    assert.equal(blocked.calls.length, 0, flag)
  }
})

test('ordinary save remains editable and the explicit sync button announces returning to Magpie', async () => {
  const f = await hostSyncInteraction()
  f.element('connection-form').hidden = false
  f.scope.dirtyConnection = true
  await f.save()
  assert.notEqual(f.body.replaced, true)
  assert.equal(f.scope.dirtyConnection, false)
  assert.equal(f.element('connection-save').disabled, false)
  assert.deepEqual(f.calls.map(call => call.url), ['./api/pro/connections/save', './api/pro/state'])
  assert.doesNotMatch(f.element('connection-form-status').textContent, /已交回|已可见|可直接选择/)
  const html = await readFile(new URL('../ui/pro.html', import.meta.url), 'utf8')
  assert.match(html.match(/<button\b[^>]*id="host-sync"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? '', /同步.*返回 Magpie/)
  assert.doesNotMatch(html, /保存后会立即同步到宿主；若显示在独立供应商列表，可直接选择对应站点/)
})

test('connection dirty state includes secret clearing without embedding secret values in UI state', () => {
  const draft = { id: 'fixture', auth: { key: '' }, secrets: { key: true } }
  const initial = ui.connectionDraftFingerprint(draft, false)
  assert.equal(ui.connectionDraftFingerprint(draft, false), initial)
  assert.notEqual(ui.connectionDraftFingerprint(draft, true), initial)
  assert.equal(initial.includes('secret-value-fixture'), false)
})

test('secret visibility toggles only the input presentation and can be restored to hidden', async () => {
  assert.equal(typeof ui.toggleSecretVisibility, 'function')
  const input = { type: 'password' }
  const button = { textContent: '显示', attributes: {}, setAttribute(name, value) { this.attributes[name] = value } }
  assert.equal(ui.toggleSecretVisibility(input, button), true)
  assert.equal(input.type, 'text')
  assert.equal(button.textContent, '隐藏')
  assert.equal(button.attributes['aria-pressed'], 'true')
  assert.equal(ui.toggleSecretVisibility(input, button), false)
  assert.equal(input.type, 'password')
  assert.equal(button.textContent, '显示')
  assert.equal(button.attributes['aria-pressed'], 'false')
  const html = await readFile(new URL('../ui/pro.html', import.meta.url), 'utf8')
  assert.match(html, /conn-key-toggle[^>]*aria-label="显示密钥"/)
  assert.match(html, /conn-value-toggle[^>]*aria-label="显示密钥"/)
  assert.match(html, /data-secret-toggle="ca-credential"/)
  assert.match(html, /data-secret-toggle="ca-password"/)
})

async function testExecution() {
  const code = await source()
  const elements = new Map()
  const element = id => {
    if (!elements.has(id)) elements.set(id, { value: '', checked: false, hidden: false, textContent: '', dataset: {}, children: [],
      replaceChildren(...children) { this.children = children }, focus() {},
      showModal() { this.open = true },
      addEventListener(type, callback) { if (type === 'close') this.onClose = callback },
      close(value) { if (value !== undefined) this.returnValue = value; this.open = false; this.onClose?.() },
    })
    return elements.get(id)
  }
  const connection = { id: 'saved-one', name: '同名连接', revision: 7, enabled: true, baseURL: 'http://127.0.0.1:4321', protocol: 'gemini', apiPaths: {},
    auth: { source: 'host', mode: 'api-key', provider: 'ua-pro-fixture', account: 'fixture-account' },
    models: ['gemini-flash'], modelProtocols: {}, binding: { mode: 'passthrough' }, modelBindings: {} }
  const state = { generation: 9, templates: [], connections: [connection, { ...structuredClone(connection), id: 'saved-two', revision: 2 }] }
  for (const [id, value] of Object.entries({ 'test-kind': 'infer', 'test-connection': connection.id, 'test-model-select': 'gemini-flash',
    'test-protocol': 'gemini', 'test-operation': 'generateContent', 'test-template-source': 'none', 'test-headers': '{}',
    'test-body': JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Reply OK' }] }], generationConfig: { maxOutputTokens: 32 } }),
  })) element(id).value = value
  const calls = [], messages = []
  const scope = { ...ui, $: element, state, loading: false, pending: null, modelQuery: null, testModelQuery: null, testConfirmationPending: false, testResultRunning: false,
    testPlan: null, testPlanError: '', testModels: [], testCatalog: null, queriedTestConnections: new Set(), AbortController,
    crypto: { randomUUID: () => 'fixture-operation' },
    selectedTestConnection: () => state.connections.find(item => item.id === element('test-connection').value),
    currentTestModel: () => element('test-model-select').value,
    text: (id, value) => { element(id).textContent = String(value) },
    node: (tag, content) => ({ tag, content }), showError() {}, markTestResult() {}, renderTest() {}, revealTestResult() {}, updateTestControls() {}, renderTestModels() {},
    window: { confirm: () => true },
    status: value => messages.push(value),
    testFormIdentity: () => ui.testRequestIdentity({ generation: state.generation, connection: scope.selectedTestConnection(),
      values: [...elements].map(([id, item]) => [id, item.value, item.checked]).filter(([id]) => !id.startsWith('test-confirm')) }),
    updateTestPlan: () => {
      scope.testPlan = createTestPlan({ snapshot: state, connection: scope.selectedTestConnection(), kind: element('test-kind').value,
        protocol: element('test-protocol').value, operation: element('test-operation').value, model: scope.currentTestModel(), stream: element('test-stream').checked, template: null })
    },
    fetch: async (url, options) => { calls.push({ url, body: JSON.parse(options.body) }); return { ok: true, json: async () => ({ models: [{ id: 'gemini-flash' }], result: { status: 'passed' } }) } },
  }
  scope.run = async (action, payload, complete) => {
    const response = await ui.requestOperation(scope.fetch, action, payload, 'fixture-operation')
    if (response.ok) complete?.(response.data)
  }
  const execute = code.slice(code.indexOf('  async function executeTest()'), code.indexOf('\n  for (const link of document.querySelectorAll'))
  const fetchModels = code.slice(code.indexOf('  async function fetchTestModels()'), code.indexOf('  function resetSample()'))
  runInNewContext(`${execute}\n${fetchModels}\nthis.executeTest = executeTest; this.fetchTestModels = fetchTestModels`, scope)
  return { scope, element, calls, messages, connection }
}

test('network confirmation cancels safely and sends only the exact saved connection after explicit consent', async () => {
  const f = await testExecution()
  let execution = f.scope.executeTest()
  assert.equal(f.element('test-confirm').open, true)
  assert.equal(f.calls.length, 0)
  const confirmation = JSON.stringify(f.element('test-confirm-detail').children)
  assert.ok(confirmation.includes('saved-one'), 'same-name accounts must be distinguishable by saved connection ID')
  assert.ok(confirmation.includes('fixture-account'), 'host account reference must be visible without its credential')
  f.element('test-confirm').close('cancel')
  await execution
  assert.equal(f.calls.length, 0)

  execution = f.scope.executeTest()
  f.element('test-confirm').close('confirm')
  await execution
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].url, './api/pro/test')
  assert.equal(f.calls[0].body.connectionId, 'saved-one')
  assert.equal(f.calls[0].body.model, 'gemini-flash')
  assert.equal(f.calls[0].body.expectedGeneration, 9)
  assert.equal(f.calls[0].body.expectedConnectionRevision, 7)
  assert.equal(f.calls[0].body.confirmNetwork, true)
  assert.equal(Object.hasOwn(f.calls[0].body, 'auth'), false)

  execution = f.scope.executeTest()
  f.element('test-confirm').close()
  await execution
  assert.equal(f.calls.length, 1, 'closing or escaping a reopened dialog must not reuse the previous confirm value')
})

test('changing a confirmed connection or its revision prevents sending the stale request', async () => {
  for (const change of [f => { f.element('test-connection').value = 'saved-two' }, f => { f.connection.revision++ }, f => { f.scope.state.generation++ }]) {
    const f = await testExecution()
    const execution = f.scope.executeTest()
    change(f)
    f.element('test-confirm').close('confirm')
    await execution
    assert.equal(f.calls.length, 0)
    assert.match(f.element('test-error').textContent, /改变|重新.*确认|重新.*核对/)
  }
})

test('model refresh requires consent and retains saved host proxy identity without serializing credentials', async () => {
  const f = await testExecution()
  f.connection.auth.key = 'fixture-never-in-dom-key'
  f.connection.auth.value = 'fixture-never-in-dom-auth'
  f.connection.secrets = { key: true, value: true }
  const prompts = []
  f.scope.window.confirm = message => { prompts.push(message); return false }
  await f.scope.fetchTestModels()
  assert.equal(f.calls.length, 0)
  assert.ok(prompts[0].includes('saved-one'))
  assert.ok(!prompts[0].includes('fixture-never-in-dom'))
  f.scope.window.confirm = message => { prompts.push(message); return true }
  await f.scope.fetchTestModels()
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].url, './api/pro/connections/models')
  assert.equal(f.calls[0].body.connection.id, 'saved-one')
  assert.equal(f.calls[0].body.expectedRevision, 7)
  assert.equal(f.calls[0].body.confirmNetwork, true)
  assert.equal(f.calls[0].body.connection.auth.provider, 'ua-pro-fixture')
  assert.equal(f.calls[0].body.connection.auth.account, 'fixture-account')
  assert.equal(JSON.stringify(f.calls).includes('fixture-never-in-dom'), false)
})

test('Gemini confirmation uses the shared streaming URL including alt=sse', async () => {
  const f = await testExecution()
  f.element('test-stream').checked = true
  f.element('test-operation').value = 'streamGenerateContent'
  const execution = f.scope.executeTest()
  const detail = JSON.stringify(f.element('test-confirm-detail').children)
  f.element('test-confirm').close('cancel')
  await execution
  assert.ok(f.scope.testPlan.url.endsWith('/models/gemini-flash:streamGenerateContent?alt=sse'))
  assert.ok(detail.includes(f.scope.testPlan.url))
  assert.equal(f.calls.length, 0)
})

test('Web saved-endpoint model lookup and direct inference use real loopback API routes and only its own key', async t => {
  const root = tempDir(t, 'ui-direct-connection')
  const seen = []
  const upstream = createServer((request, response) => {
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      seen.push({ url: request.url, key: request.headers['x-goog-api-key'], body: Buffer.concat(chunks).toString() })
      if (request.method === 'GET' && request.url === '/v1beta/models') {
        response.setHeader('content-type', 'application/json')
        return response.end(JSON.stringify({ models: [{ name: 'models/gemini-loopback', displayName: 'Gemini Loopback' }] }))
      }
      response.setHeader('content-type', 'text/event-stream')
      response.end('data: {"candidates":[{"content":{"parts":[{"text":"OK"}]},"finishReason":"STOP"}]}\n\n')
    })
  })
  let session
  try {
    const address = await listenLoopback(upstream)
    const origin = `http://127.0.0.1:${address.port}`
    const store = createUAStore(join(root, 'ua.json'))
    await store.initialize()
    const legacyStore = createProfileStore(join(root, 'profile.json'))
    const saved = await store.saveConnection({ connection: { name: 'Loopback only', baseURL: origin, protocol: 'gemini',
      auth: { source: 'stored', mode: 'api-key', key: 'fixture-own-connection-key' }, models: [], binding: { mode: 'passthrough' } } })
    await store.saveConnection({ connection: { name: 'Same origin other account', baseURL: origin, protocol: 'gemini',
      auth: { source: 'stored', mode: 'api-key', key: 'fixture-other-connection-key' }, models: ['gemini-other'], binding: { mode: 'passthrough' } } })
    const service = createUAService({ store, legacyStore, fetchImpl: (url, options) => {
      assert.equal(new URL(url).origin, origin, 'the fixture must never contact a remote service')
      return fetch(url, options)
    } })
    session = await startSetupServer({ store: legacyStore, uaService: service, finishOnSave: false, shutdownDelayMs: 0, saveRecoveryGraceMs: 0 })
    const f = await testExecution()
    Object.assign(f.scope.state, await service.state())
    f.element('test-connection').value = saved.connection.id
    f.element('test-model-select').value = ''
    let operation = 0
    f.scope.crypto.randomUUID = () => `ui-loopback-${++operation}`
    f.scope.fetch = async (url, options) => {
      const target = new URL(url, session.url)
      assert.equal(target.origin, session.origin)
      return fetch(target, { ...options, headers: { ...options.headers, origin: session.origin } })
    }
    f.scope.run = async (action, payload, complete) => {
      const result = await ui.requestOperation(f.scope.fetch, action, payload, f.scope.crypto.randomUUID())
      assert.equal(result.ok, true, result.error)
      complete?.(result.data)
    }
    await f.scope.fetchTestModels()
    assert.deepEqual(f.scope.testModels.map(model => model.id), ['gemini-loopback'])
    f.element('test-model-select').value = f.scope.testModels[0].id
    f.element('test-operation').value = 'streamGenerateContent'
    f.element('test-stream').checked = true
    let report
    f.scope.renderTest = result => { report = result }
    const execution = f.scope.executeTest()
    const confirmation = JSON.stringify(f.element('test-confirm-detail').children)
    assert.equal(seen.length, 1, 'opening the confirmation must not send inference')
    f.element('test-confirm').close('confirm')
    await execution
    assert.equal(report?.status, 'passed')
    assert.equal(report?.connectionId, saved.connection.id)
    assert.equal(report?.request.url, `${origin}/v1beta/models/gemini-loopback:streamGenerateContent?alt=sse`)
    assert.ok(confirmation.includes(report.request.url))
    assert.equal(seen.length, 2)
    assert.equal(seen[0].url, '/v1beta/models')
    assert.equal(seen[1].url, '/v1beta/models/gemini-loopback:streamGenerateContent?alt=sse')
    assert.ok(seen.every(request => request.key === 'fixture-own-connection-key'))
    assert.equal(JSON.stringify(report).includes('fixture-own-connection-key'), false)
    assert.equal(JSON.stringify(report).includes('fixture-other-connection-key'), false)
  } finally {
    await session?.close()
    upstream.closeAllConnections()
    await new Promise(resolve => upstream.close(resolve))
  }
})
