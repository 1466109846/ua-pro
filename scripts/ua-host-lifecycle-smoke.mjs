import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, cp, readFile, writeFile, readdir, lstat, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'

const workspace = fileURLToPath(new URL('../', import.meta.url))
const pluginRoot = process.argv[4] ? resolve(process.argv[4]) : workspace
const hostPath = resolve(process.argv[2] ?? 'D:/TEST/magpie-main/internal/plugin/host.js')
const bun = resolve(process.argv[3] ?? 'D:/Program/node/node_global/node_modules/bun/bin/bun.exe')
const scratch = join(workspace, 'runtime', 'scratch')
await mkdir(scratch, { recursive: true })
const task = await mkdtemp(join(scratch, 'ua-host-lifecycle-'))
const settings = join(task, 'settings')
await mkdir(settings)
const authPath = join(settings, 'plugin-auth.json')
const modelsDevPath = join(settings, 'models.json')
await writeFile(modelsDevPath, '{}')
const durable = join(settings, 'ua-pro', 'ua-pro.json')
const requests = [], authEvents = []
let streamStarted
const activeStream = new Promise(resolve => { streamStarted = resolve })
let child, lines, stderr = '', sequence = 0
const pending = new Map()
const server = createServer(async (request, response) => {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const body = Buffer.concat(chunks).toString('utf8')
  requests.push({ path: request.url, method: request.method, headers: request.headers, body })
  response.setHeader('content-type', 'application/json')
  if (request.url === '/api/usage/token/') {
    response.setHeader('content-type', 'text/html')
    return response.end('<!doctype html><title>Unsupported token endpoint fixture</title>')
  }
  if (request.url === '/api/status') return response.end('{"success":true,"data":{"quota_per_unit":500000,"checkin_enabled":false}}')
  if (request.url === '/api/user/self') {
    assert.equal(request.headers.cookie, 'session=lifecycle-fixture')
    assert.equal(request.headers['new-api-user'], '7')
    assert.equal(request.headers.authorization, undefined)
    return response.end('{"success":true,"data":{"id":7,"quota":4125000,"used_quota":875000,"request_count":2}}')
  }
  if (request.url === '/v1/models') return response.end('{"data":[{"id":"gpt-lifecycle-fixture"}]}')
  if (request.url === '/v1/responses') {
    assert.equal(request.headers.cookie, undefined)
    if (JSON.parse(body).stream === true) {
      assert.equal(request.headers.authorization, 'Bearer sk-native-lifecycle-fixture')
      response.setHeader('content-type', 'text/event-stream')
      response.write('data: before-save\n\n')
      streamStarted(response)
      return
    }
    assert.ok(['Bearer sk-web-lifecycle-fixture', 'Bearer sk-fgg-lifecycle-fixture'].includes(request.headers.authorization))
    return response.end('{"id":"response-fixture","output":[],"usage":{"input_tokens":1,"output_tokens":1}}')
  }
  response.statusCode = 404
  response.end('{}')
})

const env = { ...process.env }
for (const key of Object.keys(env)) if (/^(ANTHROPIC|CLAUDE|CODEX|OPENAI|MAGPIE|XDG|UA_PRO)_|^(NODE_OPTIONS|BUN_OPTIONS|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|NODE_USE_ENV_PROXY)$/i.test(key)) delete env[key]
Object.assign(env, { HOME: settings, USERPROFILE: settings, APPDATA: settings, LOCALAPPDATA: settings, TMP: settings, TEMP: settings, TMPDIR: settings,
  XDG_CONFIG_HOME: settings, XDG_CACHE_HOME: settings, XDG_DATA_HOME: settings, BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(settings, 'bun-cache') })

function rpc(method, params = {}) {
  const id = ++sequence
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`RPC ${method} timeout: ${stderr.slice(-1000)}`)) }, 30000)
    pending.set(id, { resolve, reject, timer, chunks: [], status: null })
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
  })
}

async function start(pluginRoot, expectedProviders = ['ua-pro']) {
  stderr = ''
  child = spawn(bun, [hostPath], { cwd: settings, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-16000) })
  const reject = error => { for (const item of pending.values()) { clearTimeout(item.timer); item.reject(error) } pending.clear() }
  child.on('error', reject)
  child.on('exit', () => reject(new Error('Host exited: ' + stderr.slice(-1000))))
  lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    let frame
    try { frame = JSON.parse(line) } catch { reject(new Error('Invalid host frame')); return }
    if (frame.event === 'auth') authEvents.push({ provider: frame.provider, account: frame.account })
    const item = pending.get(frame.id)
    if (!item) return
    if (frame.event === 'head') { item.status = frame.status; return }
    if (frame.event === 'chunk') { item.chunks.push(Buffer.from(frame.data, 'base64')); return }
    if (!frame.error && !Object.hasOwn(frame, 'result')) return
    clearTimeout(item.timer)
    pending.delete(frame.id)
    if (frame.error) item.reject(new Error(frame.error.message))
    else item.resolve(item.status === null ? frame.result : { status: item.status, body: Buffer.concat(item.chunks).toString('utf8') })
  })
  const init = await rpc('init', { authPath, modelsDevPath, directory: settings, config: {}, prefer: {}, options: {},
    plugins: [{ spec: 'ua-pro-lifecycle-test', target: pluginRoot, options: {} }] })
  assert.equal(init.plugins[0].error, undefined, JSON.stringify(init))
  if (expectedProviders) assert.deepEqual([...init.plugins[0].provides].sort(), [...expectedProviders].sort())
  return init
}

async function stop() {
  lines?.close()
  lines = null
  if (child && child.exitCode === null) {
    const current = child
    const ended = new Promise(resolve => current.once('exit', resolve))
    current.kill()
    await Promise.race([ended, new Promise(resolve => { const timer = setTimeout(resolve, 5000); timer.unref() })])
    if (current.exitCode === null) { current.kill('SIGKILL'); await ended }
    current.stdout.destroy()
    current.stderr.destroy()
  }
  child = null
}

async function copyPlugin(name) {
  const target = join(task, name)
  await mkdir(target)
  for (const file of ['package.json', 'index.mjs', 'setup.mjs', 'lib', 'src', 'ui', 'assets']) await cp(join(pluginRoot, file), join(target, file), { recursive: true, errorOnExist: true, force: false })
  return target
}

async function management() {
  return rpc('authorize', { provider: 'ua-pro', method: 1, account: 'new', proxy: 'direct', inputs: {} })
}
const state = url => fetch(new URL('api/pro/state', url)).then(response => response.json())
async function post(url, path, data) {
  const origin = new URL(url).origin
  const response = await fetch(new URL(path, url), { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(data) })
  const result = await response.json()
  assert.equal(response.status, 200, JSON.stringify(result))
  return result
}
const auths = async () => JSON.parse(await readFile(authPath, 'utf8'))

try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const baseURL = `http://127.0.0.1:${server.address().port}`
  const packageOne = await copyPlugin('installation-one')
  await start(packageOne)
  const firstFlow = await management()
  const first = await state(firstFlow.url)
  assert.equal(first.runtime.storagePath, durable)
  assert.equal(first.connections.length, 0)
  await assert.rejects(lstat(join(packageOne, 'runtime', 'ua-pro.json')), error => error.code === 'ENOENT')
  console.log('PASS default installation stores state under input.directory without UA_PRO_FILE or uaFile overrides')

  const account = (await post(firstFlow.url, 'api/accounts/save', { account: { name: 'Cookie balance fixture', siteUrl: baseURL, userId: '7', authMode: 'cookie', cookie: 'session=lifecycle-fixture' } })).account
  const saved = await post(firstFlow.url, 'api/pro/connections/save', { operationId: 'create-lifecycle', connection: { name: 'Web UI account', baseURL, protocol: 'responses', models: ['gpt-lifecycle-fixture'], auth: { source: 'stored', mode: 'api-key', key: 'sk-web-lifecycle-fixture' } } })
  const originalAuths = await auths()
  const slot = Object.keys(originalAuths).find(key => originalAuths[key].metadata?.uaConnectionId === saved.connection.id)
  assert.ok(slot)
  const noCookieUsage = await rpc('usage', { provider: 'ua-pro', account: slot })
  assert.ok(!noCookieUsage.balance)
  assert.match(noCookieUsage.error, /不是 JSON/)
  const native = await rpc('apiKey', { provider: 'ua-pro', method: 0, key: 'sk-native-lifecycle-fixture', inputs: { baseURL }, account: 'new', proxy: 'direct' })
  assert.ok(native.ok)
  const both = await state(firstFlow.url)
  assert.equal(both.connections.length, 2)
  assert.equal(both.runtime.hostAccounts.length, 2)
  assert.ok(both.runtime.hostAccounts.every(item => item.status === 'mapped'))
  assert.ok(!JSON.stringify(both).includes('sk-native-lifecycle-fixture'))
  console.log('PASS management shows both host accounts before a models call; marker and native Key identities remain separate')

  const publicConnection = both.connections.find(item => item.id === saved.connection.id)
  const updated = await post(firstFlow.url, 'api/pro/connections/save', { operationId: 'bind-lifecycle', connection: { ...publicConnection, newApiAccountId: account.id }, expectedRevision: publicConnection.revision })
  assert.equal(updated.registration, 'registered')
  const boundAuth = (await auths())[slot]
  assert.equal(boundAuth.metadata.newApiAccountId, account.id)
  assert.equal(boundAuth.key, `ua-pro:connection:${saved.connection.id}`)
  const beforeUsage = requests.length
  const cookieUsage = await rpc('usage', { provider: 'ua-pro', account: slot })
  assert.equal(cookieUsage.balance, '$8.25')
  assert.ok(requests.slice(beforeUsage).some(request => request.path === '/api/user/self'))
  assert.ok(!requests.slice(beforeUsage).some(request => request.path === '/api/usage/token/'))
  const response = await rpc('fetch', { provider: 'ua-pro', account: slot, model: 'gpt-lifecycle-fixture', npm: '@ai-sdk/openai', url: baseURL + '/v1/responses', method: 'POST',
    headers: { 'content-type': 'application/json' }, body: Buffer.from('{"model":"gpt-lifecycle-fixture","input":"fixture"}').toString('base64'), session: 'lifecycle-session', window: 65536 })
  assert.equal(response.status, 200)
  console.log('PASS real host Cookie balance becomes $8.25 after binding despite an HTML-only Key endpoint; model credential is unchanged')

  await post(firstFlow.url, 'api/accounts/done', {})
  await rpc('callback', { session: firstFlow.session })
  const uaBefore = await readFile(durable)
  const accountsBefore = await readFile(join(dirname(durable), 'accounts.json'))
  const authBefore = await readFile(authPath)
  await stop()
  assert.ok((await lstat(packageOne)).isDirectory())
  await rm(packageOne, { recursive: true, force: true })
  const packageTwo = await copyPlugin('installation-two')
  await start(packageTwo)
  const reopened = await management()
  const after = await state(reopened.url)
  assert.equal(after.runtime.storagePath, durable)
  assert.equal(after.connections.length, 2)
  assert.equal(after.runtime.hostAccounts.length, 2)
  assert.deepEqual(await readFile(durable), uaBefore)
  assert.deepEqual(await readFile(join(dirname(durable), 'accounts.json')), accountsBefore)
  assert.deepEqual(await readFile(authPath), authBefore)
  assert.equal((await rpc('usage', { provider: 'ua-pro', account: slot })).balance, '$8.25')
  console.log('PASS stop, remove the isolated installation and reinstall at another path retain connections, templates, Cookie, host refs and working balance')

  await post(reopened.url, 'api/pro/connections/remove', { operationId: 'delete-lifecycle', id: saved.connection.id, expectedRevision: updated.connection.revision })
  assert.equal((await auths())[slot], undefined)
  const final = await state(reopened.url)
  assert.equal(final.connections.length, 1)
  assert.equal(final.runtime.hostAccounts.length, 1)
  const providers = await rpc('providers')
  assert.ok(providers.some(provider => provider.id === 'ua-pro'))
  console.log('PASS deleting a WebUI connection removes only its host reference; another account and the UA PRO provider remain available')
  const nativeSlot = Object.keys(await auths()).find(key => key.split('#')[0] === 'ua-pro')
  assert.ok(nativeSlot)
  const previousAuth = (await auths())[nativeSlot]
  const running = rpc('fetch', { provider: 'ua-pro', account: nativeSlot, model: 'gpt-lifecycle-fixture', npm: '@ai-sdk/openai',
    url: baseURL + '/v1/responses', method: 'POST', headers: { 'content-type': 'application/json' },
    body: Buffer.from('{"model":"gpt-lifecycle-fixture","input":"hold connection","stream":true}').toString('base64'), window: 65536 })
  running.catch(() => {})
  const stream = await Promise.race([activeStream, running.then(() => { throw new Error('Existing stream ended before the save') })])
  try {
    for (const siteId of ['Gemini', 'fgg']) {
      const eventStart = authEvents.length
      const result = await post(reopened.url, 'api/pro/connections/save', { operationId: `site-${siteId}`, connection: {
        name: siteId, siteId, independent: true, baseURL, protocol: 'responses', models: ['gpt-lifecycle-fixture'],
        auth: { source: 'stored', mode: 'api-key', key: `sk-${siteId}-lifecycle-fixture` },
      } })
      assert.equal(result.registration, 'registered')
      const id = `ua-pro-${siteId.toLowerCase()}`
      assert.deepEqual(authEvents.slice(eventStart), [{ provider: id, account: result.host.account }])
      const listed = (await rpc('providers')).find(item => item.id === id)
      assert.equal(listed?.name, `UA PRO · ${siteId}`)
      assert.match(JSON.stringify(listed.models), /gpt-lifecycle-fixture/)
      assert.deepEqual((await auths())[nativeSlot], previousAuth)
    }
  } finally {
    stream.end('data: after-save\n\n')
  }
  const continuous = await running
  assert.equal(continuous.status, 200)
  assert.equal(continuous.body, 'data: before-save\n\ndata: after-save\n\n')
  const newest = Object.keys(await auths()).find(key => key.startsWith('ua-pro-fgg#'))
  assert.ok(newest)
  const hotRequest = await rpc('fetch', { provider: 'ua-pro-fgg', account: newest, model: 'gpt-lifecycle-fixture', npm: '@ai-sdk/openai',
    url: baseURL + '/v1/responses', method: 'POST', headers: { 'content-type': 'application/json' },
    body: Buffer.from('{"model":"gpt-lifecycle-fixture","input":"after save"}').toString('base64'), window: 65536 })
  assert.equal(hotRequest.status, 200)
  assert.equal(requests.at(-1).headers.authorization, 'Bearer sk-fgg-lifecycle-fixture')
  console.log('PASS a live host lists and serves new independent providers after saving without interrupting an open stream')
  await post(reopened.url, 'api/accounts/done', {})
  await rpc('callback', { session: reopened.session })
  await stop()
  const installed = await start(packageTwo, null)
  const gemini = installed.plugins[0].provides.find(id => id.toLowerCase() === 'ua-pro-gemini')
  const sibling = 'ua-pro-fgg'
  assert.ok(gemini && installed.plugins[0].provides.includes(sibling))
  const beforeRemoval = await auths()
  const removedSlot = Object.keys(beforeRemoval).find(id => id.split('#')[0] === gemini)
  const keptSlot = Object.keys(beforeRemoval).find(id => id.split('#')[0] === sibling)
  assert.ok(removedSlot && keptSlot)
  await rpc('signOut', { provider: gemini, account: removedSlot })
  assert.equal((await auths())[removedSlot], undefined, 'host removed exactly the selected account')
  await stop()
  const restarted = await start(packageTwo, null)
  assert.equal((await auths())[removedSlot], undefined, 'a host-removed account must stay removed across a cold start')
  assert.ok(!restarted.plugins[0].provides.includes(gemini), 'the removed last account must release the independent provider')
  assert.deepEqual((await auths())[keptSlot], beforeRemoval[keptSlot])
  const remaining = (await rpc('providers')).map(p => p.id).sort()
  assert.deepEqual(remaining, ['ua-pro', sibling])
  const sent = await rpc('fetch', { provider: sibling, account: keptSlot, model: 'gpt-lifecycle-fixture', npm: '@ai-sdk/openai', url: baseURL + '/v1/responses', method: 'POST', headers: { 'content-type': 'application/json' }, body: Buffer.from('{"model":"gpt-lifecycle-fixture","input":"still active"}').toString('base64'), window: 65536 })
  assert.equal(sent.status, 200)
  assert.equal(requests.at(-1).headers.authorization, 'Bearer sk-fgg-lifecycle-fixture')
  console.log('PASS signing out the last Gemini account releases its independent provider across restart and fgg still serves a request')
  assert.ok(!requests.some(request => request.path === '/api/user/login'))
  assert.ok(requests.every(request => new URL(request.path, baseURL).origin === baseURL))
} finally {
  for (const item of pending.values()) clearTimeout(item.timer)
  await stop()
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  for (const entry of await readdir(task, { withFileTypes: true })) assert.ok(!entry.isSymbolicLink(), 'refuse to clean a linked task root')
  await rm(task, { recursive: true, force: true })
}
