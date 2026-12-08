import test from 'node:test'
import assert from 'node:assert/strict'
import { accountUsage, accountCheckin } from '../src/account-usage.mjs'

const account = { name: 'Configured site', siteType: 'newapi', enabled: true, checkinEnabled: true, unit: 'USD',
  snapshot: { remaining: 8.25, used: 1.75, deltaBalance: 0.5, deltaUsed: 0.25 }, status: { stale: false },
  checkin: { state: 'success', reward: 0.5 } }

test('account balance occupies the top-level host field and amount fields are not percentages', () => {
  const usage = accountUsage(account)
  assert.equal(usage.balance, '$8.25')
  assert.equal(usage.windows[0].amount, 1.75)
  assert.equal(usage.windows[0].limit, 10)
  assert.equal(usage.windows[0].used, 17.5)
  assert.equal(usage.windows[0].unit, 'usd')
  assert.equal(usage.windows[0].aside, true)
  assert.equal(usage.windows[0].balance, undefined)
  assert.equal(usage.checkin, undefined)
  assert.equal(usage.signIn, 'kept')
})

test('valid zero balances remain zero and missing or stale balances are explicitly distinguished', () => {
  assert.equal(accountUsage({ ...account, snapshot: { remaining: 0, used: 0 } }).balance, '$0.00')
  assert.equal(accountUsage({ ...account, snapshot: null }).balance, undefined)
  const stale = accountUsage({ ...account, status: { stale: true, error: '站点认证失败' } })
  assert.match(stale.balance, /缓存/)
  assert.equal(stale.error, '站点认证失败')
  assert.equal(stale.signIn, 'kept')
})

test('non-dollar balances retain their units and overdrawn accounts do not disable inference', () => {
  const usage = accountUsage({ ...account, unit: 'credits', snapshot: { remaining: -2, used: 12 } })
  assert.equal(usage.balance, '-2.00 credits')
  assert.equal(usage.windows[0].used, 100)
  assert.equal(usage.windows[0].aside, true)
})

test('sub2api shows the wallet balance and leaves usage and request counts unknown', () => {
  const sub2api = { ...account, siteType: 'sub2api', snapshot: { remaining: 6.123456, used: null } }
  const usage = accountUsage(sub2api)
  assert.equal(usage.plan, 'Sub2API')
  assert.equal(usage.balance, '$6.123456')
  assert.equal(usage.windows[0].amount, undefined)
  assert.equal(usage.windows[0].limit, undefined)
  assert.equal(usage.windows[0].used, undefined)
  assert.match(usage.windows[0].display, /钱包余额 6\.123456 USD；用量与请求数未知/)
  assert.equal(accountUsage({ ...sub2api, snapshot: { remaining: 0.000001, used: null } }).balance, '$0.000001')
  assert.equal(accountUsage({ ...sub2api, snapshot: { remaining: -1.5, used: null } }).balance, '$-1.50')
  const missing = accountUsage({ ...sub2api, snapshot: null })
  assert.equal(missing.balance, undefined)
  assert.equal(missing.windows[0].display, '尚未读取余额')
  assert.match(accountUsage({ ...sub2api, status: { stale: true } }).balance, /缓存/)
})

test('site-account results map to the six supported host outcomes without expiring the model key', () => {
  for (const [state, outcome] of [['success', 'claimed'], ['already', 'done'], ['requires_verification', 'captcha'], ['disabled', 'inactive'], ['unknown', 'failed'], ['error', 'failed']]) {
    const result = accountCheckin({ ...account, checkin: { state, reward: 0.5, message: 'Local result' } })
    assert.equal(result.outcome, outcome)
    assert.equal(result.signIn, undefined)
    assert.equal(result.credit, outcome === 'claimed' ? 0.5 : undefined)
  }
  assert.equal(accountCheckin({ ...account, checkinEnabled: false }).outcome, 'inactive')
  assert.equal(accountCheckin({ ...account, enabled: false }).outcome, 'inactive')
})
