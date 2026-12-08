// Fixture for the real Bun plugin host + browser user-path acceptance.
// It starts D:/TEST/magpie-main/internal/plugin/host.js, a loopback-only mock
// upstream, and a loopback-only bridge used by the Playwright check.
// No real Magpie installation, credentials, or upstream service is touched.

import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve, relative, isAbsolute, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const scratchRoot = join(workspace, 'runtime', 'scratch')
const taskdir = resolve(process.argv[2] ?? '')
const rel = relative(scratchRoot, taskdir)
if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('A new fixture folder inside runtime/scratch is required')
const hostPath = resolve(process.argv[3] ?? 'D:/TEST/magpie-main/internal/plugin/host.js')
const bun = resolve(process.argv[4] ?? 'D:/Program/node/node_global/node_modules/bun/bin/bun.exe')
const pluginRoot = resolve(process.argv[5] ?? workspace)
const lifecycle = process.env.UA_HOST_UI_LIFECYCLE === '1'
const inlineAccounts = process.env.UA_HOST_UI_INLINE === '1'
const handoffMode = process.env.UA_HOST_UI_HANDOFF === '1'
const loopbackPreload = join(workspace, 'scripts', 'ua-host-handoff-smoke.mjs')
if (!isAbsolute(hostPath) || !isAbsolute(bun) || !isAbsolute(pluginRoot)) throw new Error('Host, Bun and plugin paths must be absolute')
const { createUAStore } = await import(pathToFileURL(join(pluginRoot, 'src/ua-store.mjs')).href)
const { protocolForModel, operationURL, SDK_BY_PROTOCOL } = await import(pathToFileURL(join(pluginRoot, 'lib/ua-protocol.mjs')).href)

await mkdir(taskdir, { recursive: true })
const home = join(taskdir, 'home')
await mkdir(home, { recursive: true })
const uaFile = lifecycle ? join(home, 'ua-pro', 'ua-pro.json') : join(home, 'ua-pro.json')
const profileFile = lifecycle ? join(home, 'ua-pro', 'profile.json') : join(home, 'profile.json')
const authPath = join(home, 'plugin-auth.json')
const modelsDevPath = join(home, 'models.json')
const bunCache = join(home, 'bun-cache')
await writeFile(modelsDevPath, '{}')
if (!lifecycle) await writeFile(profileFile, '{}\n')

const { builtinTemplates } = await import(pathToFileURL(join(pluginRoot, 'src/ua-transform.mjs')).href)
const seedStore = createUAStore(uaFile)
await seedStore.initialize()
const seeded = await seedStore.snapshot()
if (seeded.connections.length !== 0) throw new Error(`Fresh UA store must have 0 connections, got ${seeded.connections.length}`)
const versions = templates => templates.map(({ id, revision }) => `${id}@${revision}`).sort()
if (JSON.stringify(versions(seeded.templates)) !== JSON.stringify(versions(builtinTemplates()))) throw new Error('Fresh UA store does not match the plugin template versions')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const json = value => JSON.stringify(value)
const readAuths = async () => {
  try {
    const value = JSON.parse(await readFile(authPath, 'utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw error
  }
}
const providerOf = connection => connection.independent && connection.siteId ? `ua-pro-${connection.siteId}` : 'ua-pro'
const operations = { anthropic: 'messages', responses: 'responses', 'chat-completions': 'chat/completions', gemini: 'generateContent' }

// ---- loopback mock upstream -------------------------------------------------
const requests = []
const hasCredential = request => typeof (request.headers.authorization ?? request.headers['x-api-key'] ?? request.headers['x-goog-api-key']) === 'string' &&
  (request.headers.authorization ?? request.headers['x-api-key'] ?? request.headers['x-goog-api-key']).trim() !== ''
const mock = createServer(async (request, response) => {
  try {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString('utf8')
    const path = new URL(request.url, 'http://127.0.0.1').pathname
    requests.push({ method: request.method, path, headers: request.headers, body })
    response.setHeader('content-type', 'application/json')
    if ((lifecycle || inlineAccounts) && request.method === 'GET' && path === '/api/usage/token/') {
      response.setHeader('content-type', 'text/html')
      return response.end('<!doctype html><title>Token endpoint not provided</title>')
    }
    if ((lifecycle || inlineAccounts) && request.method === 'GET' && path === '/api/status') return response.end(json({ success: true, data: { quota_per_unit: 500000, checkin_enabled: false } }))
    if ((lifecycle || inlineAccounts) && request.method === 'GET' && path === '/api/user/self') {
      const cookie = lifecycle ? 'session=gui-cookie-fixture' : 'session=inline-cookie-ui-fixture'
      if ((request.headers.cookie !== cookie && request.headers.authorization !== 'Bearer pat-inline-ui-fixture') || request.headers['new-api-user'] !== '7') { response.statusCode = 401; return response.end(json({ success: false })) }
      return response.end(json({ success: true, data: { id: 7, quota: 4125000, used_quota: 875000, request_count: 3 } }))
    }
    if (request.method === 'GET' && ['/v1/models', '/models', '/gpt-web-fixture/models'].includes(path)) {
      if (!hasCredential(request)) { response.statusCode = 401; return response.end(json({ error: 'fixture requires a credential' })) }
      return response.end(json({ object: 'list', data: [{ id: 'gpt-web-fixture', name: 'GPT Web Fixture' }] }))
    }
    if (request.method === 'POST' && path === '/v1/responses') {
      if (!hasCredential(request)) { response.statusCode = 401; return response.end(json({ error: 'fixture requires a credential' })) }
      const parsed = JSON.parse(body || '{}')
      return response.end(json({
        id: 'resp-web-fixture', object: 'response', created_at: Math.floor(Date.now() / 1000), status: 'completed',
        model: parsed.model ?? 'gpt-web-fixture',
        output: [{ type: 'message', id: 'msg-web-fixture', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'OK', annotations: [] }] }],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      }))
    }
    if (request.method === 'POST' && path === '/v1/messages') {
      if (!hasCredential(request)) { response.statusCode = 401; return response.end(json({ error: 'fixture requires a credential' })) }
      return response.end(json({ id: 'msg-web-fixture', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'OK' }], usage: { input_tokens: 1, output_tokens: 1 } }))
    }
    if (request.method === 'POST' && path === '/v1/chat/completions') {
      if (!hasCredential(request)) { response.statusCode = 401; return response.end(json({ error: 'fixture requires a credential' })) }
      return response.end(json({ id: 'chat-web-fixture', choices: [{ message: { role: 'assistant', content: 'OK' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }))
    }
    if (request.method === 'POST' && /^\/v1beta\/models\/[^/]+:generateContent$/.test(path)) {
      if (!hasCredential(request)) { response.statusCode = 401; return response.end(json({ error: 'fixture requires a credential' })) }
      return response.end(json({ candidates: [{ content: { parts: [{ text: 'OK' }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } }))
    }
    response.statusCode = 404
    response.end(json({ error: 'unknown fixture route' }))
  } catch (error) {
    if (!response.headersSent) response.statusCode = 500
    response.end(json({ error: String(error?.message ?? error) }))
  }
})
await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve))
const mockBaseURL = `http://127.0.0.1:${mock.address().port}`

// ---- real Bun plugin host ---------------------------------------------------
const hostEnv = handoffMode
  ? Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(name)))
  : { ...process.env }
for (const name of Object.keys(hostEnv)) if (/^(ANTHROPIC|CLAUDE|CODEX|OPENAI|MAGPIE|XDG|UA_PRO)_|^(NODE_OPTIONS|BUN_OPTIONS|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|NODE_USE_ENV_PROXY)$/i.test(name)) delete hostEnv[name]
Object.assign(hostEnv, {
  HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
  TMP: home, TEMP: home, TMPDIR: home,
  XDG_CONFIG_HOME: join(home, 'xdg-config'), XDG_CACHE_HOME: join(home, 'xdg-cache'),
  XDG_DATA_HOME: join(home, 'xdg-data'), XDG_STATE_HOME: join(home, 'xdg-state'), XDG_RUNTIME_DIR: join(home, 'xdg-runtime'),
  ...(handoffMode ? { UA_HOST_UI_GUARD: '1', HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,::1' } : {}),
  UA_PRO_FILE: uaFile, MAGPIE_CLAUDE_PROFILE_FILE: profileFile,
  BUN_RUNTIME_TRANSPILER_CACHE_PATH: bunCache,
})
if (lifecycle) { delete hostEnv.UA_PRO_FILE; delete hostEnv.MAGPIE_CLAUDE_PROFILE_FILE }
for (const dir of ['xdg-config', 'xdg-cache', 'xdg-data', 'xdg-state', 'xdg-runtime', 'bun-cache']) await mkdir(join(home, dir), { recursive: true })

class HostProcess {
  constructor() {
    this.child = null
    this.lines = null
    this.pending = new Map()
    this.sequence = 0
    this.stderr = ''
    this.logs = []
  }

  async start() {
    const child = spawn(bun, [...(handoffMode ? ['--preload', loopbackPreload] : []), hostPath], { cwd: home, env: hostEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    this.child = child
    this.lines = createInterface({ input: child.stdout })
    this.stderr = ''
    child.stderr.on('data', chunk => { this.stderr = (this.stderr + chunk).slice(-16000) })
    child.on('error', error => { if (this.child === child) this.rejectAll(error) })
    child.on('exit', () => { if (this.child === child) this.rejectAll(new Error('Host stopped: ' + this.stderr.slice(-1000))) })
    this.lines.on('line', line => this.onLine(line))
    const init = await this.rpc('init', {
      authPath, modelsDevPath, directory: home, config: {}, prefer: {}, options: {},
      plugins: [{ spec: 'ua-pro-test', target: pluginRoot, options: lifecycle ? {} : { uaFile, profileFile } }],
    })
    return init
  }

  onLine(line) {
    let frame
    try { frame = JSON.parse(line) } catch { this.rejectAll(new Error('Invalid host RPC output')); return }
    if (typeof frame.id !== 'number') {
      if (frame.event === 'log') this.logs.push(frame)
      return
    }
    const task = this.pending.get(frame.id)
    if (!task) return
    if (frame.event === 'head') { task.status = frame.status; task.headers = frame.headers; return }
    if (frame.event === 'chunk') { task.chunks.push(Buffer.from(frame.data, 'base64')); return }
    if (!frame.error && !Object.hasOwn(frame, 'result')) return
    clearTimeout(task.timer)
    this.pending.delete(frame.id)
    if (frame.error) task.reject(new Error(frame.error.message))
    else task.resolve(task.status === null ? frame.result : { status: task.status, headers: task.headers, body: Buffer.concat(task.chunks).toString('utf8') })
  }

  rpc(method, params = {}, timeoutMs = 30000) {
    if (!this.child) return Promise.reject(new Error('Host is not running'))
    const id = ++this.sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`RPC ${method} timeout; ${this.stderr.slice(-1000)}`)) }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer, chunks: [], status: null, headers: null })
      try {
        this.child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
      } catch (error) {
        clearTimeout(timer); this.pending.delete(id); reject(error)
      }
    })
  }

  rejectAll(error) {
    for (const task of this.pending.values()) { clearTimeout(task.timer); task.reject(error) }
    this.pending.clear()
  }

  async stop() {
    const child = this.child
    this.child = null
    this.lines?.close()
    this.lines = null
    this.rejectAll(new Error('Host stopped by fixture'))
    if (!child || child.exitCode !== null) return
    const exited = new Promise(resolve => child.once('exit', resolve))
    try { child.kill() } catch {}
    await Promise.race([exited, sleep(5000)])
    if (child.exitCode === null) {
      try { child.kill('SIGKILL') } catch {}
      await Promise.race([exited, sleep(2000)])
    }
    child.stdout?.destroy()
    child.stderr?.destroy()
  }

  async managementURL() {
    const result = await this.rpc('authorize', { provider: 'ua-pro', method: 1, inputs: {}, account: 'new', proxy: 'direct' })
    if (!result?.url) throw new Error('The real host did not return a management URL')
    if (handoffMode) {
      this.handoff = { state: 'pending', session: result.session, provider: 'ua-pro', startedAt: Date.now() }
      const observation = this.handoff
      void this.rpc('callback', { session: result.session }, 15 * 60 * 1000).then(
        reply => Object.assign(observation, { state: 'completed', result: { ok: reply.ok, error: reply.error, provider: reply.provider, account: reply.account }, completedAt: Date.now() }),
        error => Object.assign(observation, { state: 'failed', error: error.message, completedAt: Date.now() }),
      )
    }
    return result.url
  }
}

const host = new HostProcess()
let managementUrl = ''
let closing = null
let bridgeURL = ''

async function sanitizedProviders() {
  const list = await host.rpc('providers')
  if (!Array.isArray(list)) throw new Error('Host providers reply is not a list')
  return list.map(provider => ({
    id: String(provider.id),
    name: String(provider.name ?? provider.id),
    ...(handoffMode ? {
      signedIn: provider.signedIn === true,
      accounts: Array.isArray(provider.accounts) ? provider.accounts.map(account => ({ key: String(account.key), accountId: String(account.accountId ?? '') })) : [],
    } : {}),
    models: Array.isArray(provider.models) ? provider.models.map(model => String(model.id)).filter(Boolean) : [],
  }))
}

function sanitizedAccounts(all) {
  return Object.values(all)
    .filter(auth => auth?.metadata?.uaConnectionId && typeof auth.accountId === 'string')
    .map(auth => ({ name: auth.accountId, uaConnectionId: auth.metadata.uaConnectionId }))
}

async function probe({ connectionId, model }) {
  if (typeof connectionId !== 'string' || !connectionId || typeof model !== 'string' || !model) {
    throw Object.assign(new Error('probe needs connectionId and model'), { status: 400 })
  }
  const state = JSON.parse(await readFile(uaFile, 'utf8'))
  const connection = (state.connections ?? []).find(item => item.id === connectionId)
  if (!connection) throw Object.assign(new Error('probe connection not found'), { status: 404 })
  const protocol = protocolForModel(connection, model)
  const npm = SDK_BY_PROTOCOL[protocol]
  const provider = providerOf(connection)
  const auths = await readAuths()
  const slot = Object.entries(auths).find(([, auth]) => auth?.metadata?.uaConnectionId === connectionId)?.[0]
  if (!slot) throw Object.assign(new Error('probe connection is not registered to the host'), { status: 409 })
  const url = operationURL(connection, protocol, operations[protocol], model)
  const payload = protocol === 'anthropic'
    ? { model, max_tokens: 16, messages: [{ role: 'user', content: 'ua-host-ui-fixture probe' }] }
    : protocol === 'responses'
      ? { model, input: 'ua-host-ui-fixture probe' }
      : protocol === 'chat-completions'
        ? { model, messages: [{ role: 'user', content: 'ua-host-ui-fixture probe' }] }
        : { contents: [{ role: 'user', parts: [{ text: 'ua-host-ui-fixture probe' }] }] }
  const before = requests.length
  const response = await host.rpc('fetch', {
    provider, account: slot, model, npm, url, method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'ua-host-ui-fixture/1' },
    body: Buffer.from(JSON.stringify(payload)).toString('base64'), session: 'ua-host-ui-fixture', window: 65536,
  })
  const path = new URL(url).pathname
  const reached = requests.slice(before).some(item => item.method === 'POST' && item.path === path && item.body.includes(`"${model}"`))
  if (!reached) throw new Error('probe did not reach the loopback mock upstream')
  return { status: response.status, model, upstreamPath: path }
}

let reloading = null
async function reloadHost() {
  if (reloading) return reloading
  reloading = (async () => {
    await host.stop()
    const init = await host.start()
    if (!Array.isArray(init?.plugins) || init.plugins.some(plugin => plugin.error)) throw new Error('Host reload failed to initialise the plugin: ' + JSON.stringify(init))
    managementUrl = await host.managementURL()
    return { ok: true, managementUrl }
  })()
  try { return await reloading } finally { reloading = null }
}

const bridge = createServer(async (request, response) => {
  const reply = (status, value) => { response.statusCode = status; response.setHeader('content-type', 'application/json'); response.end(json(value)) }
  try {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8')
    let body = {}
    if (raw.trim()) {
      try { body = JSON.parse(raw) } catch { return reply(400, { error: 'invalid JSON' }) }
    }
    const path = new URL(request.url, 'http://127.0.0.1').pathname
    if (handoffMode && request.method === 'GET' && path === '/handoff') return reply(200, { ...host.handoff, loopbackGuard: host.stderr.includes('UA_SMOKE_LOOPBACK_GUARD_READY') })
    if (request.method === 'GET' && path === '/providers') return reply(200, await sanitizedProviders())
    if (request.method === 'GET' && path === '/accounts') return reply(200, sanitizedAccounts(await readAuths()))
    if ((lifecycle || inlineAccounts) && request.method === 'GET' && path === '/usage') {
      const all = await readAuths()
      const accounts = []
      for (const [slot, auth] of Object.entries(all).filter(([slot]) => slot === 'ua-pro' || slot.startsWith('ua-pro#'))) {
        const usage = await host.rpc('usage', { provider: 'ua-pro', account: slot })
        accounts.push({ account: slot, name: auth.accountId || '宿主原生账号', balance: usage.balance || '', error: usage.error || '' })
      }
      return reply(200, { accounts })
    }
    if (inlineAccounts && request.method === 'GET' && path === '/requests') return reply(200, { paths: requests.map(item => ({ method: item.method, path: item.path })) })
    if (request.method === 'POST' && path === '/reload') return reply(200, await reloadHost())
    if (request.method === 'POST' && path === '/probe') return reply(200, await probe(body))
    if (request.method === 'POST' && path === '/shutdown') {
      reply(200, { ok: true })
      setTimeout(() => { void close().then(() => process.exit(0)) }, 20)
      return
    }
    reply(404, { error: 'unknown bridge route' })
  } catch (error) {
    reply(error.status ?? 500, { error: String(error?.message ?? error) })
  }
})
await new Promise(resolve => bridge.listen(0, '127.0.0.1', resolve))
bridgeURL = `http://127.0.0.1:${bridge.address().port}`

async function close() {
  if (closing) return closing
  closing = (async () => {
    await host.stop()
    bridge.closeAllConnections()
    await new Promise(resolve => bridge.close(resolve))
    mock.closeAllConnections()
    await new Promise(resolve => mock.close(resolve))
  })()
  return closing
}
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { void close().then(() => process.exit(0)) })

try {
  const init = await host.start()
  if (!Array.isArray(init?.plugins) || init.plugins.some(plugin => plugin.error)) throw new Error('Host init failed: ' + JSON.stringify(init))
  if (lifecycle) {
    const login = await host.rpc('apiKey', { provider: 'ua-pro', method: 0, key: 'sk-native-ui-fixture', account: 'new', inputs: { baseURL: mockBaseURL }, proxy: 'direct' })
    if (!login?.ok) throw new Error('Fixture native host account did not save')
    const all = await readAuths()
    all['ua-pro#lost'] = { type: 'api', key: 'ua-pro:connection:connection.lost-ui-fixture', accountId: '失效 WebUI 账号', metadata: { uaConnectionId: 'connection.lost-ui-fixture' } }
    await writeFile(authPath, JSON.stringify(all, null, 2) + '\n')
  }
  managementUrl = await host.managementURL()
  const info = { managementUrl, bridgeURL, baseURL: mockBaseURL, taskdir, home, uaFile, profileFile, authPath, pluginRoot, hostPath, bun }
  console.log(json(info))
} catch (error) {
  console.error(String(error?.stack ?? error))
  await close().catch(() => {})
  process.exit(1)
}