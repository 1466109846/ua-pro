import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { createUAStore } from '../src/ua-store.mjs'
import { createAccountManager } from '../src/accounts.mjs'

const workspace = fileURLToPath(new URL('../', import.meta.url))
const root = process.argv[4] ? resolve(process.argv[4]) : workspace
const host = process.argv[2]
const bun = process.argv[3]
if (!host || !bun) throw new Error('Usage: node scripts/ua-host-smoke.mjs <host.js> <bun.exe> [plugin directory]')
const scratch = join(workspace, 'runtime', 'scratch')
await mkdir(scratch, { recursive: true })
const home = await mkdtemp(join(scratch, 'ua-host-'))
let child, server, lines
const pending = new Map()
let sequence = 0
let stderr = ''
const requests = []
let cookieChecked = false
let loginChecked = false
const read = async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); return Buffer.concat(chunks).toString('utf8') }

function rpc(method, params = {}) {
  const id = ++sequence
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`RPC ${method} timeout; ${stderr.slice(-1000)}`)) }, 15000)
    pending.set(id, { resolve, reject, timer, chunks: [], status: null, headers: null })
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
  })
}
try {
  const authPath = join(home, 'plugin-auth.json')
  const modelsPath = join(home, 'models.json')
  await writeFile(modelsPath, '{}')
  server = createServer(async (req, res) => {
    const body = await read(req)
    requests.push({ path: req.url, headers: req.headers, body })
    res.setHeader('content-type', 'application/json')
    if (req.url === '/api/usage/token/') return res.end(JSON.stringify({ code: true, data: { object: 'token_usage', total_granted: 5000000, total_used: 500000, total_available: 4500000, unlimited_quota: false, expires_at: 0 } }))
    if (req.url === '/api/status') return res.end('{"success":true,"data":{"quota_per_unit":500000,"checkin_enabled":true,"turnstile_check":false}}')
    if (req.url === '/api/user/self') {
      const cookie = req.headers.cookie ?? ''
      const id = cookie.includes('agent-session-fixture') ? 2 : 1
      return res.end(JSON.stringify({ success: true, data: { id, quota: id === 2 ? 7500000 : 4500000, used_quota: 500000, request_count: 1 } }))
    }
    if (req.url?.startsWith('/api/user/checkin?month=')) return res.end(JSON.stringify({ success: true, data: { enabled: true, stats: { checked_in_today: cookieChecked, records: cookieChecked ? [{ checkin_date: new Date().toISOString().slice(0, 10), quota_awarded: 250000 }] : [] } } }))
    if (req.url === '/api/user/checkin' && req.method === 'POST') { cookieChecked = true; return res.end(JSON.stringify({ success: true, data: { checkin_date: new Date().toISOString().slice(0, 10), quota_awarded: 250000 } })) }
    if (req.url === '/api/user/login' && req.method === 'POST') {
      assert.deepEqual(JSON.parse(body), { username: 'agent-fixture-user', password: 'agent-fixture-password' })
      assert.equal(req.headers.authorization, undefined)
      assert.equal(req.headers.cookie, undefined)
      res.setHeader('set-cookie', 'session=agent-session-fixture; Path=/; HttpOnly')
      const checked_in = !loginChecked
      loginChecked = true
      return res.end(JSON.stringify({ success: true, data: { id: 2, username: 'agent-fixture-user', quota: 7500000, used_quota: 500000, checked_in } }))
    }
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: ['claude-test','gpt-test','gemini-test','chat-test'].map(id => ({ id })) }))
    if (req.url === '/v1/messages/count_tokens') return res.end('{"input_tokens":5}')
    if (req.url === '/v1/messages') {
      const parsed = JSON.parse(body)
      if (parsed.model === 'gpt-6-astra-cc-format' && !parsed.prompt_cache_key) {
        res.statusCode = 400
        return res.end('{"error":{"message":"prompt_cache_key is required"}}')
      }
      res.setHeader('content-type', 'text/event-stream')
      return res.end('event: message_start\ndata: {"type":"message_start","message":{"id":"fixture","usage":{"input_tokens":1}}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n')
    }
    if (req.url === '/v1/responses') return res.end('{"id":"response-fixture","output":[],"usage":{"input_tokens":1}}')
    if (req.url === '/v1/chat/completions') return res.end('{"choices":[{"message":{"content":"OK"}}]}')
    if (req.url?.startsWith('/v1beta/models/gemini-test:generateContent')) return res.end('{"candidates":[{"content":{"parts":[{"text":"OK"}]}}]}')
    res.statusCode = 404
    res.end('{"error":"unknown fixture route"}')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const uaStore = createUAStore(join(home, 'ua-pro.json'))
  await uaStore.initialize()
  const accounts = createAccountManager({ path: join(home, 'accounts.json') })
  const cookieAccount = await accounts.save({ name: 'New API fixture', siteUrl: base, userId: '1', authMode: 'cookie', cookie: 'session=cookie-fixture', schedule: { enabled: true, time: '23:59', timeZone: 'UTC' } })
  const agentAccount = await accounts.save({ name: 'AgentRouter fixture', siteType: 'agentrouter', siteUrl: base, userId: '2', authMode: 'cookie', username: 'agent-fixture-user', password: 'agent-fixture-password' })
  const storedPool = await uaStore.saveConnection({ connection: { name: 'Stored pool', baseURL: base, protocol: 'responses', models: ['gpt-stored'], auth: { source: 'stored', mode: 'bearer', key: 'stored-pool-key' }, newApiAccountId: cookieAccount.id } })
  await uaStore.saveConnection({ connection: { name: 'Independent site', baseURL: base, siteId: 'fixture', independent: true, protocol: 'anthropic', models: ['claude-site'], auth: { source: 'stored', mode: 'api-key', key: 'stored-site-key' }, newApiAccountId: agentAccount.id } })
  const env = { ...process.env }
  for (const name of Object.keys(env)) if (/^(ANTHROPIC|CLAUDE|CODEX|OPENAI|MAGPIE|XDG|UA_PRO)_|^(NODE_OPTIONS|BUN_OPTIONS|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)$/i.test(name)) delete env[name]
  Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TMP: home, TEMP: home, TMPDIR: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, UA_PRO_FILE: join(home, 'ua-pro.json'), MAGPIE_CLAUDE_PROFILE_FILE: join(home, 'profile.json'), BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(home, 'bun-cache') })
  child = spawn(bun, [resolve(host)], { cwd: home, env, stdio: ['pipe','pipe','pipe'], windowsHide: true })
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-16000) })
  const rejectAll = error => { for (const task of pending.values()) { clearTimeout(task.timer); task.reject(error) } pending.clear() }
  child.on('error', rejectAll)
  child.on('exit', () => rejectAll(new Error('Host stopped: ' + stderr.slice(-1000))))
  lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    let frame
    try { frame = JSON.parse(line) } catch { rejectAll(new Error('Invalid host RPC output')); return }
    const task = pending.get(frame.id)
    if (!task) return
    if (frame.event === 'head') { task.status = frame.status; task.headers = frame.headers; return }
    if (frame.event === 'chunk') { task.chunks.push(Buffer.from(frame.data, 'base64')); return }
    if (!frame.error && !Object.hasOwn(frame, 'result')) return
    clearTimeout(task.timer)
    pending.delete(frame.id)
    if (frame.error) task.reject(new Error(frame.error.message))
    else task.resolve(task.status === null ? frame.result : { status: task.status, headers: task.headers, body: Buffer.concat(task.chunks).toString('utf8') })
  })
  const init = await rpc('init', { authPath, modelsDevPath: modelsPath, directory: home, config: {}, prefer: {}, options: {}, plugins: [{ spec: 'ua-pro-test', target: root, options: { uaFile: join(home, 'ua-pro.json'), profileFile: join(home, 'profile.json') } }] })
  assert.deepEqual([...init.plugins[0].provides].sort(), ['ua-pro', 'ua-pro-fixture'])
  assert.equal(init.plugins[0].error, undefined)
  console.log('PASS the real host registers only UA PRO and the configured independent site')
  await rpc('apiKey', { provider: 'ua-pro', method: 0, key: 'ua-host-fixture-key', inputs: { baseURL: base } })
  const providers = await rpc('providers')
  assert.deepEqual(providers.map(item => item.id).sort(), ['ua-pro', 'ua-pro-fixture'])
  assert.ok(!JSON.stringify(providers).includes('Claude Code Profile'))
  const provider = providers.find(item => item.id === 'ua-pro')
  assert.equal(provider.name, 'UA PRO')
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  assert.equal(provider.icon, manifest.magpie.icon)
  assert.match(provider.icon, /^data:image\/svg\+xml;base64,/)
  assert.equal(providers.find(item => item.id === 'ua-pro-fixture').icon, manifest.magpie.icon)
  console.log('PASS provider and login lists have no retired application; icons belong to UA PRO and its site')
  assert.equal(provider.models.length, 5)
  const npm = { 'claude-test': '@ai-sdk/anthropic', 'gpt-test': '@ai-sdk/openai', 'gemini-test': '@ai-sdk/google', 'chat-test': '@ai-sdk/openai-compatible', 'gpt-stored': '@ai-sdk/openai' }
  for (const model of provider.models) assert.equal(model.npm, npm[model.id])
  const loaded = await rpc('load', { provider: 'ua-pro' })
  assert.equal(loaded.fetch, true)
  assert.equal(loaded.baseURL, base + '/v1')
  console.log('PASS native API-key login discovers all four protocol model routes')
  const cases = [
    ['claude-test', '/v1/messages', { model: 'claude-test', max_tokens: 128, messages: [{ role: 'user', content: 'hello' }], stream: true }],
    ['gpt-test', '/v1/responses', { model: 'gpt-test', input: 'hello' }],
    ['chat-test', '/v1/chat/completions', { model: 'chat-test', messages: [{ role: 'user', content: 'hello' }] }],
    ['gemini-test', '/v1/models/gemini-test:generateContent?key=wrong', { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }],
  ]
  for (const [model, path, body] of cases) {
    const response = await rpc('fetch', { provider: 'ua-pro', model, npm: npm[model], url: base + path, method: 'POST', headers: { 'user-agent': 'magpie/test', 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body)).toString('base64'), session: 'host-real-session', window: 65536 })
    assert.equal(response.status, 200)
    const sent = requests.at(-1)
    if (model === 'claude-test') {
      assert.match(sent.headers['user-agent'], /^claude-cli\/2\.1\.329 /)
      assert.equal(sent.headers['x-api-key'], 'ua-host-fixture-key')
      assert.equal(sent.headers['x-claude-code-session-id'], 'host-real-session')
      assert.deepEqual(JSON.parse(sent.body), body)
      assert.match(response.body, /message_stop/)
    } else if (model === 'gpt-test') {
      assert.match(sent.headers['user-agent'], /^codex_cli_rs\/0\.159\.0/)
      assert.equal(sent.headers.authorization, 'Bearer ua-host-fixture-key')
      assert.ok(sent.headers['x-codex-installation-id'])
    } else if (model === 'gemini-test') {
      assert.equal(sent.path, '/v1beta/models/gemini-test:generateContent')
      assert.equal(sent.headers['x-goog-api-key'], 'ua-host-fixture-key')
    }
    console.log(`PASS ${model}: correct target, account credential and template transformation`)
  }
  const tokenBody = { model: 'claude-test', messages: [] }
  const count = await rpc('fetch', { provider: 'ua-pro', model: 'claude-test', npm: npm['claude-test'], url: base + '/v1/messages/count_tokens', method: 'POST', headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(tokenBody)).toString('base64'), window: 65536 })
  assert.equal(count.status, 200)
  assert.deepEqual(JSON.parse(requests.at(-1).body), tokenBody)
  const state = JSON.parse(await readFile(join(home, 'ua-pro.json'), 'utf8'))
  assert.equal(state.connections.length, 3)
  const native = state.connections.find(connection => connection.auth.source === 'host')
  assert.ok(native)
  assert.equal(native.auth.key, '')
  console.log('PASS count_tokens stays untouched and native key is not duplicated in UA store')
  const savedAuth = JSON.parse(await readFile(authPath, 'utf8'))
  const storedSlot = Object.entries(savedAuth).find(([, auth]) => auth.metadata?.uaConnectionId === storedPool.connection.id)?.[0]
  assert.ok(storedSlot)
  const storedResponse = await rpc('fetch', { provider: 'ua-pro', account: storedSlot, model: 'gpt-stored', npm: '@ai-sdk/openai', url: base + '/v1/responses', method: 'POST', headers: { 'content-type': 'application/json' }, body: Buffer.from('{"model":"gpt-stored","input":"hi"}').toString('base64'), window: 65536 })
  assert.equal(storedResponse.status, 200)
  assert.equal(requests.at(-1).headers.authorization, 'Bearer stored-pool-key')
  const independent = providers.find(item => item.id === 'ua-pro-fixture')
  assert.deepEqual(independent.models.map(model => model.id), ['claude-site'])
  const siteResponse = await rpc('fetch', { provider: 'ua-pro-fixture', model: 'claude-site', npm: '@ai-sdk/anthropic', url: base + '/v1/messages', method: 'POST', headers: { 'content-type': 'application/json' }, body: Buffer.from('{"model":"claude-site","max_tokens":128,"messages":[]}').toString('base64'), window: 65536 })
  assert.equal(siteResponse.status, 200)
  assert.equal(requests.at(-1).headers['x-api-key'], 'stored-site-key')
  console.log('PASS stored pool and independent site accounts register and use their own credentials')
  const keyUsage = await rpc('usage', { provider: 'ua-pro', account: 'ua-pro' })
  assert.equal(keyUsage.balance, '$9.00')
  assert.equal(keyUsage.windows[0].amount, 1)
  assert.equal(keyUsage.windows[0].limit, 10)
  assert.ok(!requests.some(request => request.path === '/api/user/login'))
  const boundUsage = await rpc('usage', { provider: 'ua-pro', account: storedSlot })
  assert.equal(boundUsage.balance, '$9.00')
  const cookieCheckin = await rpc('checkin', { provider: 'ua-pro', account: storedSlot })
  assert.equal(cookieCheckin.outcome, 'claimed')
  assert.equal(cookieCheckin.credit, 0.5)
  assert.equal((await rpc('checkin', { provider: 'ua-pro', account: storedSlot })).outcome, 'done')
  assert.equal(requests.filter(request => request.path === '/api/user/checkin' && request.headers.cookie === 'session=cookie-fixture').length, 1)
  const agentCheckin = await rpc('checkin', { provider: 'ua-pro-fixture' })
  assert.equal(agentCheckin.outcome, 'claimed')
  const agentUsage = await rpc('usage', { provider: 'ua-pro-fixture' })
  assert.equal(agentUsage.balance, '$15.00')
  assert.equal((await rpc('checkin', { provider: 'ua-pro-fixture' })).outcome, 'done')
  assert.equal(requests.filter(request => request.path === '/api/user/login').length, 1)
  assert.ok(requests.filter(request => /^\/v1(?:beta)?\//.test(request.path)).every(request => !request.headers.cookie))
  assert.ok(!JSON.stringify([keyUsage, boundUsage, agentUsage]).includes('fixture-password'))
  console.log('PASS real host retains Key/account balances and invokes Cookie/login checkin once, including with the plugin timer enabled')
  const cookieConfigured = await accounts.get(cookieAccount.id)
  await accounts.save(cookieConfigured, ['cookie', 'accessToken'])
  const afterCredentialLoss = await rpc('usage', { provider: 'ua-pro', account: storedSlot })
  assert.equal(afterCredentialLoss.balance, '$9.00')
  assert.ok(afterCredentialLoss.windows.some(window => window.name.includes('Key')))
  assert.match(afterCredentialLoss.error, /站点账号/)
  assert.equal((await rpc('checkin', { provider: 'ua-pro', account: storedSlot })).outcome, 'failed')
  console.log('PASS a missing checkin credential leaves the existing host Key balance usable and never fakes sign-in success')
  const management = await rpc('authorize', { provider: 'ua-pro', method: 1, inputs: {}, account: 'new', proxy: 'direct' })
  const managementURL = new URL(management.url)
  const managedState = await fetch(new URL('api/pro/state', managementURL)).then(response => response.json())
  const hostCatalog = managedState.modelCatalogs[native.id]
  assert.deepEqual(hostCatalog.models.map(model => model.id), ['claude-test','gpt-test','gemini-test','chat-test'])
  assert.equal(hostCatalog.source, 'host-cache')
  const publicNative = managedState.connections.find(connection => connection.id === native.id)
  const stateBefore = await readFile(join(home, 'ua-pro.json'), 'utf8')
  const modelReply = await fetch(new URL('api/pro/connections/models', managementURL), { method: 'POST', headers: { origin: managementURL.origin, 'content-type': 'application/json' }, body: JSON.stringify({ operationId: 'host-management-models', connection: publicNative, expectedRevision: publicNative.revision, confirmNetwork: true }) })
  const modelResult = await modelReply.json()
  assert.equal(modelReply.status, 200, JSON.stringify(modelResult))
  assert.equal(modelResult.source, 'upstream')
  assert.equal(modelResult.cached, false)
  assert.deepEqual(modelResult.models.map(model => model.id), hostCatalog.models.map(model => model.id))
  assert.equal(await readFile(join(home, 'ua-pro.json'), 'utf8'), stateBefore)
  assert.ok(!JSON.stringify(managedState).includes('ua-host-fixture-key'))
  assert.ok(!JSON.stringify(modelResult).includes('ua-host-fixture-key'))
  const accountPageData = await fetch(new URL('api/accounts', managementURL)).then(response => response.json())
  assert.ok(accountPageData.connections.some(connection => connection.id === storedPool.connection.id))
  assert.ok(!JSON.stringify(accountPageData).includes('stored-pool-key'))
  const keyReply = await fetch(new URL('api/accounts/connection-usage', managementURL), { method: 'POST', headers: { origin: managementURL.origin, 'content-type': 'application/json' }, body: JSON.stringify({ connectionId: storedPool.connection.id, confirmNetwork: true }) })
  assert.equal(keyReply.status, 200)
  assert.equal((await keyReply.json()).usage.balance, '$9.00')
  assert.equal(await readFile(join(home, 'ua-pro.json'), 'utf8'), stateBefore)
  console.log('PASS account-page refresh reads the existing stored connection without copying or changing credentials')
  const saveFromManagement = await fetch(new URL('api/pro/connections/save', managementURL), { method: 'POST', headers: { origin: managementURL.origin, 'content-type': 'application/json' }, body: JSON.stringify({ operationId: 'save-new-host-account', connection: { name: 'New web UI connection', baseURL: base, protocol: 'responses', models: ['gpt-after-save'], auth: { source: 'stored', mode: 'api-key', key: 'web-ui-key-fixture' } } }) })
  assert.equal(saveFromManagement.status, 200)
  const savedFromManagement = await saveFromManagement.json()
  assert.equal(savedFromManagement.registration, 'registered')
  const updatedAuths = JSON.parse(await readFile(authPath, 'utf8'))
  const newSlot = Object.entries(updatedAuths).find(([, auth]) => auth.metadata?.uaConnectionId === savedFromManagement.connection.id)?.[0]
  assert.ok(newSlot, 'saving through web UI must create a real host account')
  const refreshedProviders = await rpc('providers')
  assert.ok(refreshedProviders.find(provider => provider.id === 'ua-pro').models.some(model => model.id === 'gpt-after-save'))
  const newConnectionResponse = await rpc('fetch', { provider: 'ua-pro', account: newSlot, model: 'gpt-after-save', npm: '@ai-sdk/openai', url: base + '/v1/responses', method: 'POST', headers: { 'content-type': 'application/json' }, body: Buffer.from('{"model":"gpt-after-save","input":"fixture"}').toString('base64'), window: 65536 })
  assert.equal(newConnectionResponse.status, 200)
  assert.equal(requests.at(-1).headers.authorization, 'Bearer web-ui-key-fixture')
  console.log('PASS web UI save registers a host account, exposes its model, and executes through that saved account')
  const cacheTemplate = structuredClone(managedState.templates.find(item => item.id === 'builtin.claude-code'))
  cacheTemplate.id = 'custom.cc-message-cache'
  cacheTemplate.kind = 'custom'
  cacheTemplate.name = 'Messages cache fixture'
  cacheTemplate.headers = [...cacheTemplate.headers, { name: 'x-ua-pro-acceptance', action: 'set-if-missing', value: 'selected-web-revision-1' }]
  cacheTemplate.body.promptCacheKey = 'session'
  cacheTemplate.body.claudeCompatibility = 'off'
  const cacheTemplateReply = await fetch(new URL('api/pro/templates/save', managementURL), { method: 'POST', headers: { origin: managementURL.origin, 'content-type': 'application/json' }, body: JSON.stringify({ operationId: 'host-cache-template', template: cacheTemplate }) })
  assert.equal(cacheTemplateReply.status, 200)
  const cachedTemplate = (await cacheTemplateReply.json()).template
  const cacheConnectionReply = await fetch(new URL('api/pro/connections/save', managementURL), { method: 'POST', headers: { origin: managementURL.origin, 'content-type': 'application/json' }, body: JSON.stringify({ operationId: 'host-cache-connection', connection: { name: 'CC-format fixture', baseURL: base, protocol: 'auto', models: ['gpt-6-astra-cc-format'], auth: { source: 'stored', mode: 'api-key', key: 'cc-cache-fixture-key' }, binding: { mode: 'template', id: cachedTemplate.id, revision: cachedTemplate.revision } } }) })
  assert.equal(cacheConnectionReply.status, 200)
  const cacheConnection = (await cacheConnectionReply.json()).connection
  const cacheAuths = JSON.parse(await readFile(authPath, 'utf8'))
  const cacheSlot = Object.entries(cacheAuths).find(([, auth]) => auth.metadata?.uaConnectionId === cacheConnection.id)?.[0]
  assert.ok(cacheSlot)
  const cacheProvider = (await rpc('providers')).find(provider => provider.id === 'ua-pro')
  assert.equal(cacheProvider.models.find(model => model.id === 'gpt-6-astra-cc-format').npm, '@ai-sdk/anthropic')
  const cacheRequest = async session => {
    const response = await rpc('fetch', { provider: 'ua-pro', account: cacheSlot, model: 'gpt-6-astra-cc-format', npm: '@ai-sdk/anthropic', url: base + '/v1/messages', method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'claude-cli/2.1.322 (external, cli)' }, body: Buffer.from('{"model":"gpt-6-astra-cc-format","max_tokens":64,"messages":[{"role":"user","content":"fixture"}]}').toString('base64'), session, window: 65536 })
    assert.equal(response.status, 200)
    assert.equal(requests.at(-1).path, '/v1/messages')
    return JSON.parse(requests.at(-1).body).prompt_cache_key
  }
  const firstCacheKey = await cacheRequest('host-cache-conversation-one')
  assert.match(firstCacheKey, /^[a-f0-9]{64}$/)
  assert.equal(await cacheRequest('host-cache-conversation-one'), firstCacheKey)
  assert.notEqual(await cacheRequest('host-cache-conversation-two'), firstCacheKey)
  console.log('PASS CC-format model uses Messages and the real host receives a per-conversation body prompt_cache_key')
  // The template was saved through the Web UI API after this host started. Drive the
  // same prompt / apiKey RPC pair as the native login, then inspect the wire request.
  for (const providerId of ['ua-pro', 'ua-pro-fixture']) {
    const method = 0
    const address = (await rpc('prompt', { provider: providerId, method, inputs: {} })).prompt
    assert.equal(address?.key, 'baseURL')
    const inputs = { [address.key]: base }
    const key = `test-native-template-${providerId}`
    const credential = (await rpc('prompt', { provider: providerId, method, inputs })).prompt
    assert.equal(credential?.key, 'upstreamKey', 'native login asks for its credential after the address')
    assert.equal(credential.type, 'password', 'the host must mask the key input')
    inputs[credential.key] = key
    const select = (await rpc('prompt', { provider: providerId, method, inputs })).prompt
    assert.equal(select?.type, 'select', `${providerId}: native login must offer saved templates after the key`)
    const option = select.options.find(item => item.label.includes(cachedTemplate.name))
    assert.ok(option, 'the new Web UI revision appears without restarting the host')
    inputs[select.key] = option.value
    assert.equal((await rpc('prompt', { provider: providerId, method, inputs })).prompt, null)
    const login = await rpc('apiKey', { provider: providerId, method, inputs, account: 'new', proxy: 'direct' })
    assert.ok(login.ok, 'native login accepted')
    const saved = JSON.parse(await readFile(authPath, 'utf8'))[login.account]
    assert.equal(saved.key, key)
    assert.ok(!JSON.stringify(saved.metadata).includes(key), 'the credential must not be copied to metadata')
    const model = 'claude-test'
    const response = await rpc('fetch', { provider: providerId, account: login.account, model, npm: '@ai-sdk/anthropic', url: base + '/v1/messages', method: 'POST', headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ model, messages: [], max_tokens: 32 })).toString('base64'), session: 'template-smoke', window: 65536 })
    assert.equal(response.status, 200)
    assert.equal(requests.at(-1).headers['x-ua-pro-acceptance'], 'selected-web-revision-1')
    assert.equal(requests.at(-1).headers['x-api-key'], key)
    assert.ok(!(await readFile(uaStore.path, 'utf8')).includes(key))
  }
  console.log('PASS native login in both providers offers the newly saved Web UI template and forwards its exact header with each account key')
  await fetch(new URL('api/cancel', managementURL), { method: 'POST', headers: { origin: managementURL.origin, 'content-type': 'application/json' }, body: '{}' })
  console.log('PASS management opened inside Bun shares host-discovered models and live refresh credentials')
} finally {
  for (const task of pending.values()) clearTimeout(task.timer)
  lines?.close()
  if (child && child.exitCode === null) {
    const exited = new Promise(resolve => child.once('exit', resolve))
    child.kill()
    await Promise.race([exited, new Promise(resolve => { const timer = setTimeout(resolve, 3000); timer.unref() })])
    child.stdout?.destroy(); child.stderr?.destroy()
  }
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
  await rm(home, { recursive: true, force: true })
}
