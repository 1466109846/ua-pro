import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from './harness.mjs'
import { tempDir } from './scratch.mjs'
import { createUAStore, resolveTemplate } from '../src/ua-store.mjs'

const limits = { maxBodyBytes: 33554432, bodyTimeoutMs: 15000, maxMetadataBytes: 1048576 }
const identity = { detector: 'claude-ua', mode: 'reference-compatible', session: 'reference-stable' }

function custom(overrides = {}) {
  return {
    schemaVersion: 1, id: 'custom.work', name: '工作模板', kind: 'custom', protocols: ['anthropic'], operations: ['messages'],
    identity, headers: [{ name: 'x-app', action: 'set-if-missing', value: 'cli' }],
    body: { codexMetadata: false, claudeCompatibility: 'third-party-messages', fastBeta: false, parameters: { defaults: {}, overrides: {}, remove: [] } },
    limits, ...overrides,
  }
}

function connection(overrides = {}) {
  return {
    name: '主站 / 账号A', baseURL: 'https://api.example.com/v1', protocol: 'anthropic',
    auth: { mode: 'api-key', key: 'sk-test-secret', source: 'stored' }, ...overrides,
  }
}

async function setup(t) {
  const dir = tempDir(t, 'ua-store')
  const path = join(dir, 'ua-pro.json')
  const store = createUAStore(path)
  await store.initialize()
  return { dir, path, store }
}

async function readState(path) {
  return JSON.parse(await fs.readFile(path, 'utf8'))
}

test('initialize seeds exact builtin revisions and the 14-header custom once', async (t) => {
  const { path, store } = await setup(t)
  const first = await store.snapshot()
  assert.equal(first.generation, 1)
  assert.deepEqual(first.templates.map((item) => `${item.id}@${item.revision}`).sort(),
    ['builtin.antigravity@1', 'builtin.claude-code@1', 'builtin.claude-code@2', 'builtin.codex@1', 'builtin.codex@2', 'custom.claude-vscode-2316@1'])
  const seeded = first.templates.find((item) => item.id === 'custom.claude-vscode-2316')
  assert.equal(seeded.kind, 'custom')
  assert.equal(seeded.headers.length, 14)

  const second = await store.initialize()
  assert.equal(second.changed, false)
  assert.deepEqual(second.created, [])
  assert.equal((await store.snapshot()).generation, 1)

  await assert.rejects(store.removeTemplate({ id: 'custom.claude-vscode-2316', revision: 1 }), /内置种子/)
  await assert.rejects(store.removeTemplate({ id: 'custom.claude-vscode-2316' }), /内置种子/)
  assert.equal((await store.archiveTemplate({ id: 'custom.claude-vscode-2316' })).archived, true)
  assert.equal((await store.initialize()).changed, false)
  assert.equal((await store.snapshot()).templates.find((item) => item.id === 'custom.claude-vscode-2316').archived, true)

  const copy = structuredClone(first)
  copy.templates.find((item) => item.id === 'builtin.codex').name = 'mutated'
  assert.equal((await store.snapshot()).templates.find((item) => item.id === 'builtin.codex').name, 'Codex')
  const raw = await readState(path)
  assert.equal(raw.templates.length, 6)
})

test('upgrading seeds Claude @2 exactly once and keeps saved auto, model and custom pins', async t => {
  const { path, store } = await setup(t)
  const oldRef = { id: 'builtin.claude-code', revision: 1 }
  const oldAuto = { mode: 'auto', resolvedVersions: { anthropic: oldRef, responses: { id: 'builtin.codex', revision: 1 } } }
  await store.saveConnection({ connection: connection({ binding: oldAuto, modelBindings: { legacy: { mode: 'template', ...oldRef } } }) })
  await store.saveTemplate({ template: custom({ name: '用户自己的版本', basedOn: oldRef }) })
  const old = await readState(path)
  old.templates = old.templates.filter(t => t.id !== oldRef.id || t.revision === 1)
  await fs.writeFile(path, JSON.stringify(old))

  assert.deepEqual(await store.initialize(), { changed: true, created: [{ id: oldRef.id, revision: 2 }], generation: old.generation + 1 })
  const upgraded = await readState(path)
  assert.deepEqual(upgraded.connections, old.connections)
  assert.deepEqual(upgraded.templates.slice(0, -1), old.templates)
  assert.equal((await store.initialize()).changed, false)
  assert.equal(resolveTemplate(upgraded, upgraded.connections[0], 'anthropic').identity.version, '2.1.296')
  assert.equal(resolveTemplate(upgraded, upgraded.connections[0], 'anthropic', 'legacy').revision, 1)
  const fresh = (await store.saveConnection({ connection: connection({ name: '新连接' }) })).connection
  assert.equal(resolveTemplate(upgraded, fresh, 'anthropic').revision, 2)
  const applied = await store.applyBinding({ connectionIds: [upgraded.connections[0].id], binding: { mode: 'auto' }, expectedGeneration: (await store.snapshot()).generation })
  assert.equal(resolveTemplate(upgraded, applied.connections[0], 'anthropic').revision, 2)
  assert.equal(resolveTemplate(upgraded, applied.connections[0], 'anthropic', 'legacy').revision, 1)
})

test('a legacy state with shorthand auto bindings loads with its original default before seeding', async t => {
  const { path, store } = await setup(t)
  await store.saveConnection({ connection: connection() })
  const old = await readState(path)
  old.templates = old.templates.filter(t => t.id !== 'builtin.claude-code' || t.revision === 1)
  old.connections[0].binding = { mode: 'auto' }
  old.connections[0].modelBindings = { legacy: { mode: 'auto' } }
  await fs.writeFile(path, JSON.stringify(old))
  await store.initialize()
  const state = await store.snapshot()
  for (const model of [undefined, 'legacy']) assert.equal(resolveTemplate(state, state.connections[0], 'anthropic', model).revision, 1)
})

test('corrupt or non-regular state fails closed and is never overwritten', async (t) => {
  const { path, store } = await setup(t)
  await fs.writeFile(path, '{"schemaVersion":1,', 'utf8')
  const before = await fs.readFile(path, 'utf8')
  await assert.rejects(store.initialize(), /状态文件内容无效/)
  await assert.rejects(store.saveTemplate({ template: custom({ id: 'custom.new' }) }), /状态文件内容无效/)
  assert.equal(await fs.readFile(path, 'utf8'), before)

  const dir = tempDir(t, 'ua-store')
  assert.equal(await createUAStore(join(dir, 'empty.json')).snapshot().then((s) => s.generation), 0)
  await fs.writeFile(join(dir, 'bad.json'), JSON.stringify({ schemaVersion: 1, generation: 0, templates: [], connections: [], extra: true }))
  await assert.rejects(createUAStore(join(dir, 'bad.json')).snapshot(), /状态文件内容无效/)
})

test('state writes are atomic, rename based, and private by mode', async (t) => {
  const dir = tempDir(t, 'ua-store')
  const path = join(dir, 'state.json')
  const opens = []
  const renames = []
  const io = new Proxy(fs, {
    get(target, key) {
      if (key === 'open') return async (...args) => { opens.push(args); return target.open(...args) }
      if (key === 'rename') return async (...args) => { renames.push(args); return target.rename(...args) }
      return target[key]
    },
  })
  const store = createUAStore(path, { io })
  await store.initialize()
  assert.ok(opens.some(([file, flags, mode]) => file.endsWith('.tmp') && flags === 'wx' && mode === 0o600))
  assert.ok(renames.some(([from, to]) => from.endsWith('.tmp') && to === path))
  assert.equal((await fs.readdir(dir)).filter((name) => name.endsWith('.tmp')).length, 0)
})

test('snapshot redacts credentials by default and exposes them only internally', async (t) => {
  const { path, store } = await setup(t)
  const saved = await store.saveConnection({ connection: connection() })
  const connectionId = saved.connection.id
  const redacted = await store.snapshot()
  const row = redacted.connections.find((item) => item.id === connectionId)
  assert.equal(row.auth.key, '')
  assert.equal(row.secrets.key, true)
  assert.equal(JSON.stringify(redacted).includes('sk-test-secret'), false)
  assert.equal((await store.snapshot({ secrets: true })).connections[0].auth.key, 'sk-test-secret')
  assert.equal((await readState(path)).connections[0].auth.key, 'sk-test-secret')

  const host = await store.saveConnection({ connection: connection({ name: '宿主账号', siteId: 'shared', auth: { mode: 'api-key', key: 'host-secret', source: 'host', provider: 'magpie', account: 'acct-1' } }) })
  assert.equal(host.connection.secrets.key, false)
  assert.equal(host.connection.auth.key, '')
  assert.equal(host.connection.auth.provider, 'magpie')
  assert.equal(host.connection.auth.account, 'acct-1')
  assert.equal((await fs.readFile(path, 'utf8')).includes('host-secret'), false)

  const cleared = await store.saveConnection({ connection: connection({ name: '无认证', auth: { mode: 'none', key: 'sk-test-secret', source: 'stored' } }) })
  assert.equal(cleared.connection.secrets.key, false)
  assert.equal(cleared.connection.auth.key, '')
})

test('templates are immutable revisions, builtins are read only, and stale revisions conflict', async (t) => {
  const { store } = await setup(t)
  const created = await store.saveTemplate({ template: custom({ id: undefined }) })
  assert.match(created.template.id, /^custom\./)
  assert.equal(created.template.revision, 1)
  assert.equal(created.generation, 2)

  const next = await store.saveTemplate({ template: custom({ id: created.template.id, name: '工作模板 v2' }), expectedRevision: 1 })
  assert.equal(next.template.revision, 2)
  assert.equal(next.generation, 3)
  const snapshot = await store.snapshot()
  assert.equal(snapshot.templates.find((item) => item.id === next.template.id && item.revision === 1).name, '工作模板')
  assert.equal(snapshot.templates.find((item) => item.id === next.template.id && item.revision === 2).name, '工作模板 v2')

  await assert.rejects(store.saveTemplate({ template: custom({ name: 'stale' }), expectedRevision: 1 }), (error) => error.status === 409)
  await assert.rejects(store.saveTemplate({ template: { ...custom(), id: 'builtin.codex', kind: 'builtin' } }), /只读/)
  await assert.rejects(store.saveTemplate({ template: custom({ protocols: ['grpc'] }) }), (error) => error.status === 400 && Object.hasOwn(error.fields, 'protocols'))
  await assert.rejects(store.saveTemplate({ template: custom({ basedOn: { id: 'builtin.missing', revision: 1 } }) }), /基线/)
  await assert.rejects(store.saveTemplate({ template: custom({ headers: [{ name: 'authorization', action: 'set', value: '{{NAME_ab12cd34}}' }] }) }), (error) => {
    assert.equal(error.status, 400)
    assert.equal(String(error.message).includes('Bearer secret-value'), false)
    assert.equal(String(JSON.stringify(error.fields ?? {})).includes('Bearer secret-value'), false)
    return true
  })
  await assert.rejects(store.saveTemplate({ template: custom({ unknownKey: 'secret-value' }) }), (error) => error.status === 400 && Object.hasOwn(error.fields, 'template'))
  await assert.rejects(store.saveTemplate({ template: custom({ name: 'x', body: { ...custom().body, unknown: true } }) }), (error) => error.status === 400 && Object.hasOwn(error.fields, 'body'))
})

test('archive keeps bindings resolvable, remove refuses referenced versions', async (t) => {
  const { store } = await setup(t)
  const created = await store.saveTemplate({ template: custom() })
  await store.saveTemplate({ template: custom({ name: 'v2' }), expectedRevision: 1 })
  const conn = await store.saveConnection({ connection: connection() })
  const snapshot = await store.snapshot()
  await store.applyBinding({ connectionIds: [conn.connection.id], binding: { mode: 'template', id: created.template.id, revision: 2 }, expectedGeneration: snapshot.generation })

  const archived = await store.archiveTemplate({ id: created.template.id })
  assert.equal(archived.archived, true)
  const after = await store.snapshot()
  assert.ok(after.templates.filter((item) => item.id === created.template.id).every((item) => item.archived))
  const resolved = resolveTemplate(after, after.connections.find((item) => item.id === conn.connection.id), 'anthropic')
  assert.equal(resolved.revision, 2)
  assert.equal(resolved.archived, undefined)
  await assert.rejects(store.archiveTemplate({ id: 'builtin.codex' }), /只读/)
  await assert.rejects(store.removeTemplate({ id: created.template.id }), (error) => error.status === 409)
  const removedOne = await store.removeTemplate({ id: created.template.id, revision: 1 })
  assert.deepEqual(removedOne.removed, [1])
  await assert.rejects(store.removeTemplate({ id: 'builtin.codex' }), /只读/)
  await assert.rejects(store.removeTemplate({ id: 'custom.unknown' }), (error) => error.status === 404)
  await store.removeConnection({ id: conn.connection.id })
  await store.removeTemplate({ id: created.template.id })
  assert.equal((await store.snapshot()).templates.some((item) => item.id === created.template.id), false)
})

test('connections validate auth modes, api key presence, and host-sourced credentials', async (t) => {
  const { path, store } = await setup(t)
  await assert.rejects(store.saveConnection({ connection: connection({ auth: { mode: 'api-key', key: '', source: 'stored' } }) }), /key/)
  await assert.rejects(store.saveConnection({ connection: connection({ auth: { mode: 'bearer', value: '', source: 'stored' } }) }), /凭据/)
  const bearer = await store.saveConnection({ connection: connection({ auth: { mode: 'bearer', key: 'bearer-value', source: 'stored' } }) })
  assert.equal(bearer.connection.auth.mode, 'bearer')
  const none = await store.saveConnection({ connection: connection({ name: 'none', auth: { mode: 'none', source: 'stored' } }) })
  assert.equal(none.connection.auth.mode, 'none')
  const host = await store.saveConnection({ connection: connection({ name: 'host', auth: { mode: 'api-key', key: 'leak', source: 'host', provider: 'magpie' } }) })
  assert.equal(host.connection.auth.key, '')
  assert.equal(host.connection.auth.provider, 'magpie')
  const updatedHost = await store.saveConnection({
    connection: { ...host.connection, auth: { ...host.connection.auth, source: 'host', provider: 'magpie-2', account: 'acct-b', key: 'leak-host-key' } },
    expectedRevision: host.connection.revision,
  })
  assert.equal(updatedHost.connection.auth.key, '')
  assert.equal(updatedHost.connection.secrets.key, false)
  assert.equal(updatedHost.connection.auth.provider, 'magpie-2')
  assert.equal(updatedHost.connection.auth.account, 'acct-b')
  assert.equal((await fs.readFile(path, 'utf8')).includes('leak-host-key'), false)
  const bareHost = await store.saveConnection({ connection: connection({ name: 'bare host', auth: { mode: 'api-key', key: '', source: 'host' } }) })
  assert.equal(bareHost.connection.auth.key, '')
  assert.equal(bareHost.connection.auth.provider, '')
  await assert.rejects(store.saveConnection({ connection: connection({ protocol: 'grpc' }) }), /协议/)
  await assert.rejects(store.saveConnection({ connection: connection({ apiPaths: { unknown: '/v1' } }) }), /未知/)
  await assert.rejects(store.saveConnection({ connection: connection({ modelProtocols: { model: 'auto' } }) }), /协议/)
  await assert.rejects(store.saveConnection({ connection: connection({ secretField: 'sk-hidden' }) }), (error) => !String(error.message).includes('sk-hidden'))
})

test('sites stay consistent and independent IDs are not limited to eight', async (t) => {
  const { store } = await setup(t)
  await store.saveConnection({ connection: connection({ name: 'A', siteId: 'site-a' }) })
  await store.saveConnection({ connection: connection({ name: 'B', siteId: 'site-a' }) })
  await assert.rejects(store.saveConnection({ connection: connection({ name: 'C', siteId: 'site-a', baseURL: 'https://api.example.com/other' }) }), /Base URL/)

  for (let index = 0; index < 12; index++) {
    await store.saveConnection({ connection: connection({ name: `独立 ${index}`, siteId: `site-${index}`, independent: true, baseURL: `https://site-${index}.example.com/v1` }) })
  }
  assert.equal((await store.snapshot()).connections.filter(item => item.independent).length, 12)
})

test('secret migration follows the exact target path and edits keep the applied binding', async (t) => {
  const { path, store } = await setup(t)
  const saved = await store.saveConnection({ connection: connection({ siteId: 'site-a' }) })
  const id = saved.connection.id
  const redacted = (await store.snapshot()).connections.find((item) => item.id === id)

  await assert.rejects(store.saveConnection({ connection: { ...redacted, baseURL: 'https://api.example.com/v2' }, expectedRevision: 1 }), /key/)
  const unchanged = await readState(path)
  assert.equal(unchanged.connections.find((item) => item.id === id).auth.key, 'sk-test-secret')
  assert.equal(unchanged.connections.find((item) => item.id === id).baseURL, 'https://api.example.com/v1')

  const changed = await store.saveConnection({
    connection: { ...redacted, baseURL: 'https://api.example.com/v2', auth: { ...redacted.auth, key: 'sk-new-secret' } }, expectedRevision: 1,
  })
  assert.equal(changed.connection.baseURL, 'https://api.example.com/v2')
  assert.equal((await readState(path)).connections[0].auth.key, 'sk-new-secret')
  assert.equal(changed.connection.revision, 2)

  const bound = await store.applyBinding({ connectionIds: [id], binding: { mode: 'passthrough' }, expectedGeneration: changed.generation })
  assert.equal(bound.generation, changed.generation + 1)
  const roundTrip = (await store.snapshot()).connections.find((item) => item.id === id)
  const kept = await store.saveConnection({
    connection: { ...roundTrip, name: '改名', binding: { mode: 'auto' }, modelBindings: { 'x-model': { mode: 'passthrough' } } }, expectedRevision: roundTrip.revision,
  })
  assert.equal(kept.connection.name, '改名')
  assert.equal(kept.connection.binding.mode, 'passthrough')
  assert.deepEqual(kept.connection.modelBindings, {})
  await assert.rejects(store.saveConnection({ connection: { ...roundTrip, name: 'stale' }, expectedRevision: 1 }), (error) => error.status === 409)
})

test('applyBinding is atomic across connections and validates pinned protocol versions', async (t) => {
  const { store } = await setup(t)
  const claude = await store.saveTemplate({ template: custom({ id: 'custom.claude', protocols: ['anthropic'], operations: ['messages'] }) })
  const responses = await store.saveTemplate({ template: custom({ id: 'custom.responses', protocols: ['responses'], operations: ['responses'], headers: [] }) })
  const anthropic = await store.saveConnection({ connection: connection({ name: 'messages', protocol: 'anthropic', modelProtocols: { 'gpt-x': 'responses' } }) })
  const responsesConn = await store.saveConnection({ connection: connection({ name: 'responses', protocol: 'responses', auth: { mode: 'api-key', key: 'sk-responses', source: 'stored' } }) })
  const chat = await store.saveConnection({ connection: connection({ name: 'chat', protocol: 'chat-completions', auth: { mode: 'api-key', key: 'sk-chat', source: 'stored' } }) })
  const generation = (await store.snapshot()).generation

  // Explicit template bindings are protocol-agnostic now; a corrupt revision still keeps the batch atomic.
  await assert.rejects(store.applyBinding({ connectionIds: [anthropic.connection.id, responsesConn.connection.id], binding: { mode: 'template', id: claude.template.id, revision: 99 }, expectedGeneration: generation }), /模板/)
  const untouched = await store.snapshot()
  assert.equal(untouched.generation, generation)
  assert.equal(untouched.connections.find((item) => item.id === anthropic.connection.id).binding.mode, 'auto')
  assert.equal(untouched.connections.find((item) => item.id === responsesConn.connection.id).binding.mode, 'auto')

  await assert.rejects(store.applyBinding({ connectionIds: [anthropic.connection.id, 'connection-missing'], binding: { mode: 'template', id: claude.template.id, revision: 1 }, expectedGeneration: generation }), (error) => error.status === 404)
  assert.equal((await store.snapshot()).generation, generation)
  await assert.rejects(store.applyBinding({ connectionIds: [anthropic.connection.id, anthropic.connection.id], binding: { mode: 'auto' }, expectedGeneration: generation }), /重复/)
  await assert.rejects(store.applyBinding({ connectionIds: [anthropic.connection.id], binding: { mode: 'template', id: 'custom.claude', revision: 9 }, expectedGeneration: generation }), (error) => error.status === 400)
  await assert.rejects(store.applyBinding({ connectionIds: [anthropic.connection.id], binding: { mode: 'auto', resolvedVersions: { responses: { id: 'builtin.codex', revision: 99 }, anthropic: { id: 'builtin.claude-code', revision: 1 } } }, expectedGeneration: generation }), /模板版本不存在/)
  await assert.rejects(store.applyBinding({ connectionIds: [anthropic.connection.id], binding: { mode: 'auto', resolvedVersions: { responses: { id: 'builtin.codex', revision: 1 }, anthropic: { id: 'builtin.claude-code', revision: 1 }, 'chat-completions': { id: 'builtin.codex', revision: 1 } } }, expectedGeneration: generation }), /auto/)
  assert.equal((await store.snapshot()).generation, generation)

  const applied = await store.applyBinding({ connectionIds: [anthropic.connection.id], binding: { mode: 'template', id: claude.template.id, revision: 1 }, expectedGeneration: generation })
  assert.equal(applied.generation, generation + 1)
  assert.equal(applied.connections[0].binding.revision, 1)
  assert.equal(applied.connections[0].revision, 2)

  const model = await store.applyBinding({
    connectionIds: [anthropic.connection.id], model: 'gpt-x', binding: { mode: 'template', id: responses.template.id, revision: 1 }, expectedGeneration: applied.generation,
  })
  const modelRow = model.connections[0]
  assert.deepEqual(modelRow.modelBindings['gpt-x'], { mode: 'template', id: 'custom.responses', revision: 1 })

  const auto = await store.applyBinding({ connectionIds: [chat.connection.id], binding: { mode: 'auto' }, expectedGeneration: model.generation })
  assert.deepEqual(auto.connections[0].binding.resolvedVersions, {
    responses: { id: 'builtin.codex', revision: 1 }, anthropic: { id: 'builtin.claude-code', revision: 2 }, gemini: { id: 'builtin.antigravity', revision: 1 },
  })
  const snapshot = await store.snapshot()
  assert.equal(resolveTemplate(snapshot, snapshot.connections.find((item) => item.id === chat.connection.id), 'chat-completions'), null)

  const pass = await store.applyBinding({ connectionIds: [anthropic.connection.id], binding: { mode: 'passthrough' }, expectedGeneration: auto.generation })
  assert.equal(pass.connections[0].binding.mode, 'passthrough')
  assert.equal(resolveTemplate(await store.snapshot(), (await store.snapshot()).connections.find((item) => item.id === anthropic.connection.id), 'anthropic'), null)

  await assert.rejects(store.applyBinding({ connectionIds: [anthropic.connection.id], binding: { mode: 'auto' }, expectedGeneration: generation }), (error) => error.status === 409)
  const final = await store.snapshot()
  assert.equal(final.generation, auto.generation + 1)
  assert.equal(final.connections.find((item) => item.id === anthropic.connection.id).binding.mode, 'passthrough')
})

test('model bindings only apply to matching model protocols and cannot bypass archived templates', async (t) => {
  const { store } = await setup(t)
  const claude = await store.saveTemplate({ template: custom({ id: 'custom.claude', protocols: ['anthropic'] }) })
  const responses = await store.saveTemplate({ template: custom({ id: 'custom.responses', protocols: ['responses'], operations: ['responses'] }) })
  const saved = await store.saveConnection({ connection: connection({ protocol: 'auto', modelProtocols: { 'claude-model': 'anthropic', 'gpt-model': 'responses' } }) })
  const id = saved.connection.id
  let generation = saved.generation
  let applied = await store.applyBinding({ connectionIds: [id], model: 'claude-model', binding: { mode: 'template', id: claude.template.id, revision: 1 }, expectedGeneration: generation })
  generation = applied.generation
  const cross = await store.applyBinding({ connectionIds: [id], model: 'gpt-model', binding: { mode: 'template', id: claude.template.id, revision: 1 }, expectedGeneration: generation })
  generation = cross.generation

  applied = await store.applyBinding({ connectionIds: [id], model: 'gpt-model', binding: { mode: 'template', id: responses.template.id, revision: 1 }, expectedGeneration: generation })
  generation = applied.generation
  let snapshot = await store.snapshot()
  const row = snapshot.connections.find((item) => item.id === id)
  assert.equal(resolveTemplate(snapshot, row, 'anthropic', 'claude-model').id, claude.template.id)
  assert.equal(resolveTemplate(snapshot, row, 'anthropic').id, 'builtin.claude-code')
  assert.equal(resolveTemplate(snapshot, row, 'responses', 'gpt-model').id, responses.template.id)

  await store.archiveTemplate({ id: claude.template.id })
  const archived = await store.snapshot()
  assert.equal(resolveTemplate(archived, archived.connections.find((item) => item.id === id), 'anthropic', 'claude-model').revision, 1)
  await assert.rejects(store.applyBinding({ connectionIds: [id], model: 'claude-model', binding: { mode: 'template', id: claude.template.id, revision: 1 }, expectedGeneration: archived.generation }), /归档/)
})

test('resolveTemplate prioritizes model bindings and fails closed on missing or corrupt revisions', async (t) => {
  const { store } = await setup(t)
  const snapshot = await store.snapshot()
  const auto = { mode: 'auto', resolvedVersions: { responses: { id: 'builtin.codex', revision: 1 }, anthropic: { id: 'builtin.claude-code', revision: 1 } } }
  const conn = { protocol: 'auto', binding: auto, modelBindings: {} }
  assert.equal(resolveTemplate(snapshot, conn, 'responses').id, 'builtin.codex')
  assert.equal(resolveTemplate(snapshot, conn, 'anthropic').id, 'builtin.claude-code')
  assert.equal(resolveTemplate(snapshot, conn, 'chat-completions'), null)
  assert.equal(resolveTemplate(snapshot, conn, 'gemini'), null)
  assert.throws(() => resolveTemplate(snapshot, conn, 'grpc'), /协议/)

  const model = { ...conn, modelBindings: { 'm': { mode: 'passthrough' } } }
  assert.equal(resolveTemplate(snapshot, model, 'anthropic', 'm'), null)
  const missing = { ...conn, binding: { mode: 'template', id: 'custom.none', revision: 1 } }
  assert.throws(() => resolveTemplate(snapshot, missing, 'anthropic'), /模板/)
  const duplicate = structuredClone(snapshot)
  duplicate.templates.push(structuredClone(duplicate.templates.find((item) => item.id === 'builtin.codex')))
  assert.throws(() => resolveTemplate(duplicate, conn, 'responses'), /损坏/)
  const corrupt = structuredClone(conn)
  corrupt.binding = { mode: 'auto', resolvedVersions: { responses: { id: 'builtin.codex', revision: 9 }, anthropic: { id: 'builtin.claude-code', revision: 1 } } }
  assert.throws(() => resolveTemplate(snapshot, corrupt, 'responses'), /模板/)
  const mismatch = { protocol: 'responses', binding: { mode: 'template', id: 'builtin.claude-code', revision: 1 } }
  assert.equal(resolveTemplate(snapshot, mismatch, 'responses').id, 'builtin.claude-code')
})

test('queued writes and cross-instance generations prevent lost updates', async (t) => {
  const { path, store } = await setup(t)
  const other = createUAStore(path)
  const created = await store.saveTemplate({ template: custom() })
  const results = await Promise.allSettled([
    store.saveTemplate({ template: custom({ name: 'queued-a' }), expectedRevision: 1 }),
    other.saveTemplate({ template: custom({ name: 'queued-b' }), expectedRevision: 1 }),
  ])
  assert.equal(results.filter((item) => item.status === 'fulfilled').length, 1)
  assert.equal(results.filter((item) => item.status === 'rejected').length, 1)
  const afterQueue = await store.snapshot()
  assert.equal(afterQueue.templates.filter((item) => item.id === created.template.id).length, 2)

  const conn = await store.saveConnection({ connection: connection({ name: 'concurrent' }) })
  const before = await other.snapshot()
  await store.applyBinding({ connectionIds: [conn.connection.id], binding: { mode: 'passthrough' }, expectedGeneration: conn.generation })
  await assert.rejects(other.applyBinding({ connectionIds: [conn.connection.id], binding: { mode: 'auto' }, expectedGeneration: before.generation }), (error) => error.status === 409)
  const final = await store.snapshot()
  assert.equal(final.generation, conn.generation + 1)
  assert.equal(final.connections.find((item) => item.id === conn.connection.id).binding.mode, 'passthrough')
  assert.deepEqual(JSON.parse(await fs.readFile(path, 'utf8')).generation, final.generation)
})

test('auto bindings reference custom templates and block their removal', async (t) => {
  const { store } = await setup(t)
  const pinned = await store.saveTemplate({ template: custom({ id: 'custom.auto-ref', protocols: ['responses'], operations: ['responses'], headers: [] }) })
  const conn = await store.saveConnection({ connection: connection({ name: 'auto', protocol: 'auto' }) })
  const before = await store.snapshot()
  const applied = await store.applyBinding({
    connectionIds: [conn.connection.id],
    binding: { mode: 'auto', resolvedVersions: { responses: { id: pinned.template.id, revision: 1 }, anthropic: { id: 'builtin.claude-code', revision: 1 } } },
    expectedGeneration: before.generation,
  })
  assert.deepEqual(applied.connections[0].binding.resolvedVersions.responses, { id: 'custom.auto-ref', revision: 1 })
  const snapshot = await store.snapshot()
  assert.equal(resolveTemplate(snapshot, snapshot.connections.find((item) => item.id === conn.connection.id), 'responses').id, 'custom.auto-ref')
  await assert.rejects(store.removeTemplate({ id: 'custom.auto-ref' }), (error) => error.status === 409)
  await assert.rejects(store.removeTemplate({ id: 'custom.auto-ref', revision: 1 }), (error) => error.status === 409)
  await store.removeConnection({ id: conn.connection.id })
  await store.removeTemplate({ id: 'custom.auto-ref' })
  assert.equal((await store.snapshot()).templates.some((item) => item.id === 'custom.auto-ref'), false)
})

test('auto-protocol connections may bind one template while runtime protocol guards remain', async (t) => {
  const { store } = await setup(t)
  const template = await store.saveTemplate({ template: custom({ id: 'custom.auto-single', protocols: ['anthropic'] }) })
  const conn = await store.saveConnection({ connection: connection({ name: 'auto', protocol: 'auto' }) })
  const before = await store.snapshot()
  await store.applyBinding({ connectionIds: [conn.connection.id], binding: { mode: 'template', id: template.template.id, revision: 1 }, expectedGeneration: before.generation })
  const snapshot = await store.snapshot()
  const row = snapshot.connections.find((item) => item.id === conn.connection.id)
  assert.equal(resolveTemplate(snapshot, row, 'anthropic').id, 'custom.auto-single')
  assert.equal(resolveTemplate(snapshot, row, 'responses').id, 'custom.auto-single')
})

test('removeConnection honors expectedRevision and leave no dangling state', async (t) => {
  const { store } = await setup(t)
  const saved = await store.saveConnection({ connection: connection() })
  await assert.rejects(store.removeConnection({ id: saved.connection.id, expectedRevision: 9 }), (error) => error.status === 409)
  assert.equal((await store.snapshot()).connections.length, 1)
  const removed = await store.removeConnection({ id: saved.connection.id, expectedRevision: saved.connection.revision })
  assert.equal(removed.generation, saved.generation + 1)
  assert.equal((await store.snapshot()).connections.length, 0)
  await assert.rejects(store.removeConnection({ id: saved.connection.id }), (error) => error.status === 404)
})