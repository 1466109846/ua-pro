import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import {
  connectionBalanceView,
  connectionBalanceSource,
  connectionResultMatches,
  pruneConnectionResults,
  requestConnectionUsage,
  bulkEligibility,
} from '../ui/accounts.js'

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8')
const connection = {
  id: 'c1', name: '主连接', baseURL: 'https://relay.example.invalid/v1',
  revision: 3, enabled: true, newApiAccountId: 'a1',
}

test('the main refresh-all remains available for existing connections without any sign-in account', () => {
  const eligibility = bulkEligibility([], [connection])
  assert.equal(eligibility.refresh, true)
  assert.equal(eligibility.checkin, false)
  assert.equal(eligibility.refreshReason, '')
})

test('accounts.html adds an independent configured-connection Key balance area', async () => {
  const html = await read('ui/accounts.html')
  assert.match(html, /id="connection-balances"/)
  assert.match(html, /id="connection-balance-list"/)
  assert.match(html, /id="connection-refresh-all"/)
  assert.match(html, /已配置连接余额\/Key\s*用量/)
  assert.match(html, /不依赖签到凭据/)
  assert.match(html, /id="accounts-connections-link"[^>]*href="\.\/pro#connections"/)
  assert.match(html, /在连接与模型选择对应签到账号/)
})

test('accounts UI never stores Key/PAT material or totals Key balance into site-account totals', async () => {
  const js = await read('ui/accounts.js')
  assert.match(js, /站点账号汇总/)
  const storageAccess = /\b(?:localStorage|sessionStorage)\s*(?:\.|\[|\?\.)|\b(?:window|globalThis|self)\s*(?:\.|\?\.)\s*(?:localStorage|sessionStorage)\b|\b(?:window|globalThis|self)\s*(?:\?\.)?\s*\[\s*['"](?:localStorage|sessionStorage)['"]\s*\]/
  assert.doesNotMatch("'从 localStorage 复制 auth_token；不会写入 sessionStorage'", storageAccess)
  for (const access of [
    "localStorage.setItem('pat', token)", "sessionStorage['key'] = key",
    'window.localStorage', "globalThis['sessionStorage'].setItem('key', key)",
    "self?.sessionStorage?.setItem('key', key)", "window?.['localStorage']",
  ]) assert.match(access, storageAccess)
  assert.doesNotMatch(js, storageAccess)
  assert.doesNotMatch(js, /sk-[A-Za-z0-9_-]{8,}/)
})

test('connectionBalanceView formats name, root, time, balance and windows display', () => {
  const result = {
    connectionId: 'c1', revision: 3, baseURL: connection.baseURL, at: '2026-01-01T00:00:00.000Z',
    usage: { balance: '$9.00', windows: [{ display: 'Key 剩余 $9.00；累计消耗 $1.00；签到需绑定站点账号' }] },
  }
  const view = connectionBalanceView(connection, result, [{ id: 'a1', name: '保存的站点账号' }])
  assert.equal(view.name, '主连接')
  assert.equal(view.root, 'https://relay.example.invalid/v1')
  assert.equal(view.balance, '$9.00')
  assert.match(view.windows, /Key 剩余 \$9\.00/)
  assert.match(view.windows, /累计消耗 \$1\.00/)
  assert.match(view.boundAccount, /保存的站点账号/)
  assert.equal(view.source, 'key')
  assert.notEqual(view.lastAt, '尚未查询')
})

test('connectionBalanceView labels unknown and failed balances without leaking account totals', () => {
  const unknown = connectionBalanceView(connection, null, [])
  assert.equal(unknown.balance, '余额未知')
  assert.equal(unknown.source, 'unknown')
  assert.equal(unknown.lastAt, '尚未查询')
  assert.match(unknown.boundAccount, /失效/)
  assert.match(connectionBalanceView({ ...connection, newApiAccountId: '' }, null, []).boundAccount, /未绑定签到账号/)

  const failed = connectionBalanceView(connection, {
    connectionId: 'c1', revision: 3, baseURL: connection.baseURL,
    usage: { error: '站点返回的安全错误', windows: [{ display: '站点返回的安全错误；需签到请绑定站点账号' }] },
  })
  assert.equal(failed.balance, '余额未知')
  assert.equal(failed.error, '站点返回的安全错误')
  assert.equal(failed.source, 'error')
  assert.equal(connectionBalanceSource({ usage: { error: 'bad' } }), 'error')
})

test('connectionBalanceSource classifies Key usage, including consumed-only readings', () => {
  assert.equal(connectionBalanceSource(null), 'unknown')
  assert.equal(connectionBalanceSource({ usage: { balance: '$1.00' } }), 'key')
  assert.equal(connectionBalanceSource({
    usage: { plan: 'Key 累计消耗', windows: [{ display: '累计消耗 $1.00；余额未知。签到需绑定站点账号' }] },
  }), 'key')
  assert.equal(connectionBalanceSource({ error: 'safe message' }), 'error')
})

test('connection results stay isolated by connection id, revision and baseURL', () => {
  const connections = [
    { id: 'c1', revision: 3, baseURL: 'https://a.example.invalid' },
    { id: 'c2', revision: 1, baseURL: 'https://b.example.invalid' },
  ]
  const results = {
    c1: { connectionId: 'c1', revision: 3, baseURL: 'https://a.example.invalid', usage: { balance: '$1.00' } },
    c2: { connectionId: 'c2', revision: 0, baseURL: 'https://b.example.invalid', usage: { balance: '$2.00' } },
    gone: { connectionId: 'gone', revision: 1, baseURL: 'https://c.example.invalid', usage: { balance: '$3.00' } },
  }
  assert.equal(connectionResultMatches(connections[0], results.c1), true)
  assert.equal(connectionResultMatches({ ...connections[0], revision: 4 }, results.c1), false)
  assert.equal(connectionResultMatches({ ...connections[0], baseURL: 'https://a.example.invalid/v1' }, results.c1), false)
  assert.equal(connectionResultMatches(connections[1], results.c2), false)
  assert.deepEqual(Object.keys(pruneConnectionResults(connections, results)), ['c1'])
})

test('requestConnectionUsage sends only connectionId and explicit network confirmation', async () => {
  const calls = []
  const fetcher = async (url, options) => {
    calls.push({ url, options })
    return Response.json({
      connectionId: 'c1', revision: 3, usage: { balance: '$9.00', windows: [] }, at: '2026-01-01T00:00:00.000Z',
    })
  }
  const result = await requestConnectionUsage(fetcher, connection)
  assert.equal(result.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, './api/accounts/connection-usage')
  assert.equal(calls[0].options.method, 'POST')
  assert.deepEqual(JSON.parse(calls[0].options.body), { connectionId: 'c1', confirmNetwork: true })
  assert.equal(calls[0].options.credentials, undefined)
})

test('requestConnectionUsage keeps safe server errors and rejects unsafe responses', async () => {
  const failed = await requestConnectionUsage(async () => Response.json({ error: '安全错误：连接已停用' }, { status: 404 }), connection)
  assert.deepEqual(failed, { ok: false, error: '安全错误：连接已停用' })

  const offline = await requestConnectionUsage(async () => { throw new Error('boom') }, connection)
  assert.equal(offline.ok, false)
  assert.match(offline.error, /未完成|网络/)

  const wrong = await requestConnectionUsage(async () => Response.json({ connectionId: 'other', revision: 1, usage: {} }), connection)
  assert.equal(wrong.ok, false)
  assert.match(wrong.error, /无法确认/)
})
