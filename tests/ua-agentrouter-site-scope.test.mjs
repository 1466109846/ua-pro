import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tempDir } from './scratch.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { createAccountManager } from '../src/accounts.mjs'
import { createUAService } from '../src/ua-service.mjs'
import { createUAPlugin } from '../src/ua-plugin.mjs'
import { connectionAccountChoices } from '../ui/pro.js'

const account = { name: 'AgentRouter web', siteType: 'agentrouter', siteUrl: 'https://agentrouter.org', userId: '7', authMode: 'cookie', cookie: 'session=fixture', username: 'fixture', password: 'fixture-password' }
const model = { name: 'AgentRouter model endpoint', baseURL: 'https://ps.air-outer.com/v1', models: ['fixture'], auth: { mode: 'api-key', key: 'sk-fixture-model' } }

async function fixture(t) {
  const root = tempDir(t, 'ua-agentrouter-scope')
  const store = createUAStore(join(root, 'ua-pro.json'))
  await store.initialize()
  const accountManager = createAccountManager({ path: join(root, 'accounts.json'), client: {
    balance: async () => ({ quota: 5000000, usedQuota: 0, requestCount: 0 }),
    checkin: async () => ({ state: 'success', date: '2026-11-12', rewardQuota: null }),
  } })
  const savedAccount = await accountManager.save(account)
  const service = createUAService({ store, accountManager })
  return { root, store, accountManager, savedAccount, service }
}

test('AgentRouter known web and model endpoints allow an explicitly selected account binding', async t => {
  const f = await fixture(t)
  const result = await f.service.execute('connections/save', { connection: { ...model, newApiAccountId: f.savedAccount.id } })
  const auth = { type: 'api', key: `ua-pro:connection:${result.connection.id}`, metadata: { uaConnectionId: result.connection.id } }
  const plugin = await createUAPlugin({}, { uaFile: f.store.path, profileFile: join(f.root, 'profile.json') }, { uaStore: f.store, accountManager: f.accountManager })
  assert.equal((await plugin.auth.usage(async () => auth)).balance, '$10.00')
  assert.equal((await plugin.auth.checkin(async () => auth)).outcome, 'claimed')
  assert.equal((await f.store.snapshot({ secrets: true })).connections[0].auth.key, 'sk-fixture-model')
})

test('AgentRouter endpoint pairing is not inferred for unknown domains or a NewAPI account', async t => {
  const f = await fixture(t)
  await assert.rejects(() => f.service.execute('connections/save', { connection: { ...model, baseURL: 'https://unknown.example.invalid/v1', newApiAccountId: f.savedAccount.id } }), { status: 400 })
  const newapi = await f.accountManager.save({ ...account, name: 'NewAPI', siteType: 'newapi' })
  await assert.rejects(() => f.service.execute('connections/save', { connection: { ...model, newApiAccountId: newapi.id } }), { status: 400 })
})

test('connection account choices offer the known AgentRouter pair but never auto-select it', () => {
  const accounts = [{ ...account, id: 'agent' }]
  const offered = connectionAccountChoices(accounts, model.baseURL, '')
  assert.equal(offered.mode, 'same-site')
  assert.equal(offered.selected, '')
  assert.equal(connectionAccountChoices(accounts, model.baseURL, 'agent').invalid, false)
  assert.equal(connectionAccountChoices(accounts, 'https://unknown.example.invalid/v1', 'agent').invalid, true)
})
