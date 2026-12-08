import test from 'node:test'
import assert from 'node:assert/strict'
import { accountSummary } from '../ui/accounts.js'

test('an attempted but unconfirmed sign-in is not presented as never attempted', () => {
  const view = accountSummary({ checkin: { state: 'unknown', lastAttemptAt: '2026-11-12T00:00:00Z', message: '签到结果未确认' }, status: {} })
  assert.equal(view.checkin, '结果未确认')
  assert.equal(accountSummary({ checkin: { state: 'unknown', lastAttemptAt: null }, status: {} }).checkin, '尚未签到')
})
