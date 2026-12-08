import test from 'node:test'
import assert from 'node:assert/strict'
import { createUAUsage } from '../src/ua-usage.mjs'

const connection = { id: 'c1', baseURL: 'https://site.example.invalid/v1' }
const account = (id, siteUrl, extra = {}) => ({ id, name: id, siteUrl, userId: '1', enabled: true, checkinEnabled: true, unit: 'USD',
  snapshot: { remaining: 3, used: 1 }, status: { stale: false }, checkin: { state: 'success', reward: 0.1 }, ...extra })

function hooks(accounts) {
  const calls = []
  const accountManager = {
    list: async () => ({ accounts: structuredClone(accounts) }),
    get: async id => { const a = accounts.find(x => x.id === id); if (!a) throw new Error('missing'); return structuredClone(a) },
    refresh: async id => { calls.push(['refresh', id]); return structuredClone(accounts.find(x => x.id === id)) },
    checkin: async id => { calls.push(['checkin', id]); return structuredClone(accounts.find(x => x.id === id)) },
  }
  const usage = createUAUsage({ providerId: 'ua-pro', accountManager, getConnection: async () => connection, queryKeyUsage: async () => ({ signIn: 'kept', windows: [] }) })
  return { usage, calls }
}
const getAuth = async () => ({ type: 'api', key: 'k' })

test('unbound connection infers the single managed account on the same site for usage and check-in', async () => {
  const { usage, calls } = hooks([account('same', 'https://site.example.invalid'), account('other', 'https://other.example.invalid')])
  assert.match((await usage.usage(getAuth)).balance, /^\$3(\.0+)?$/)
  assert.ok(calls.some(([a, id]) => a === 'refresh' && id === 'same'))
  assert.equal((await usage.checkin(getAuth)).outcome, 'claimed')
  assert.deepEqual(calls.filter(([a]) => a === 'checkin'), [['checkin', 'same']])
})

test('ambiguous or disabled same-site accounts stay unbound', async () => {
  const two = hooks([account('a', 'https://site.example.invalid'), account('b', 'https://site.example.invalid')])
  assert.equal((await two.usage.checkin(getAuth)).outcome, 'inactive')
  const off = hooks([account('a', 'https://site.example.invalid', { enabled: false })])
  assert.equal((await off.usage.checkin(getAuth)).outcome, 'inactive')
  assert.equal(off.calls.length, 0)
})
