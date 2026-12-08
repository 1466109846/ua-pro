import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from './harness.mjs'
import { tempDir } from './scratch.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { createUAService } from '../src/ua-service.mjs'

const draft = (extra = {}) => ({ name: '', baseURL: 'https://fixture.example/v1', protocol: 'responses', auth: { source: 'stored', mode: 'api-key', key: 'draft-key', value: '' }, ...extra })
async function fixture(t, fetchImpl, readAuth) {
  const store = createUAStore(join(tempDir(t, 'draft-models'), 'ua.json'))
  await store.initialize()
  return { store, service: createUAService({ store, fetchImpl, readAuth }) }
}
const list = () => Response.json({ data: [{ id: 'gpt-one', name: 'One' }, { id: 'gpt-two' }, { id: 'gpt-one' }] })

test('unsaved draft fetches models with its current URL/key and never saves or returns credentials', async t => {
  const calls = []
  const { store, service } = await fixture(t, async (url, init) => { calls.push({ url, init }); return list() })
  const before = await readFile(store.path, 'utf8')
  const result = await service.execute('connections/models', { connection: draft(), confirmNetwork: true })
  assert.deepEqual(result.models.map(model => model.id), ['gpt-one', 'gpt-two'])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://fixture.example/v1/models')
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.headers.get('authorization'), 'Bearer draft-key')
  assert.ok(!JSON.stringify(result).includes('draft-key'))
  assert.equal(await readFile(store.path, 'utf8'), before)
})

test('saved blank key is reused only on unchanged target and stale revisions cannot query', async t => {
  const keys = []
  const { store, service } = await fixture(t, async (_url, init) => { keys.push(init.headers.get('authorization')); return list() })
  const saved = await store.saveConnection({ connection: { ...draft(), name: 'Saved', models: ['manual-only'] } })
  const input = { connection: saved.connection, expectedRevision: saved.connection.revision, confirmNetwork: true }
  const before = await readFile(store.path, 'utf8')
  await service.execute('connections/models', input)
  assert.deepEqual(keys, ['Bearer draft-key'])
  assert.equal(await readFile(store.path, 'utf8'), before)
  await assert.rejects(service.execute('connections/models', { ...input, connection: { ...saved.connection, baseURL: 'https://fixture.example/other' } }), /凭据|key|地址/)
  await assert.rejects(service.execute('connections/models', { ...input, clearSecrets: ['key'] }), /凭据|key/)
  await assert.rejects(service.execute('connections/models', { ...input, expectedRevision: 999 }), /更新|改变|版本/)
  assert.equal(keys.length, 1)
  await service.execute('connections/models', { ...input, connection: { ...saved.connection, baseURL: 'https://new.example/v1', auth: { ...saved.connection.auth, key: 'new-draft-key' } } })
  assert.deepEqual(keys, ['Bearer draft-key', 'Bearer new-draft-key'])
  assert.equal(await readFile(store.path, 'utf8'), before)
})

test('model lookup honors explicit protocol root, Gemini list shape and custom auth', async t => {
  const calls = []
  const { service } = await fixture(t, async (url, init) => { calls.push({ url, init }); return Response.json({ models: [{ name: 'models/gemini-one', displayName: 'Gemini One' }] }) })
  const result = await service.execute('connections/models', { confirmNetwork: true, connection: draft({ protocol: 'gemini', apiPaths: { gemini: '/gateway/v1beta' }, auth: { source: 'stored', mode: 'custom', key: '', value: 'Token fixture-auth' } }) })
  assert.equal(calls[0].url, 'https://fixture.example/gateway/v1beta/models')
  assert.equal(calls[0].init.headers.get('authorization'), 'Token fixture-auth')
  assert.equal(result.models[0].id, 'gemini-one')
})

test('host key reuse cannot be redirected by a forged account reference or draft endpoint', async t => {
  let calls = 0
  const { store, service } = await fixture(t, async () => { calls++; return list() }, async () => ({ type: 'api', key: 'host-key', metadata: { baseURL: 'https://fixture.example/v1' } }))
  const auth = { source: 'host', mode: 'api-key', provider: 'ua-pro', account: 'ua-pro#one' }
  const saved = await store.saveConnection({ connection: { ...draft({ auth }), name: 'Host' } })
  await service.execute('connections/models', { connection: saved.connection, confirmNetwork: true, expectedRevision: saved.connection.revision })
  await assert.rejects(service.execute('connections/models', { connection: draft({ auth }), confirmNetwork: true }), /宿主|账号/)
  await assert.rejects(service.execute('connections/models', { connection: { ...saved.connection, auth: { ...auth, account: 'ua-pro#other' } }, confirmNetwork: true }), /宿主|账号/)
  await assert.rejects(service.execute('connections/models', { connection: { ...saved.connection, baseURL: 'https://other.example' }, confirmNetwork: true }), /宿主|地址|账号/)
  assert.equal(calls, 1)
})

test('confirmation, credential validation, failed queries and cancellation are read-only', async t => {
  let calls = 0
  const { store, service } = await fixture(t, async (_url, init) => { calls++; init.signal.throwIfAborted(); return new Response('reflected draft-key', { status: 401 }) })
  const before = await readFile(store.path, 'utf8')
  await assert.rejects(service.execute('connections/models', { connection: draft() }), /确认/)
  await assert.rejects(service.execute('connections/models', { connection: draft({ auth: { source: 'stored', mode: 'bearer', key: '' } }), confirmNetwork: true }), /key|凭据/)
  assert.equal(calls, 0)
  await assert.rejects(service.execute('connections/models', { connection: draft(), confirmNetwork: true }), error => error.message.includes('401') && !error.message.includes('draft-key'))
  const controller = new AbortController(); controller.abort()
  await assert.rejects(service.execute('connections/models', { connection: draft(), confirmNetwork: true }, { signal: controller.signal }), /取消|超时/)
  assert.equal(await readFile(store.path, 'utf8'), before)
})
