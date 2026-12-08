import test from 'node:test'
import assert from 'node:assert/strict'
import { connectionHostView, connectionSaveMessage } from '../ui/pro.js'

const connection = { id: 'saved', name: 'Saved connection', enabled: true, independent: false, models: ['gpt-fixture'] }

test('an already registered connection is not shown as missing merely because no inference was observed', () => {
  const state = { runtime: { mode: 'host', connections: [{ connectionId: 'saved', status: 'registered', provider: 'ua-pro', account: 'ua-pro#saved' }], observed: [] } }
  const view = connectionHostView(state, connection)
  assert.match(view.label, /已注册/)
  assert.match(view.detail, /ua-pro/)
  assert.match(view.detail, /账号/)
  assert.doesNotMatch(view.label, /等待宿主观察/)
})

test('registration shows the actual supplier and host account, not a promise that the supplier row is visible', () => {
  const state = { runtime: { mode: 'host', connections: [
    { connectionId: 'a', provider: 'ua-pro', account: 'ua-pro#a', status: 'registered' },
    { connectionId: 'b', provider: 'ua-pro', account: 'ua-pro#b', status: 'registered' },
    { connectionId: 'c', provider: 'ua-pro-anyrouter114', account: 'ua-pro-anyrouter114#c', status: 'registered' },
  ], hostAccounts: [{ connectionId: 'b', account: 'ua-pro#b', name: 'any-110' }] } }
  const locator = (id, name, extra = {}) => connectionHostView(state, { id, name, ...extra })
  assert.match(locator('a', 'AG-144').detail, /UA PRO（ua-pro） → 账号 → AG-144/)
  const shared = locator('b', 'Local alias', { independent: true, siteId: 'not-mounted' })
  assert.match(shared.detail, /UA PRO（ua-pro） → 账号 → any-110/)
  assert.doesNotMatch(shared.detail, /not-mounted|Local alias/)
  const dedicated = locator('c', 'Relay', { independent: true, siteId: 'AnyRouter114' })
  assert.match(dedicated.detail, /UA PRO · AnyRouter114（ua-pro-anyrouter114） → 账号 → Relay/)
  assert.match(shared.label, /账号/)
  assert.match(shared.detail, /未核验.*列表.*可见/)
})

test('standalone and unconfirmed connections never claim the host is out of sync just because it is not observable', () => {
  const standalone = connectionHostView({ runtime: { mode: 'standalone' } }, connection)
  assert.match(standalone.label, /宿主状态未核验/)
  assert.doesNotMatch(standalone.label, /未同步/)
  const independent = { ...connection, independent: true, siteId: 'site' }
  const state = { runtime: { mode: 'host', connections: [{ connectionId: 'saved', status: 'reload-required', provider: 'ua-pro-site', message: '请同步到宿主重试' }] } }
  assert.match(connectionHostView(state, independent).label, /尚未确认/)
  assert.match(connectionHostView(state, independent).detail, /同步到宿主重试/)
})

test('save confirmation does not hide host registration failure or pretend a standalone test publishes a provider', () => {
  assert.match(connectionSaveMessage({ registration: 'pending-host-load' }), /宿主|同步/)
  assert.match(connectionSaveMessage({ registration: 'pending-reload', message: '注册失败，需要重载' }), /注册失败/)
  const saved = connectionSaveMessage({ registration: 'registered', host: { provider: 'ua-pro' } })
  assert.match(saved, /记录已写入宿主/)
  assert.match(saved, /仍需“同步并返回 Magpie”/)
  assert.doesNotMatch(saved, /已经可见|供应商已显示/)
})
