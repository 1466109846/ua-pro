// Isolated Bun RPC acceptance only; this does not exercise Go signInFlow or GUI.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, lstat, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const bun = 'D:/Program/node/node_global/node_modules/bun/bin/bun.exe'
const host = 'D:/TEST/magpie-main/internal/plugin/host.js'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// Runtime network tripwire for the known JS host, not an OS security sandbox.
// No external connection is attempted, including redirects or DNS resolution.
async function installLoopbackGuard() {
  const allowed = host => ['127.0.0.1', '::1', '[::1]'].includes(String(host))
  const checkHost = host => { if (!allowed(host)) throw new Error('UA_SMOKE_NON_LOOPBACK_BLOCKED') }
  const checkURL = input => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) throw new Error('UA_SMOKE_PROTOCOL_BLOCKED')
    checkHost(url.hostname)
  }
  const nativeFetch = globalThis.fetch
  globalThis.fetch = (input, options = {}) => {
    checkURL(input)
    return nativeFetch(input, { ...options, redirect: 'manual' })
  }
  const net = (await import('node:net')).default
  const nativeConnect = net.Socket.prototype.connect
  net.Socket.prototype.connect = function (...args) {
    const a = Array.isArray(args[0]) ? args[0] : args
    const value = a[0]
    const host = value && typeof value === 'object' ? value.host ?? value.hostname : typeof a[1] === 'string' ? a[1] : undefined
    checkHost(host)
    return nativeConnect.apply(this, args)
  }
  const dns = (await import('node:dns')).default
  for (const name of ['lookup', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'reverse']) {
    if (typeof dns[name] === 'function') {
      const original = dns[name].bind(dns)
      dns[name] = (host, ...args) => { checkHost(host); return original(host, ...args) }
    }
    if (typeof dns.promises?.[name] === 'function') {
      const original = dns.promises[name].bind(dns.promises)
      dns.promises[name] = async (host, ...args) => { checkHost(host); return original(host, ...args) }
    }
  }
  const http2 = (await import('node:http2')).default
  const connectH2 = http2.connect.bind(http2)
  http2.connect = (url, ...args) => { checkURL(url); return connectH2(url, ...args) }
  const tls = (await import('node:tls')).default
  const connectTLS = tls.connect.bind(tls)
  tls.connect = (...args) => {
    const a = args[0]
    checkHost(a && typeof a === 'object' ? a.host ?? a.hostname : typeof args[1] === 'string' ? args[1] : undefined)
    return connectTLS(...args)
  }
  if (typeof globalThis.WebSocket === 'function') {
    const WS = globalThis.WebSocket
    globalThis.WebSocket = class extends WS { constructor(url, ...args) { checkURL(url); super(url, ...args) } }
  }
  for (const name of ['connect', 'udpSocket', 'serve']) {
    if (typeof Bun[name] !== 'function') continue
    const original = Bun[name].bind(Bun)
    Bun[name] = options => { checkHost(options.hostname ?? options.host); return original(options) }
  }
  for (const name of ['spawn', 'spawnSync']) Bun[name] = () => { throw new Error('UA_SMOKE_SUBPROCESS_BLOCKED') }
  const cp = (await import('node:child_process')).default
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) cp[name] = () => { throw new Error('UA_SMOKE_SUBPROCESS_BLOCKED') }
  process.stderr.write('UA_SMOKE_LOOPBACK_GUARD_READY\n')
}

async function run() {
  const mode = process.argv[2]
  assert(['--baseline', '--final'].includes(mode), 'Usage: node scripts/ua-host-handoff-smoke.mjs --baseline|--final')
  const fixture = join(root, 'scripts/ua-host-ui-fixture.mjs')
  const source = await readFile(fixture, 'utf8')
  assert(source.includes('UA_HOST_UI_HANDOFF'), 'Fixture has no real callback observation mode')
  assert(source.includes('--preload'), 'Fixture has no loopback guard preload')
  const scratch = join(root, 'runtime/scratch')
  await mkdir(scratch, { recursive: true })
  const taskdir = join(scratch, `ua-handoff-${randomUUID()}`)
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(name)))
  Object.assign(env, { UA_HOST_UI_HANDOFF: '1', UA_HOST_UI_INLINE: '1' })
  const child = spawn(process.execPath, [fixture, taskdir, host, bun, root], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let info
  let stderr = ''
  let exited = false
  child.once('exit', () => { exited = true })
  const exit = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8000) })
  const lines = createInterface({ input: child.stdout })
  const evidence = { layer: 'Bun RPC, NOT Go GUI', mode, manualCloseBeforeObservation: false }
  const request = async (base, path, body) => {
    const url = new URL(path, base.endsWith('/') ? base : base + '/')
    assert.equal(url.hostname, '127.0.0.1')
    const response = await fetch(url, { method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(15000), headers: body === undefined ? {} : { 'content-type': 'application/json', origin: url.origin }, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: response.status, body: await response.json() }
  }
  try {
    info = await Promise.race([
      (async () => { for await (const line of lines) { const value = JSON.parse(line); if (value.managementUrl && value.bridgeURL) return value } throw new Error('Fixture exited before ready: ' + stderr) })(),
      sleep(30000).then(() => { throw new Error('Fixture readiness timeout: ' + stderr) }),
    ])
    const initial = await request(info.bridgeURL, 'handoff')
    assert.equal(initial.status, 200)
    assert.equal(initial.body.state, 'pending')
    assert.equal(initial.body.loopbackGuard, true, 'Loopback guard was not loaded before host init')
    evidence.before = initial.body
    const state = await request(new URL('.', info.managementUrl).href, 'api/pro/state')
    assert.equal(state.status, 200)
    assert(Array.isArray(state.body.templates) && state.body.templates.length, 'No builtin templates')
    const template = state.body.templates[0]
    evidence.template = template.id
    for (const name of ['Smoke One', 'Smoke Two']) {
      const result = await request(new URL('.', info.managementUrl).href, 'api/pro/connections/save', {
        operationId: randomUUID(),
        connection: { name, baseURL: info.baseURL, protocol: 'responses', auth: { mode: 'api-key', key: 'sk-fixture-' + randomUUID() }, models: ['gpt-web-fixture'], enabled: true, independent: false },
      })
      assert.equal(result.status, 200, 'Create synthetic connection: ' + JSON.stringify(result.body))
    }
    const synced = await request(new URL('.', info.managementUrl).href, 'api/pro/connections/sync', { operationId: randomUUID() })
    assert.equal(synced.status, 200, 'Explicit sync failed: ' + JSON.stringify(synced.body))
    evidence.sync = { status: synced.status, handoff: synced.body.handoff ?? null }
    let observed
    const deadline = Date.now() + (mode === '--final' ? 10000 : 1200)
    do {
      observed = await request(info.bridgeURL, 'handoff')
      if (observed.body.state !== 'pending') break
      await sleep(100)
    } while (Date.now() < deadline)
    evidence.afterSync = observed.body
    const providers = await request(info.bridgeURL, 'providers')
    assert.equal(providers.status, 200)
    const ua = providers.body.filter(item => item.id === 'ua-pro' || item.id.startsWith('ua-pro-'))
    evidence.providers = ua
    const main = ua.find(item => item.id === 'ua-pro')
    assert(main?.signedIn, 'Public providers RPC does not report signed in')
    assert.equal(main.accounts?.length, 2, 'Expected exactly two host accounts; no callback credential copy or third account')
    assert.deepEqual(main.accounts.map(account => account.accountId).sort(), ['Smoke One', 'Smoke Two'])
    assert.equal(ua.length, 1, 'Both synthetic connections must belong to ua-pro')
    if (mode === '--baseline') {
      assert.equal(observed.body.state, 'pending', 'Baseline changed: wait for owner notification and run --final')
      evidence.result = 'REPRODUCED: accounts visible in Bun providers RPC but management callback still pending'
    } else {
      assert.equal(observed.body.state, 'completed', 'Callback must complete without clicking Close')
      assert.equal(observed.body.result?.ok, true, 'Callback failed: ' + JSON.stringify(observed.body.result?.error))
      assert.equal(observed.body.result?.provider, 'ua-pro')
      assert(synced.body.handoff, 'Explicit sync must return handoff')
      evidence.result = 'PASS: explicit sync completed real Bun callback before manual Close; exactly two ua-pro accounts'
    }
  } catch (error) {
    evidence.result = 'FAIL'
    evidence.error = String(error?.message ?? error)
    process.exitCode = 1
  } finally {
    if (info && !exited) await request(info.bridgeURL, 'shutdown', {}).catch(() => {})
    if (!exited) await Promise.race([exit, sleep(6000)])
    if (!exited) { child.kill(); await Promise.race([exit, sleep(3000)]) }
    lines.close()
    evidence.fixtureExited = exited
    if (exited) {
      const inspect = async path => {
        const stat = await lstat(path)
        assert(!stat.isSymbolicLink(), 'Refuse cleanup through a symlink/junction')
        if (stat.isDirectory()) for (const entry of await readdir(path)) await inspect(join(path, entry))
      }
      try { await inspect(taskdir); await rm(taskdir, { recursive: true }); evidence.scratchRemoved = true }
      catch (error) { if (error.code === 'ENOENT') evidence.scratchRemoved = true; else { evidence.cleanupError = error.message; process.exitCode = 1 } }
    } else process.exitCode = 1
    console.log(JSON.stringify(evidence, null, 2))
  }
}

if (typeof Bun !== 'undefined' && process.env.UA_HOST_UI_GUARD === '1') await installLoopbackGuard()
else await run()
