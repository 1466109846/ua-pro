import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tempDir } from './scratch.mjs'
import { createAccountManager } from '../src/accounts.mjs'
import { createCheckinScheduler } from '../src/scheduler.mjs'
import { NewApiError } from '../src/newapi.mjs'

const at = Date.parse('2026-11-12T01:30:10Z')
const raw = { name: 'Cookie site', siteUrl: 'https://cookie.example.invalid', userId: '1', authMode: 'cookie', cookie: 'session=fixture-cookie',
  schedule: { enabled: true, time: '09:30', timeZone: 'Asia/Shanghai' } }

async function fixture(t, checkin) {
  const folder = tempDir(t, 'ua-usage-schedule')
  const manager = createAccountManager({ path: join(folder, 'accounts.json'), now: () => new Date(at), client: {
    authoritativeCheckinDay: true, checkin,
    balance: async () => ({ quota: 5000000, usedQuota: 1000000, requestCount: 2 }),
  } })
  const account = await manager.save(raw)
  const scheduler = createCheckinScheduler({ accountManager: manager, stateDirectory: join(folder, 'claims'), now: () => at })
  t.after(() => scheduler.stop())
  return { manager, account, scheduler }
}

test('manual and timer checkin in the same minute share one account request', async t => {
  let calls = 0
  const f = await fixture(t, async () => { calls++; await new Promise(resolve => setTimeout(resolve, 20)); return { state: 'success', date: '2026-11-12', rewardQuota: 250000 } })
  await Promise.all([f.manager.checkin(f.account.id), f.scheduler.tick()])
  assert.equal(calls, 1)
  assert.equal((await f.manager.get(f.account.id)).checkin.state, 'success')
  assert.equal((await f.manager.get(f.account.id)).schedule.enabled, true)
})

test('a manual unknown result blocks the scheduled POST but allows an explicit manual retry', async t => {
  let calls = 0
  const f = await fixture(t, async () => { calls++; throw new NewApiError('ambiguous') })
  assert.equal((await f.manager.checkin(f.account.id)).checkin.state, 'unknown')
  assert.deepEqual((await f.scheduler.tick()).attempted, [])
  await f.manager.checkin(f.account.id, { expectedRevision: f.account.revision })
  assert.equal(calls, 1)
  await f.manager.checkin(f.account.id)
  assert.equal(calls, 2)
})

test('a confirmed manual checkin prevents the later scheduled attempt without turning off the schedule', async t => {
  let calls = 0
  const f = await fixture(t, async () => { calls++; return { state: 'success', date: '2026-11-12', rewardQuota: 250000 } })
  await f.manager.checkin(f.account.id)
  assert.deepEqual((await f.scheduler.tick()).attempted, [])
  assert.equal(calls, 1)
  assert.equal((await f.manager.get(f.account.id)).schedule.enabled, true)
})
