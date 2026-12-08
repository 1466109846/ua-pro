import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createAccountManager } from '../src/accounts.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { createUAService } from '../src/ua-service.mjs'
import { createProfileStore } from '../src/store.mjs'
import { startSetupServer } from '../src/setup-server.mjs'
import { tempDir } from './scratch.mjs'

async function fixture(t) {
  const root = tempDir(t, 'connection-account-create')
  const store = createUAStore(join(root, 'ua-pro.json'))
  await store.initialize()
  let network = 0
  const fetchImpl = async () => { network++; throw new Error('No network while saving credentials') }
  const accountManager = createAccountManager({ path: join(root, 'accounts.json'), fetchImpl })
  const legacyStore = createProfileStore(join(root, 'profile.json'))
  const service = createUAService({ store, accountManager, legacyStore, fetchImpl })
  return { store, accountManager, legacyStore, service, get network() { return network } }
}

const baseURL = 'https://inline.example.invalid/deployment/v1'
const account = { name: 'Connection account', siteType: 'newapi', userId: '7', authMode: 'cookie', cookie: 'session=inline-cookie-fixture' }
const connection = { name: 'Connection key', baseURL, protocol: 'responses', models: ['gpt-fixture'], auth: { source: 'stored', mode: 'api-key', key: 'sk-inline-model-fixture' } }

test('optional connection account creation reuses the site root and saves only a site credential, without touching the connection draft', async t => {
  const f = await fixture(t)
  const before = await f.store.snapshot({ secrets: true })
  const result = await f.service.execute('connection-accounts/save', { baseURL, account })
  assert.equal(result.account.siteUrl, 'https://inline.example.invalid/deployment')
  assert.equal(result.account.userId, '7')
  assert.equal(result.account.secrets.cookie, true)
  assert.equal(result.account.cookie, '')
  assert.equal(result.account.accessToken, '')
  assert.equal(result.account.schedule.enabled, false)
  assert.deepEqual(await f.store.snapshot({ secrets: true }), before)
  assert.equal(f.network, 0)
  assert.ok(!JSON.stringify(result).includes('inline-cookie-fixture'))
  const saved = await f.service.execute('connections/save', { connection: { ...connection, newApiAccountId: result.account.id } })
  assert.equal(saved.connection.newApiAccountId, result.account.id)
  assert.equal((await f.store.snapshot({ secrets: true })).connections[0].auth.key, connection.auth.key)
})

test('inline creation persists the chosen New API check-in protocol on this connection site', async t => {
  const f = await fixture(t)
  const result = await f.service.execute('connection-accounts/save', { baseURL, account: { ...account, checkinProtocol: 'sign_in' } })
  assert.equal((await f.accountManager.get(result.account.id)).checkinProtocol, 'sign_in')
  assert.equal(result.account.cookie, '')
  assert.equal(f.network, 0)
})

test('inline creation accepts an optional account proxy and validates it like the account page', async t => {
  const f = await fixture(t)
  const empty = await f.service.execute('connection-accounts/save', { baseURL, account: { ...account, proxyUrl: '' } })
  assert.equal(empty.account.proxyUrl, '')
  const proxied = await f.service.execute('connection-accounts/save', { baseURL, account: { ...account, name: 'Proxied', proxyUrl: 'http://127.0.0.1:7890/' } })
  assert.equal((await f.accountManager.get(proxied.account.id)).proxyUrl, 'http://127.0.0.1:7890')
  await assert.rejects(f.service.execute('connection-accounts/save', { baseURL, account: { ...account, proxyUrl: 'socks5://127.0.0.1:1080' } }), error => Boolean(error.fields?.proxyUrl))
  assert.equal(f.network, 0)
})

test('a Key-only connection remains valid without enabling or filling the optional site-account step', async t => {
  const f = await fixture(t)
  await f.service.execute('connections/save', { connection })
  assert.equal((await f.accountManager.list()).accounts.length, 0)
  assert.equal(f.network, 0)
})

test('the inline token path follows the same account persistence and never substitutes the model Key', async t => {
  const f = await fixture(t)
  const result = await f.service.execute('connection-accounts/save', { baseURL, account: { ...account, authMode: 'token', cookie: '', accessToken: 'pat-inline-fixture' } })
  assert.equal(result.account.secrets.accessToken, true)
  assert.equal(result.account.secrets.cookie, false)
  assert.equal(result.account.authMode, 'token')
  assert.equal((await f.store.snapshot()).connections.length, 0)
  assert.equal(f.network, 0)
})

test('inline creation validates the user ID and selected credential while ordinary account editing still allows missing credentials', async t => {
  const f = await fixture(t)
  for (const invalid of [{ ...account, userId: '' }, { ...account, cookie: '' }, { ...account, authMode: 'token', cookie: '', accessToken: '' }]) {
    await assert.rejects(f.service.execute('connection-accounts/save', { baseURL, account: invalid }), error => error.status === 400 && Boolean(error.fields))
  }
  assert.equal((await f.accountManager.list()).accounts.length, 0)
  await f.accountManager.save({ ...account, siteUrl: 'https://inline.example.invalid/deployment', cookie: '' })
  assert.equal((await f.accountManager.list()).accounts.length, 1)
})

test('the inline entry rejects other-site input, raw model credentials and attempts to overwrite an existing site account', async t => {
  const f = await fixture(t)
  const saved = await f.accountManager.save({ ...account, siteUrl: 'https://inline.example.invalid/deployment' })
  const before = await f.accountManager.list()
  for (const invalid of [{ ...account, siteUrl: 'https://other.example.invalid' }, { ...account, id: saved.id }, { ...account, key: 'sk-model-fixture' }]) {
    await assert.rejects(f.service.execute('connection-accounts/save', { baseURL, account: invalid }), error => error.status === 400 || error.status === 409)
  }
  assert.deepEqual(await f.accountManager.list(), before)
  assert.equal(f.network, 0)
})

test('the AgentRouter choice reuses explicit login credentials without requiring an existing session or performing a login', async t => {
  const f = await fixture(t)
  const result = await f.service.execute('connection-accounts/save', { baseURL, account: { name: 'Agent account', siteType: 'agentrouter', userId: '', authMode: 'cookie',
    username: 'agent-fixture', password: 'agent-login-fixture' } })
  assert.equal(result.account.siteType, 'agentrouter')
  assert.equal(result.account.userId, '')
  assert.equal(result.account.secrets.password, true)
  assert.equal(result.account.secrets.cookie, false)
  assert.equal(result.account.schedule.enabled, false)
  assert.equal(f.network, 0)
  assert.ok(!JSON.stringify(result).includes('agent-login-fixture'))
  for (const missing of [{ username: '', password: 'agent-login-fixture' }, { username: 'agent-fixture', password: '' }]) {
    await assert.rejects(f.service.execute('connection-accounts/save', { baseURL, account: { name: 'Missing login', siteType: 'agentrouter', userId: '', ...missing } }), error => error.status === 400 && Boolean(error.fields))
  }
})

test('invalid or unsafe service roots fail before saving a site credential', async t => {
  const f = await fixture(t)
  for (const value of ['', 'http://remote.example.invalid', 'https://user:secret@example.invalid', 'https://inline.example.invalid/?token=fixture']) {
    await assert.rejects(f.service.execute('connection-accounts/save', { baseURL: value, account }))
  }
  assert.equal((await f.accountManager.list()).accounts.length, 0)
  assert.equal(f.network, 0)
})

test('a server-side credential error is field-specific, safe and does not create an account', async t => {
  const f = await fixture(t)
  const session = await startSetupServer({ store: f.legacyStore, accountManager: f.accountManager, uaService: f.service, finishOnSave: false, shutdownDelayMs: 0, saveRecoveryGraceMs: 0 })
  t.after(() => session.close())
  const response = await fetch(new URL('api/pro/connection-accounts/save', session.url), { method: 'POST', headers: { origin: session.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ operationId: 'missing-inline-cookie', baseURL, account: { ...account, cookie: '' } }) })
  assert.equal(response.status, 400)
  const error = await response.json()
  assert.ok(error.fields.cookie)
  assert.equal((await f.accountManager.list()).accounts.length, 0)
  assert.equal(f.network, 0)
})

test('saving an optional account through the protected UI route is idempotent, origin checked and recoverable without leaking credentials', async t => {
  const f = await fixture(t)
  const session = await startSetupServer({ store: f.legacyStore, accountManager: f.accountManager, uaService: f.service, finishOnSave: false, shutdownDelayMs: 0, saveRecoveryGraceMs: 0 })
  t.after(() => session.close())
  const url = new URL('api/pro/connection-accounts/save', session.url)
  const payload = { operationId: 'inline-account-once', baseURL, account }
  const post = (data, origin = session.origin) => fetch(url, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(data) })
  assert.equal((await post(payload, 'https://foreign.example.invalid')).status, 403)
  assert.equal((await post({ baseURL, account })).status, 400)
  const first = await post(payload)
  assert.equal(first.status, 200)
  const result = await first.json()
  assert.ok(result.account.id)
  assert.ok(!JSON.stringify(result).includes('inline-cookie-fixture'))
  assert.deepEqual(await (await post(payload)).json(), result)
  assert.equal((await f.accountManager.list()).accounts.length, 1)
  assert.equal((await post({ ...payload, account: { ...account, name: 'Changed' } })).status, 409)
  const recovered = await fetch(new URL('api/pro/operations?id=inline-account-once', session.url)).then(response => response.json())
  assert.equal(recovered.state, 'saved')
  assert.equal(recovered.result.account.id, result.account.id)
  assert.ok(!JSON.stringify(recovered).includes('inline-cookie-fixture'))
  const bad = await post({ operationId: 'inline-missing-user', baseURL, account: { ...account, userId: '' } })
  assert.equal(bad.status, 400)
  assert.ok((await bad.json()).fields.userId)
  assert.equal((await f.accountManager.list()).accounts.length, 1)
  for (const path of ['accounts.js', 'ui/accounts.js']) {
    const module = await fetch(new URL(path, session.url))
    assert.equal(module.status, 200)
    assert.match(module.headers.get('content-type'), /javascript/)
  }
  assert.equal(f.network, 0)
})
