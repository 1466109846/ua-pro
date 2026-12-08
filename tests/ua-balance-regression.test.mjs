import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createUAStore } from '../src/ua-store.mjs'
import { createAccountManager } from '../src/accounts.mjs'
import { createUAPlugin } from '../src/ua-plugin.mjs'
import { createUAService } from '../src/ua-service.mjs'
import { tempDir } from './scratch.mjs'

async function fixture(t) {
  const folder = tempDir(t, 'balance-regression')
  const store = createUAStore(join(folder, 'ua-pro.json'))
  await store.initialize()
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname
    calls.push({ path, headers: new Headers(init.headers) })
    const result = path === '/api/status' ? { success: true, data: { quota_per_unit: 500000 } } : path === '/api/usage/token/' ? {
      code: true, data: { object: 'token_usage', total_granted: 5000000, total_used: 500000, total_available: 4500000, unlimited_quota: false, expires_at: 0 },
    } : { success: false }
    return Response.json(result)
  }
  const accountManager = createAccountManager({ path: join(folder, 'accounts.json'), fetchImpl })
  const account = await accountManager.save({ name: 'Already configured site', siteUrl: 'https://balance.example.invalid', userId: '11105', authMode: 'token', accessToken: '', cookie: '', checkinEnabled: true,
    schedule: { enabled: true, time: '19:00', timeZone: 'Asia/Shanghai' } })
  const saved = await store.saveConnection({ connection: { name: 'Existing model key', baseURL: 'https://balance.example.invalid/v1', models: ['fixture'],
    auth: { source: 'stored', mode: 'api-key', key: 'sk-existing-fixture' }, newApiAccountId: account.id } })
  const auth = { type: 'api', key: `ua-pro:connection:${saved.connection.id}`, metadata: { uaConnectionId: saved.connection.id } }
  const plugin = await createUAPlugin({}, { uaFile: store.path, profileFile: join(folder, 'profile.json') }, { uaStore: store, accountManager, fetchImpl })
  const service = createUAService({ store, accountManager, fetchImpl })
  return { store, accountManager, account, plugin, auth, calls, service, saved }
}

test('binding a checkin account with no login credential never removes a working configured-key balance', async t => {
  const f = await fixture(t)
  const before = await f.store.snapshot({ secrets: true })
  const usage = await f.plugin.auth.usage(async () => f.auth)
  assert.equal(usage.balance, '$9.00')
  assert.ok(usage.windows.some(window => window.name.includes('Key')))
  assert.match(JSON.stringify(usage), /签到|站点账号/)
  assert.deepEqual(await f.store.snapshot({ secrets: true }), before)
  assert.equal(f.calls.filter(call => call.path === '/api/usage/token/').length, 1)
  assert.ok(f.calls.every(call => !call.path.includes('/api/user/')))
})

test('account management can read existing connection usage separately from its missing sign-in credentials', async t => {
  const f = await fixture(t)
  const before = await f.store.snapshot({ secrets: true })
  const result = await f.service.execute('connections/usage', { connectionId: f.saved.connection.id, confirmNetwork: true })
  assert.equal(result.usage.balance, '$9.00')
  assert.equal(result.connectionId, f.saved.connection.id)
  assert.ok(!JSON.stringify(result).includes('sk-existing-fixture'))
  assert.deepEqual(await f.store.snapshot({ secrets: true }), before)
  assert.equal((await f.accountManager.get(f.account.id)).checkin.state, 'unknown')
})

test('a removed sign-in account cannot suppress the existing connection Key balance', async t => {
  const f = await fixture(t)
  await f.accountManager.remove(f.account.id)
  const usage = await f.plugin.auth.usage(async () => f.auth)
  assert.equal(usage.balance, '$9.00')
  assert.equal(f.calls.filter(call => call.path === '/api/usage/token/').length, 1)
  assert.equal((await f.plugin.auth.checkin(async () => f.auth)).outcome, 'failed')
})

test('a disabled sign-in account leaves the active connection Key balance queryable', async t => {
  const f = await fixture(t)
  await f.accountManager.save({ ...f.account, enabled: false })
  assert.equal((await f.plugin.auth.usage(async () => f.auth)).balance, '$9.00')
  assert.equal((await f.plugin.auth.checkin(async () => f.auth)).outcome, 'inactive')
})

test('reading key usage never turns a failed or missing sign-in into a successful check-in', async t => {
  const f = await fixture(t)
  const result = await f.plugin.auth.checkin(async () => f.auth)
  assert.equal(result.outcome, 'failed')
  assert.match(result.message, /令牌|Cookie/)
  assert.equal(f.calls.length, 0)
  assert.equal((await f.plugin.auth.usage(async () => f.auth)).balance, '$9.00')
  assert.equal((await f.accountManager.get(f.account.id)).checkin.state, 'error')
})
