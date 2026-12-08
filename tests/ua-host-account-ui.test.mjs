import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { hostAccountStatus, hostAccountView, hostAccountSummary } from '../ui/pro.js'

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8')

const hostState = {
  connections: [{ id: 'conn-1', name: '主连接' }],
  runtime: {
    mode: 'host',
    storagePath: 'C:/isolated/magpie/ua-pro.json',
    hostAccounts: [
      { account: 'ua-pro#one', name: '已关联账号', status: 'mapped', connectionId: 'conn-1', fingerprint: 'a'.repeat(64), removable: false },
      { account: 'ua-pro#lost', name: '失效账号', status: 'unresolved', message: '宿主账号缺少可用的连接配置', fingerprint: 'b'.repeat(64), removable: true },
    ],
  },
}

test('overview summary counts host accounts and WebUI connections separately', () => {
  const summary = hostAccountSummary(hostState)
  assert.equal(summary.known, true)
  assert.equal(summary.hostAccounts, 2)
  assert.equal(summary.webuiConnections, 1)
  assert.equal(summary.mapped, 1)
  assert.equal(summary.attention.length, 1)
  assert.deepEqual(summary.attention.map(item => item.name), ['失效账号'])
  assert.match(summary.text, /宿主已保存账号 2 个/)
  assert.match(summary.text, /WebUI 连接 1 个/)
  assert.match(summary.text, /未关联或失效 1 个/)
})

test('a mapped host account shows its WebUI connection name without exposing credentials', () => {
  const entry = hostState.runtime.hostAccounts[0]
  const view = hostAccountView(hostState, entry)
  assert.equal(hostAccountStatus(entry), 'mapped')
  assert.equal(view.status, 'mapped')
  assert.equal(view.label, '已关联')
  assert.match(view.detail, /主连接/)
  assert.equal(view.removable, false)
  const presentation = JSON.stringify(view)
  assert.equal(presentation.includes(entry.fingerprint), false)
  assert.equal(/key|cookie|rawAuth/i.test(presentation), false)
})

test('unresolved and removable accounts are the only rows offering an explicit removal', () => {
  const lost = hostAccountView(hostState, hostState.runtime.hostAccounts[1])
  assert.equal(lost.status, 'unresolved')
  assert.equal(lost.label, '未关联')
  assert.equal(lost.removable, true)

  const mapped = hostAccountView(hostState, { ...hostState.runtime.hostAccounts[0], removable: true })
  assert.equal(mapped.removable, false)

  const noFingerprint = hostAccountView(hostState, { ...hostState.runtime.hostAccounts[1], fingerprint: '' })
  assert.equal(noFingerprint.removable, false)
})

test('unknown or stale account markers are never presented as available connections', () => {
  const unknown = hostAccountView(hostState, { account: 'ua-pro#unknown', name: '未知账号', status: 'stale' })
  assert.equal(unknown.status, 'unknown')
  assert.equal(unknown.label, '状态未知')
  assert.equal(unknown.removable, false)
  assert.match(unknown.detail, /不会当作可用连接/)

  const staleMapped = hostAccountView(hostState, {
    account: 'ua-pro#gone', name: '失效映射', status: 'mapped', connectionId: 'missing',
    fingerprint: 'c'.repeat(64), removable: true,
  })
  assert.notEqual(staleMapped.status, 'mapped')
  assert.notEqual(staleMapped.label, '已关联')
  assert.equal(staleMapped.removable, false)

  const summary = hostAccountSummary({ runtime: { mode: 'host', hostAccounts: [{ account: 'ua-pro#unknown', name: '未知账号', status: 'stale' }] }, connections: [{ id: 'conn-1', name: '主连接' }] })
  assert.equal(summary.mapped, 0)
  assert.equal(summary.attention.length, 1)
})

test('missing host account data reports an unknown count instead of inventing zero', () => {
  const summary = hostAccountSummary({ runtime: { mode: 'host' }, connections: null })
  assert.equal(summary.known, false)
  assert.equal(summary.hostAccounts, 0)
  assert.equal(summary.webuiConnections, 0)
  assert.match(summary.text, /未知/)
})

test('overview page adds a host-only account mapping panel after the existing connection panel', async () => {
  const html = await read('ui/pro.html')
  const connectionsAt = html.indexOf('id="overview-connections"')
  const accountsAt = html.indexOf('id="overview-host-accounts"')
  assert.ok(connectionsAt > -1)
  assert.ok(accountsAt > connectionsAt)
  assert.match(html.slice(accountsAt, accountsAt + 400), /panel/)
  assert.match(html, /宿主账号与连接对应关系/)
  assert.match(html, /id="overview-host-account-summary"/)
  assert.match(html, /id="overview-host-account-list"/)

  const js = await read('ui/pro.js')
  assert.match(js, /overview-host-accounts/)
  assert.match(js, /panel\.hidden = state\.runtime\?\.mode !== 'host'/)
  assert.match(js, /state\.runtime\.hostAccounts\.map/)
  assert.match(js, /移除失效宿主账号/)
  assert.ok(js.includes('仅移除这个失效宿主登录引用，不删除站点账号、模板或其他连接。确认继续吗？'))
  assert.match(js, /run\('host-accounts\/remove',\s*\{\s*account:\s*entry\.account,\s*expectedFingerprint:\s*entry\.fingerprint,\s*confirmRemoval:\s*true\s*\}\)/)
})

test('settings shows the actual storage path and keeps upgrade wording', async () => {
  const html = await read('ui/pro.html')
  assert.match(html, /id="pro-storage-path"/)
  assert.match(html, /持久目录在升级或重装后保留/)
  const js = await read('ui/pro.js')
  assert.match(js, /state\.runtime\?\.storagePath/)
  assert.match(js, /pro-storage-path/)
})

test('connection deletion confirmation mentions deregistering the host reference', async () => {
  const js = await read('ui/pro.js')
  assert.match(js, /注销它在宿主中的账号引用/)
  assert.doesNotMatch(js, /删除这个连接？不会删除模板或站点账号。/)
})