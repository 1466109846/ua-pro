import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import {
  connectionAccountValues,
  connectionAccountErrors,
  operationFieldTarget,
} from '../ui/pro.js'
import { accountValues, accountPayload, accountFieldErrors, normalizedAccountDraft, accountDraftDirty, effectiveCheckinProtocol, checkinProtocolHint } from '../ui/accounts.js'

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8')
const MODEL_KEY = 'sk-model-key-must-not-copy-fixture'

test('connectionAccountValues prefills name and shared site root without copying the model key', () => {
  const values = connectionAccountValues({
    name: '  主连接  ',
    baseURL: 'https://relay.example.invalid/deployment/v1',
    models: ['gpt-fixture'],
    auth: { source: 'stored', mode: 'api-key', key: MODEL_KEY },
  })
  assert.equal(values.name, '主连接')
  assert.equal(values.siteUrl, 'https://relay.example.invalid/deployment')
  assert.equal(values.siteValid, true)
  assert.equal(values.siteType, 'newapi')
  assert.equal(values.authMode, 'cookie')
  assert.equal(values.accessToken, '')
  assert.equal(values.cookie, '')
  assert.equal(values.password, '')
  assert.equal(values.enabled, true)
  assert.equal(values.checkinEnabled, true)
  assert.equal(values.scheduleEnabled, false)
  assert.equal(values.quotaPerUnit, 500000)
  assert.equal(values.unit, 'USD')
  assert.ok(!JSON.stringify(values).includes(MODEL_KEY), 'model auth key must never enter the account draft')

  const fallback = connectionAccountValues({ name: '', baseURL: 'https://api.example.invalid/v1beta' })
  assert.equal(fallback.name, 'api.example.invalid')
  assert.equal(fallback.siteUrl, 'https://api.example.invalid')
  assert.equal(connectionAccountValues({ name: 'x'.repeat(130), baseURL: 'https://api.example.invalid/v1' }).name.length, 100)
})

test('connectionAccountValues keeps the auto check-in protocol and still allows a token-only AnyRouter account', () => {
  const anyrouter = connectionAccountValues({ name: 'AnyRouter', baseURL: 'https://anyrouter.top/v1' })
  assert.equal(anyrouter.siteType, 'newapi')
  assert.equal(anyrouter.checkinProtocol, 'auto')
  assert.equal(effectiveCheckinProtocol(anyrouter.siteType, anyrouter.checkinProtocol, anyrouter.siteUrl), 'anyrouter')

  const relay = connectionAccountValues({ name: '中继', baseURL: 'https://relay.example.invalid/v1' })
  assert.equal(effectiveCheckinProtocol(relay.siteType, relay.checkinProtocol, relay.siteUrl), 'checkin')

  const { account } = accountPayload({ ...anyrouter, userId: '42', authMode: 'token', accessToken: 'readonly-pat' })
  assert.equal(account.checkinProtocol, 'auto')
  assert.equal(account.accessToken, 'readonly-pat')
  assert.equal(account.cookie, '')
  assert.match(checkinProtocolHint({ ...anyrouter, authMode: 'token' }), /nap_/)
  assert.match(checkinProtocolHint({ ...anyrouter, authMode: 'token' }), /系统访问令牌/)

  const agent = accountPayload({ ...anyrouter, siteType: 'agentrouter', username: 'alice', password: 'secret' }).account
  assert.equal('checkinProtocol' in agent, false, 'AgentRouter ignores the NewAPI protocol choice')
})

test('connectionAccountValues rejects unsafe links and keeps loopback HTTP available', () => {
  for (const baseURL of [
    '',
    'not a url',
    'ftp://example.invalid/v1',
    'https://user:secret@example.invalid/v1',
    'https://example.invalid/v1?query=1',
    'https://example.invalid/v1#fragment',
    'http://remote.example.invalid/v1',
    'https://example.invalid\\v1',
  ]) {
    const values = connectionAccountValues({ name: '草稿', baseURL })
    assert.equal(values.siteValid, false, baseURL)
    assert.equal(values.siteUrl, '', baseURL)
    assert.equal(values.name, '', baseURL)
  }
  const loopback = connectionAccountValues({ name: '', baseURL: 'http://127.0.0.1:8317/v1' })
  assert.equal(loopback.siteValid, true)
  assert.equal(loopback.siteUrl, 'http://127.0.0.1:8317')
  assert.equal(loopback.name, '127.0.0.1')
})

test('connectionAccountErrors mirrors accountFieldErrors and requires the selected NewAPI credential', () => {
  const valid = connectionAccountValues({ name: '主连接', baseURL: 'https://relay.example.invalid/v1' })

  assert.deepEqual(connectionAccountErrors({ ...valid, userId: '', authMode: 'cookie', cookie: '' }), {
    userId: '请填写正整数用户 ID',
    cookie: '请填写此站点账号的登录 Cookie',
  })
  assert.deepEqual(connectionAccountErrors({ ...valid, userId: '7', authMode: 'token', accessToken: '' }), {
    accessToken: '请填写此站点账号的系统访问令牌',
  })
  assert.deepEqual(connectionAccountErrors({ ...valid, userId: '7', authMode: 'cookie', cookie: 'session=example' }), {})

  const shared = { ...valid, name: '', userId: '', authMode: 'cookie', cookie: 'session=example' }
  assert.deepEqual(connectionAccountErrors(shared), accountFieldErrors(shared))

  const agent = { ...valid, siteType: 'agentrouter', userId: '', username: '', password: '', cookie: '', accessToken: '' }
  assert.deepEqual(connectionAccountErrors(agent), {
    username: '请填写 AgentRouter 登录用户名',
    password: '请填写登录密码；已保存的密码可留空保留',
  })
  const agentPasswordOnly = { ...agent, username: 'agent-user', password: 'agent-login-password' }
  assert.deepEqual(connectionAccountErrors(agentPasswordOnly), {}, 'AgentRouter password-only login must not require a cookie or PAT')
})

test('the optional account entry and its dialog are outside every form and closed by default', async () => {
  const html = await read('ui/pro.html')
  const accountField = html.indexOf('id="conn-site-account-field"')
  const buttonAt = html.indexOf('id="conn-account-open"')
  assert.ok(accountField >= 0, 'connection account field is present')
  assert.ok(buttonAt > accountField && buttonAt - accountField < 800, 'optional button sits under conn-site-account')
  assert.match(html.slice(accountField, buttonAt + 500), /<button id="conn-account-open" type="button"[^>]*>在此添加 Cookie \/ 令牌（可选）<\/button>/)

  const dialogAt = html.indexOf('<dialog id="conn-account-dialog"')
  assert.ok(dialogAt >= 0)
  const beforeDialog = html.slice(0, dialogAt)
  assert.equal((beforeDialog.match(/<form\b/g) ?? []).length, (beforeDialog.match(/<\/form>/g) ?? []).length, 'dialog is outside all forms')
  assert.doesNotMatch(html.slice(dialogAt, html.indexOf('>', dialogAt) + 1), /\bopen\b/)

  const closing = html.indexOf('</dialog>', dialogAt)
  const dialog = html.slice(dialogAt, closing + 9)
  assert.match(dialog, /<form id="conn-account-form"[\s\S]*<\/form>/)
  assert.equal((dialog.match(/<form\b/g) ?? []).length, 1, 'no nested form')
  assert.doesNotMatch(dialog, /<iframe|method="dialog"/)

  assert.match(dialog, /id="ca-name" maxlength="100"/)
  assert.match(dialog, /id="ca-site"[^>]*readonly/)
  assert.match(dialog, /<select id="ca-site-type">[\s\S]*value="newapi"[\s\S]*value="agentrouter"/)
  assert.match(dialog, /id="ca-user-id"[^>]*inputmode="numeric"/)
  assert.match(dialog, /id="ca-checkin-protocol-field"/)
  assert.match(dialog, /<select id="ca-checkin-protocol">[\s\S]*value="auto"[\s\S]*>自动[\s\S]*value="checkin"[\s\S]*标准 New API[\s\S]*value="sign_in"[\s\S]*AnyRouter/)
  assert.match(dialog, /id="ca-checkin-protocol-hint"/)
  assert.match(dialog, /AnyRouter 官方站点使用 nap_ 访问令牌/)
  assert.match(dialog, /value="sign_in">旧版 AnyRouter Cookie 签到</)
  assert.match(dialog, /含 session 的 Cookie/)
  assert.match(dialog, /<select id="ca-auth-mode">[\s\S]*value="cookie"[\s\S]*value="token"/)
  assert.match(dialog, /id="ca-credential"[^>]*type="password"/)
  assert.match(dialog, /id="ca-agentrouter-fields"[^>]*hidden/)
  assert.match(dialog, /id="ca-username"/)
  assert.match(dialog, /id="ca-password"[^>]*type="password"/)
  assert.match(dialog, /id="conn-account-error"/)
  assert.match(dialog, /<button id="ca-cancel" type="button"/)
  assert.match(dialog, /<button id="ca-save" type="submit"/)
  assert.doesNotMatch(dialog, /schedule-enabled|schedule-time|quota-per-unit/, 'advanced settings stay on the accounts page')
})

test('pro.js imports the shared account helpers locally and accounts.js only auto-mounts its own page', async () => {
  const pro = await read('ui/pro.js')
  const accounts = await read('ui/accounts.js')
  assert.match(pro, /from '\.\/accounts\.js'/)
  assert.doesNotMatch(pro, /from '\.\.\/accounts\.js'/)
  for (const name of ['accountValues', 'accountPayload', 'accountFieldErrors', 'normalizedAccountDraft', 'accountDraftDirty']) {
    assert.ok(pro.includes(name), `${name} is shared from accounts.js`)
  }
  assert.match(accounts, /typeof document !== 'undefined' && document\.getElementById\('account-editor'\)/)
  assert.equal(typeof normalizedAccountDraft, 'function')
  assert.equal(typeof accountDraftDirty, 'function')
  assert.equal(typeof accountValues, 'function')
})

test('inline account form saves, echoes and hides the NewAPI check-in protocol', async () => {
  const js = await read('ui/pro.js')
  const block = js.slice(js.indexOf('function connectionAccountFormValues'), js.indexOf('function editConnection'))
  assert.match(block, /checkinProtocol: normalizeCheckinProtocol\(\$\('ca-checkin-protocol'\)\.value\)/)
  assert.match(block, /\$\('ca-checkin-protocol'\)\.value = values\.checkinProtocol/)
  assert.match(js, /ca-checkin-protocol-field'\)\.hidden = siteType !== 'newapi'/)
  assert.match(js, /\$\('ca-checkin-protocol'\)\.addEventListener\('change'/)
  assert.match(js, /checkinProtocol: 'ca-checkin-protocol'/)
})

test('account creation uses run and requestOperation with accountPayload, never a direct credential POST', async () => {
  const js = await read('ui/pro.js')
  const block = js.slice(js.indexOf('function connectionAccountFormValues'), js.indexOf('function editConnection'))
  assert.ok(block.length > 0)
  assert.match(block, /accountPayload\(values\)/)
  assert.match(block, /run\('connection-accounts\/save'/)
  assert.match(block, /baseURL:/)
  assert.match(block, /clearSecrets/)
  assert.doesNotMatch(js, /requestAccountAction/)
  assert.doesNotMatch(js, /fetch\([^)]*connection-accounts\/save/)
  assert.doesNotMatch(js, /localStorage|sessionStorage/)
  assert.doesNotMatch(js, /console\.(?:log|info|debug)/)
  assert.match(js, /const done = pending\.complete/, 'Unknown outcomes must reuse the original completion callback')
  assert.ok(js.indexOf('await refresh()') < js.indexOf('if (complete) await complete(result.data)'), 'complete runs after state refresh')
})

test('successful account creation refreshes, selects the new id and keeps the connection draft unsaved', async () => {
  const js = await read('ui/pro.js')
  const block = js.slice(js.indexOf('function connectionAccountFormValues'), js.indexOf('function editConnection'))
  assert.match(block, /renderConnectionAccountOptions\(savedAccountId\)/)
  assert.match(block, /conn-site-account'\)\.value = savedAccountId/)
  assert.match(block, /dirtyConnection = true/)
  assert.match(block, /账号已保存并选入连接草稿；点击“保存连接”或“同步到宿主”完成绑定。/)
  assert.doesNotMatch(block, /editConnection\(/, 'success must not refill or save the whole connection')
})

test('cancel and Escape share a dirty guard, clear inline credentials and include inline dirt in isDirty', async () => {
  const js = await read('ui/pro.js')
  const block = js.slice(js.indexOf('function connectionAccountFormValues'), js.indexOf('function editConnection'))
  assert.match(js, /function isDirty\(\) \{ return dirtyTemplate \|\| dirtyConnection \|\| dirtyTestSample \|\| dirtyConnectionAccount \}/)
  assert.match(block, /accountDraftDirty\(connectionAccountBaseline, normalizedAccountDraft\(connectionAccountFormValues\(\)\)\)/)
  assert.match(block, /addEventListener\('cancel'/)
  assert.match(block, /event\.preventDefault\(\)/)
  assert.match(block, /window\.confirm\(/)
  assert.match(block, /ca-credential'\)\.value = ''/)
  assert.match(block, /ca-password'\)\.value = ''/)
  assert.match(block, /dirtyConnectionAccount = false/)
  assert.doesNotMatch(block, /localStorage|sessionStorage/)
})

test('account creation preserves an unsaved custom initial binding and never rewrites other draft fields', async () => {
  const js = await read('ui/pro.js')
  const block = js.slice(js.indexOf('function connectionAccountFormValues'), js.indexOf('function editConnection'))
  const captureAt = block.indexOf('const binding = rememberConnectionBinding()')
  const runAt = block.indexOf("run('connection-accounts/save'")
  assert.ok(captureAt >= 0 && captureAt < runAt, 'binding is captured before the save request')
  assert.match(block, /restoreConnectionBinding\(binding\)/)
  for (const id of ['conn-name', 'conn-base', 'conn-key', 'conn-value', 'conn-protocol', 'conn-models', 'conn-model-protocols']) {
    assert.doesNotMatch(block, new RegExp(`\\$\\('${id}'\\)\\.value\\s*=`), `${id} draft must not be rewritten`)
  }
})

test('the inline form keeps enabled, check-in, schedule and quota defaults without copying the schedule form', async () => {
  const js = await read('ui/pro.js')
  const block = js.slice(js.indexOf('function connectionAccountFormValues'), js.indexOf('function editConnection'))
  assert.match(block, /enabled: true/)
  assert.match(block, /checkinEnabled: true/)
  assert.match(block, /scheduleEnabled: false/)
  assert.match(block, /const base = accountValues\(\{ siteType, sub2apiTemplate \}\)/)
  const newapi = accountValues({ siteType: 'newapi' })
  assert.equal(newapi.quotaPerUnit, 500000)
  assert.equal(newapi.unit, 'USD')
  assert.match(block, /ca-agentrouter-fields'\)\.hidden = !agent/)
})

test('backend account field errors map directly to the inline dialog controls', async () => {
  const js = await read('ui/pro.js')
  assert.match(js, /'connection-accounts\/save': 'conn-account-error'/)
  assert.equal(operationFieldTarget('connection-accounts/save', { cookie: '' }), 'ca-credential')
  assert.equal(operationFieldTarget('connection-accounts/save', { accessToken: '' }), 'ca-credential')
  assert.equal(operationFieldTarget('connection-accounts/save', { userId: '' }), 'ca-user-id')
  assert.equal(operationFieldTarget('connection-accounts/save', { username: '' }), 'ca-username')
  assert.equal(operationFieldTarget('connection-accounts/save', { password: '' }), 'ca-password')
})

test('switching credential mode or site type clears fields so a Cookie is never reused as a PAT', async () => {
  const js = await read('ui/pro.js')
  const block = js.slice(js.indexOf('function connectionAccountFormValues'), js.indexOf('function editConnection'))
  assert.match(block, /\$\('ca-auth-mode'\)\.addEventListener\('change', \(\) => \{[\s\S]*?\$\('ca-credential'\)\.value = ''/)
  assert.match(block, /\$\('ca-site-type'\)\.addEventListener\('change', \(\) => \{[\s\S]*?switchAccountSiteType\([\s\S]*?fillConnectionAccountForm\(values\)/)
  assert.match(block, /function fillConnectionAccountForm\(values\)[\s\S]*?clearConnectionAccountSecrets\(\)/)
  assert.doesNotMatch(js, /JSON\.stringify\(connectionAccountFormValues/)
  const connectionInput = js.slice(js.indexOf("$('connection-form').addEventListener('input'"), js.indexOf("$('conn-auth-mode')"))
  assert.doesNotMatch(connectionInput, /ca-credential|ca-username|ca-password/)
})

test('an unknown account save stays open with a safe operation id and an inline recover action', async () => {
  const html = await read('ui/pro.html')
  const js = await read('ui/pro.js')
  assert.match(html, /<button id="ca-recover" type="button"[^>]*hidden>查询账号保存结果<\/button>/)
  assert.match(js, /element\.id === 'pro-recover' \|\| element\.id === 'test-cancel' \|\| element\.id === 'ca-recover'/)
  const block = js.slice(js.indexOf('function queryConnectionAccountResult'), js.indexOf('function editConnection'))
  assert.match(block, /\$\('ca-recover'\)\.addEventListener\('click'/)
  assert.match(block, /await recover\(\)/)
  assert.match(block, /pending\?\.action === 'connection-accounts\/save'/)
  assert.match(block, /\$\('ca-recover'\)\.hidden = false/)
  assert.match(block, /原操作标识：\$\{pending\.id\}/)
  const unknown = block.slice(block.indexOf("pending?.action === 'connection-accounts/save'"), block.indexOf('} catch (error)', block.indexOf("pending?.action === 'connection-accounts/save'")))
  assert.doesNotMatch(unknown, /closeConnectionAccountDialog|\.close\(\)/, 'unknown result must not close the dialog')
})