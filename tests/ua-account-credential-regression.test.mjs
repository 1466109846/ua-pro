import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { createAccountManager } from '../src/accounts.mjs'
import { tempDir } from './scratch.mjs'

const raw = { name: 'Existing account', siteUrl: 'https://same.example.invalid', userId: '11105', siteType: 'newapi', authMode: 'token', accessToken: 'existing-pat-fixture', cookie: 'session=existing-cookie-fixture', username: '', password: '', quotaPerUnit: 500000, unit: 'USD' }

async function fixture(t) {
  const path = join(tempDir(t, 'credential-regression'), 'accounts.json')
  let requests = 0
  const manager = createAccountManager({ path, client: { balance: async () => { requests++; return { quota: 4500000, usedQuota: 500000, requestCount: 2 } } } })
  const account = await manager.save(raw)
  await manager.refresh(account.id)
  return { path, manager, account: await manager.get(account.id), requests: () => requests }
}

test('changing the checkin strategy for the same numeric account does not erase its working PAT and Cookie', async t => {
  const f = await fixture(t)
  const before = f.account.snapshot
  const edited = await f.manager.save({ ...f.account, siteType: 'agentrouter', username: 'added-login', password: 'typed-password' })
  assert.equal(edited.secrets.accessToken, true)
  assert.equal(edited.secrets.cookie, true)
  assert.deepEqual(edited.snapshot, before)
  const disk = JSON.parse(await readFile(f.path, 'utf8')).accounts[0]
  assert.equal(disk.accessToken, raw.accessToken)
  assert.equal(disk.cookie, raw.cookie)
  assert.equal(f.requests(), 1, 'saving a new checkin strategy must not log in or refresh')
})

test('adding or changing a login username only resets its password, not account balance credentials', async t => {
  const f = await fixture(t)
  let account = await f.manager.save({ ...f.account, siteType: 'agentrouter', username: 'first', password: 'first-password' })
  account = await f.manager.save({ ...account, username: 'second' })
  assert.equal(account.secrets.password, false)
  assert.equal(account.secrets.accessToken, true)
  assert.equal(account.secrets.cookie, true)
  assert.equal(account.snapshot.remaining, 9)
})

test('changing the actual site or numeric user still never carries old credentials across accounts', async t => {
  for (const change of [{ siteUrl: 'https://different.example.invalid' }, { userId: '22222' }]) {
    const f = await fixture(t)
    const updated = await f.manager.save({ ...f.account, ...change })
    assert.equal(updated.secrets.accessToken, false)
    assert.equal(updated.secrets.cookie, false)
    assert.equal(updated.snapshot, null)
  }
})

test('explicit clear and unknown-id username changes still remove the credentials selected for clearing', async t => {
  const f = await fixture(t)
  const cleared = await f.manager.save(f.account, ['accessToken', 'cookie'])
  assert.equal(cleared.secrets.accessToken, false)
  assert.equal(cleared.secrets.cookie, false)
  const pending = await f.manager.save({ ...raw, userId: '', siteType: 'agentrouter', username: 'first', password: 'first-password' })
  const changed = await f.manager.save({ ...pending, username: 'different' })
  assert.equal(changed.secrets.accessToken, false)
  assert.equal(changed.secrets.cookie, false)
  assert.equal(changed.secrets.password, false)
})
