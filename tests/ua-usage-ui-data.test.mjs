import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tempDir } from './scratch.mjs'
import { createAccountManager } from '../src/accounts.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { createUAService } from '../src/ua-service.mjs'
import { accountValues, accountPayload, normalizedAccountDraft } from '../ui/accounts.js'

async function fixture(t) {
  const folder = tempDir(t, 'ua-usage-ui-data')
  const store = createUAStore(join(folder, 'ua-pro.json'))
  await store.initialize()
  const accountManager = createAccountManager({ path: join(folder, 'accounts.json') })
  const account = await accountManager.save({ name: 'Configured New API', siteUrl: 'https://configured.example.invalid', userId: '7',
    authMode: 'cookie', cookie: 'session=private-cookie-fixture', accessToken: 'private-pat-fixture' })
  const service = createUAService({ store, accountManager, readAuth: async () => null, fetchImpl: async () => { throw new Error('unexpected network') } })
  return { store, account, accountManager, service }
}

const connection = { name: 'Site key', baseURL: 'https://configured.example.invalid/v1', models: ['fixture'], auth: { mode: 'api-key', key: 'sk-model-fixture' } }

test('connection editor can list the saved site accounts without exposing their credentials', async t => {
  const f = await fixture(t)
  const state = await f.service.state()
  assert.deepEqual(state.siteAccounts.map(({ id, name, siteUrl }) => ({ id, name, siteUrl })), [{ id: f.account.id, name: f.account.name, siteUrl: f.account.siteUrl }])
  assert.ok(!JSON.stringify(state).includes('private-cookie-fixture'))
  assert.ok(!JSON.stringify(state).includes('private-pat-fixture'))
})

test('saving a connection site-account binding accepts the same normalized site but makes no network request', async t => {
  const f = await fixture(t)
  const result = await f.service.execute('connections/save', { connection: { ...connection, newApiAccountId: f.account.id } })
  assert.equal(result.connection.newApiAccountId, f.account.id)
  assert.equal((await f.store.snapshot()).connections[0].auth.key, '')
})

test('connection binding to another site or a deleted account is rejected before saving', async t => {
  const f = await fixture(t)
  const before = await f.store.snapshot()
  await assert.rejects(() => f.service.execute('connections/save', { connection: { ...connection, baseURL: 'https://other.example.invalid/v1', newApiAccountId: f.account.id } }), { status: 400 })
  await assert.rejects(() => f.service.execute('connections/save', { connection: { ...connection, newApiAccountId: 'missing-account' } }), { status: 404 })
  assert.deepEqual(await f.store.snapshot(), before)
})

test('account editor roundtrips an explicit AgentRouter strategy and marks a strategy edit dirty', () => {
  const values = accountValues({ siteType: 'agentrouter' })
  assert.equal(values.siteType, 'agentrouter')
  assert.equal(accountPayload(values).account.siteType, 'agentrouter')
  assert.notDeepEqual(normalizedAccountDraft(values), normalizedAccountDraft({ ...values, siteType: 'newapi' }))
})
