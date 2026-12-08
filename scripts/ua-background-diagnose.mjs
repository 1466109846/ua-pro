import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { mkdir, mkdtemp, cp, readFile, writeFile, rename, lstat, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createUAStore } from '../src/ua-store.mjs'
import { createAccountManager } from '../src/accounts.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const hostPath = resolve(process.argv[2] ?? 'D:/TEST/magpie-main/internal/plugin/host.js')
const bun = resolve(process.argv[3] ?? 'D:/Program/node/node_global/node_modules/bun/bin/bun.exe')
const scratch = join(root, 'runtime', 'scratch')
await mkdir(scratch, { recursive: true })
const task = await mkdtemp(join(scratch, 'ua-background-diagnose-'))
const settings = join(task, 'settings')
const installation = join(task, 'installation')
await mkdir(settings)
await mkdir(installation)
const authPath = join(settings, 'plugin-auth.json')
const statePath = join(settings, 'ua-pro', 'ua-pro.json')
const modelPath = join(settings, 'models.json')
await writeFile(modelPath, '{}')
const events = [], results = [], pending = new Map()
let child, lines, sequence = 0, stderr = '', exits = []
const report = (name, fields) => { results.push({ name, ...fields }); console.log(JSON.stringify(results.at(-1))) }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const server = createServer((req, res) => {
  res.setHeader('content-type', 'application/json')
  if (req.url === '/api/usage/token/') return res.end(JSON.stringify({ code: true, data: { object: 'token_usage', total_granted: 5000000,
    total_used: 500000, total_available: 4500000, unlimited_quota: false, expires_at: 0 } }))
  if (req.url === '/api/status') return res.end('{"success":true,"data":{"quota_per_unit":500000}}')
  res.statusCode = 404
  res.end('{}')
})
const env = { ...process.env }
for (const key of Object.keys(env)) if (/^(ANTHROPIC|CLAUDE|CODEX|OPENAI|MAGPIE|XDG|UA_PRO)_|^(NODE_OPTIONS|BUN_OPTIONS|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|NODE_USE_ENV_PROXY)$/i.test(key)) delete env[key]
Object.assign(env, { HOME: settings, USERPROFILE: settings, APPDATA: settings, LOCALAPPDATA: settings, TMP: settings, TEMP: settings, TMPDIR: settings,
  XDG_CONFIG_HOME: settings, XDG_CACHE_HOME: settings, XDG_DATA_HOME: settings, BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(settings, 'bun-cache') })

function rpc(method, params = {}) {
  const id = ++sequence
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`RPC timeout: ${method}`)) }, 10000)
    pending.set(id, { resolve, reject, timer })
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
  })
}
async function start() {
  stderr = ''
  const current = spawn(bun, [hostPath], { cwd: settings, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  child = current
  current.stderr.on('data', data => { stderr = (stderr + data.toString()).slice(-16000) })
  const rejectAll = error => { for (const item of pending.values()) { clearTimeout(item.timer); item.reject(error) } pending.clear() }
  current.once('error', rejectAll)
  current.once('exit', (code, signal) => { exits.push({ pid: current.pid, code, signal }); if (child === current) rejectAll(new Error('Host stopped')) })
  lines = createInterface({ input: current.stdout })
  lines.on('line', line => {
    let frame
    try { frame = JSON.parse(line) } catch { rejectAll(new Error('Invalid RPC frame')); return }
    if (!pending.has(frame.id)) { if (frame.event === 'log') events.push({ level: frame.level, message: frame.message }); return }
    const item = pending.get(frame.id)
    if (!frame.error && !Object.hasOwn(frame, 'result')) return
    pending.delete(frame.id); clearTimeout(item.timer)
    if (frame.error) item.reject(new Error(frame.error.message))
    else item.resolve(frame.result)
  })
  return rpc('init', { authPath, modelsDevPath: modelPath, directory: settings, config: {}, prefer: {}, options: {},
    plugins: [{ spec: 'ua-pro-background-diagnostic', target: installation, options: {} }] })
}
async function stop(eof = false) {
  const current = child
  if (!current) return null
  const ended = current.exitCode !== null ? Promise.resolve([current.exitCode, current.signalCode]) : new Promise(resolve => current.once('exit', (code, signal) => resolve([code, signal])))
  if (current.exitCode === null) {
    if (eof) current.stdin.end()
    else current.kill()
  }
  let exit = await Promise.race([ended, sleep(3000).then(() => null)])
  if (!exit) { current.kill('SIGKILL'); exit = await ended }
  lines?.close(); lines = null
  current.stdout.destroy(); current.stderr.destroy()
  child = null
  return exit
}
async function providersPresent() {
  const providers = await rpc('providers')
  return providers.some(provider => provider.id === 'ua-pro')
}

try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const baseURL = `http://127.0.0.1:${server.address().port}`
  for (const name of ['package.json', 'index.mjs', 'setup.mjs', 'src', 'lib', 'ui', 'assets']) await cp(join(root, name), join(installation, name), { recursive: true, errorOnExist: true, force: false })
  const store = createUAStore(statePath)
  await store.initialize()
  const accounts = createAccountManager({ path: join(dirname(statePath), 'accounts.json') })
  const account = await accounts.save({ name: 'Missing optional credential', siteUrl: baseURL, userId: '7', authMode: 'cookie', cookie: '' })
  const saved = await store.saveConnection({ connection: { name: 'Background fixture', baseURL, protocol: 'responses', models: ['gpt-diagnostic-fixture'],
    auth: { mode: 'api-key', key: 'sk-background-fixture' }, newApiAccountId: account.id } })
  const init = await start()
  assert.equal(init.plugins[0].error, undefined)
  assert.ok(await providersPresent())
  const auths = JSON.parse(await readFile(authPath, 'utf8'))
  const slot = Object.entries(auths).find(([, value]) => value.metadata?.uaConnectionId === saved.connection.id)?.[0]
  assert.ok(slot)
  const pid = child.pid
  const usage = await rpc('usage', { provider: 'ua-pro', account: slot })
  assert.equal(usage.balance, '$9.00')
  assert.ok(usage.error)
  await sleep(32000)
  assert.equal(child.pid, pid)
  assert.equal(child.exitCode, null)
  assert.ok(await providersPresent())
  report('background-and-optional-credential-error', { seconds: 32, survived: true, sameProcess: true, providerPresent: true, timerIntervals: 2 })

  await stop(true)
  // Only the newly copied fixture is changed: accelerate the management expiry, not the real plugin.
  const setupPath = join(installation, 'src', 'setup-server.mjs')
  const originalSetup = await readFile(setupPath, 'utf8')
  assert.ok(originalSetup.includes('timeoutMs = 15 * 60 * 1000'))
  await writeFile(setupPath, originalSetup.replace('timeoutMs = 15 * 60 * 1000', 'timeoutMs = 150'))
  assert.equal((await start()).plugins[0].error, undefined)
  const flow = await rpc('authorize', { provider: 'ua-pro', method: 1, inputs: {}, account: 'new', proxy: 'direct' })
  const finished = rpc('callback', { session: flow.session })
  const callback = await finished
  assert.equal(callback.ok, false)
  assert.match(callback.error, /超时/)
  assert.equal(child.exitCode, null)
  assert.ok(await providersPresent())
  report('management-expiry', { acceleratedFixtureMilliseconds: 150, productionMilliseconds: 900000, callbackTimedOut: true, hostSurvived: true, providerPresent: true })
  const eofExit = await stop(true)
  assert.equal(eofExit[0], 0)
  report('parent-stdin-closed', { exitCode: eofExit[0], exitedNormally: true })
  await writeFile(setupPath, originalSetup)

  assert.equal((await start()).plugins[0].error, undefined)
  const originalState = await readFile(statePath)
  await writeFile(statePath, '{broken fixture state')
  const badUsage = await rpc('usage', { provider: 'ua-pro', account: slot })
  assert.ok(badUsage.error)
  assert.equal(child.exitCode, null)
  report('invalid-state-during-operation', { requestReportedError: true, hostSurvived: true })
  await stop(true)
  const invalidInit = await start()
  assert.match(invalidInit.plugins[0].error, /状态文件/)
  assert.equal(child.exitCode, null)
  assert.equal(await providersPresent(), false)
  report('invalid-state-after-restart', { loadFailed: true, hostSurvived: true, providerPresent: false, errorMarker: '状态文件内容无效' })
  await stop(true)
  await writeFile(statePath, originalState)

  const entry = join(installation, 'index.mjs')
  const hiddenEntry = join(installation, 'index.mjs.fixture-hidden')
  await rename(entry, hiddenEntry)
  const missingInit = await start()
  assert.ok(missingInit.plugins[0].error)
  assert.equal(child.exitCode, null)
  assert.equal(await providersPresent(), false)
  report('missing-package-entry', { loadFailed: true, hostSurvived: true, providerPresent: false, errorMarker: 'module/entry resolution' })
  await stop(true)
  await rename(hiddenEntry, entry)
  assert.equal((await start()).plugins[0].error, undefined)
  assert.ok(await providersPresent())
  report('restored-original-package-and-state', { providerPresent: true, reinstallationNeeded: false })
  console.log(JSON.stringify({ completed: true, results: results.length, spontaneousHostExits: exits.filter(item => item.signal || item.code !== 0).length }))
} finally {
  await stop()
  for (const item of pending.values()) clearTimeout(item.timer)
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  const stat = await lstat(task)
  assert.ok(stat.isDirectory() && !stat.isSymbolicLink())
  await rm(task, { recursive: true, force: true })
}
