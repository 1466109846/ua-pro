import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { tempDir } from './scratch.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { createAccountManager } from '../src/accounts.mjs'
import { createUAService } from '../src/ua-service.mjs'
import { startSetupServer } from '../src/setup-server.mjs'

async function fixture(t) {
  const folder = tempDir(t, 'account-connection-balance')
  const store = createUAStore(join(folder, 'ua-pro.json'))
  await store.initialize()
  const accountManager = createAccountManager({ path: join(folder, 'accounts.json') })
  const account = await accountManager.save({ name: 'Saved site', siteUrl: 'https://site.example.invalid', userId: '11105' })
  const connection = (await store.saveConnection({ connection: { name: 'Already saved Key', baseURL: 'https://site.example.invalid/v1', models: ['model'], newApiAccountId: account.id, auth: { mode: 'api-key', key: 'sk-already-saved' } } })).connection
  let requests = 0
  const fetchImpl = async url => { requests++; return Response.json(String(url).endsWith('/api/status') ? { success: true, data: { quota_per_unit: 500000 } } : { code: true, data: { object: 'token_usage', total_granted: 5000000, total_used: 500000, total_available: 4500000, unlimited_quota: false, expires_at: 0 } }) }
  const uaService = createUAService({ store, accountManager, fetchImpl })
  const server = await startSetupServer({ store: {}, accountManager, uaService, finishOnSave: false })
  t.after(() => server.close())
  return { connection, account, server, requests: () => requests, store }
}

test('account page receives configured connection references without copying Key secrets or making requests', async t => {
  const f = await fixture(t)
  const response = await fetch(new URL('api/accounts', f.server.url))
  const data = await response.json()
  assert.equal(response.status, 200)
  assert.equal(data.connections[0].id, f.connection.id)
  assert.equal(data.connections[0].newApiAccountId, f.account.id)
  assert.ok(!JSON.stringify(data).includes('sk-already-saved'))
  assert.equal(f.requests(), 0)
})

test('account-page connection refresh uses the stored Key, never an empty account PAT or Cookie', async t => {
  const f = await fixture(t)
  const before = await f.store.snapshot({ secrets: true })
  const response = await fetch(new URL('api/accounts/connection-usage', f.server.url), { method: 'POST', headers: { origin: f.server.origin, 'content-type': 'application/json' }, body: JSON.stringify({ connectionId: f.connection.id, confirmNetwork: true }) })
  const data = await response.json()
  assert.equal(response.status, 200)
  assert.equal(data.usage.balance, '$9.00')
  assert.ok(!JSON.stringify(data).includes('sk-already-saved'))
  assert.deepEqual(await f.store.snapshot({ secrets: true }), before)
})

test('connection refresh is an explicit same-origin operation and missing ids do not guess another connection', async t => {
  const f = await fixture(t)
  const url = new URL('api/accounts/connection-usage', f.server.url)
  const base = { method: 'POST', headers: { origin: f.server.origin, 'content-type': 'application/json' } }
  assert.equal((await fetch(url, { ...base, body: JSON.stringify({ connectionId: f.connection.id }) })).status, 400)
  assert.equal((await fetch(url, { ...base, body: JSON.stringify({ connectionId: 'unknown', confirmNetwork: true }) })).status, 404)
  assert.equal((await fetch(url, { ...base, headers: { ...base.headers, origin: 'https://unrelated.example.invalid' }, body: '{}' })).status, 403)
  assert.equal(f.requests(), 0)
})

test('account page exposes configured Key balances independently of sign-in-account totals', async () => {
  const html = await readFile(new URL('../ui/accounts.html', import.meta.url), 'utf8')
  const js = await readFile(new URL('../ui/accounts.js', import.meta.url), 'utf8')
  assert.match(html, /id="connection-balances"/)
  assert.match(html, /id="connection-balance-list"/)
  assert.match(js, /connection-usage/)
  assert.match(js, /余额|用量/)
})
