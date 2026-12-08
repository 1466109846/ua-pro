import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer as httpServer } from 'node:http'
import { createServer as httpsServer } from 'node:https'
import { connect } from 'node:net'
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { createUAStore } from '../src/ua-store.mjs'
import { createAccountManager } from '../src/accounts.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const [host, bun] = process.argv.slice(2)
if (!host || !bun) throw new Error('Usage: node scripts/ua-host-proxy-smoke.mjs <host.js> <bun.exe>')
const scratch = join(root, 'runtime', 'scratch')
await mkdir(scratch, { recursive: true })
const home = await mkdtemp(join(scratch, 'ua-host-proxy-'))
const pending = new Map(), sockets = new Set(), requests = [], proxyPorts = new Set()
let child, upstream, proxy, lines, sequence = 0, tunnelCount = 0, stderr = '', checkedIn = false
function rpc(method, params = {}) {
  const id = ++sequence
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`RPC ${method} timeout: ${stderr.slice(-1000)}`)) }, 15000)
    pending.set(id, { resolve, reject, timer })
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
  })
}
try {
  const keyPath = join(home, 'tls-key.pem'), certPath = join(home, 'tls-cert.pem')
  const certificate = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=ua-pro-fixture.invalid', '-addext', 'subjectAltName=DNS:ua-pro-fixture.invalid'], { cwd: home, encoding: 'utf8', timeout: 15000, windowsHide: true })
  if (certificate.error || certificate.status !== 0) throw new Error('Local TLS fixture certificate generation failed')
  upstream = httpsServer({ key: await readFile(keyPath), cert: await readFile(certPath) }, (req, res) => {
    requests.push({ path: req.url, method: req.method, authorization: req.headers.authorization, user: req.headers['new-api-user'], proxied: proxyPorts.has(req.socket.remotePort) })
    res.setHeader('content-type', 'application/json')
    const send = data => res.end(JSON.stringify(data))
    if (req.url === '/v1/models') return send({ data: [{ id: 'gpt-proxy-fixture' }, { id: 'claude-proxy-fixture' }] })
    if (req.url === '/api/user/self') return send({ success: true, data: { id: 17, quota: 12000, used_quota: 3000, request_count: 3 } })
    if (req.url === '/api/status') return send({ success: true, data: { checkin_enabled: true, turnstile_check: false } })
    if (req.url.startsWith('/api/user/checkin?month=')) return send({ success: true, data: { enabled: true, stats: { checked_in_today: checkedIn, records: [] } } })
    if (req.url === '/api/user/checkin' && req.method === 'POST') {
      checkedIn = true
      return send({ success: true, data: { checkin_date: new Date().toISOString().slice(0, 10), quota_awarded: 1000 } })
    }
    res.statusCode = 404; send({})
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  proxy = httpServer((_req, res) => { res.writeHead(405); res.end() })
  proxy.on('connect', (req, socket, head) => {
    if (req.url !== 'ua-pro-fixture.invalid:443') return socket.destroy()
    tunnelCount++
    const target = connect(upstream.address().port, '127.0.0.1', () => {
      proxyPorts.add(target.localPort)
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) target.write(head)
      socket.pipe(target); target.pipe(socket)
    })
    for (const stream of [socket, target]) { sockets.add(stream); stream.on('close', () => sockets.delete(stream)); stream.on('error', () => { socket.destroy(); target.destroy() }) }
  })
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  const proxyURL = `http://127.0.0.1:${proxy.address().port}`
  const accounts = createAccountManager({ path: join(home, 'accounts.json') })
  const siteAccount = await accounts.save({ name: 'Bound site fixture', siteUrl: 'https://ua-pro-fixture.invalid', userId: '17', authMode: 'token', accessToken: 'site-only-fixture-token', checkinProtocol: 'checkin', quotaPerUnit: 1000, schedule: { enabled: false } })
  assert.equal(siteAccount.proxyUrl, '')
  const store = createUAStore(join(home, 'ua-pro.json'))
  await store.initialize()
  const { connection } = await store.saveConnection({ connection: { name: 'Proxy fixture', baseURL: 'https://ua-pro-fixture.invalid/v1', protocol: 'auto', models: [], newApiAccountId: siteAccount.id, auth: { source: 'stored', mode: 'api-key', key: 'proxy-only-fixture-key' } } })
  const modelsPath = join(home, 'models.json'), authPath = join(home, 'plugin-auth.json')
  await writeFile(modelsPath, '{}')
  const guardPath = join(home, 'network-guard.mjs')
  await writeFile(guardPath, `
    const original = globalThis.fetch
    globalThis.fetch = Object.assign((input, init) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
      if (url.origin !== 'https://ua-pro-fixture.invalid' || init?.proxy !== ${JSON.stringify(proxyURL)}) {
        console.error('UA_FIXTURE_BLOCKED_NETWORK', url.origin === 'https://ua-pro-fixture.invalid' ? url.pathname : 'unexpected-origin')
        throw new Error('Fixture blocks requests outside its own loopback proxy')
      }
      return original(input, init)
    }, original)
  `)
  const env = { ...process.env }
  for (const name of Object.keys(env)) if (/^(ANTHROPIC|CLAUDE|CODEX|OPENAI|MAGPIE|XDG|UA_PRO)_|^(NODE_OPTIONS|BUN_OPTIONS|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED)$/i.test(name)) delete env[name]
  Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TMP: home, TEMP: home, TMPDIR: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, UA_PRO_FILE: store.path, MAGPIE_CLAUDE_PROFILE_FILE: join(home, 'profile.json'), BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(home, 'bun-cache'), NODE_EXTRA_CA_CERTS: certPath })
  child = spawn(bun, ['--preload', guardPath, resolve(host)], { cwd: home, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-16000) })
  const rejectAll = error => { for (const task of pending.values()) { clearTimeout(task.timer); task.reject(error) } pending.clear() }
  child.on('error', rejectAll)
  child.on('exit', () => rejectAll(new Error('Host stopped: ' + stderr.slice(-1000))))
  lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    let frame
    try { frame = JSON.parse(line) } catch { return rejectAll(new Error('Invalid host RPC output')) }
    const task = pending.get(frame.id)
    if (!task || (!frame.error && !Object.hasOwn(frame, 'result'))) return
    clearTimeout(task.timer); pending.delete(frame.id)
    if (frame.error) task.reject(new Error(frame.error.message)); else task.resolve(frame.result)
  })
  await rpc('init', { authPath, modelsDevPath: modelsPath, directory: home, config: {}, prefer: {}, options: {}, plugins: [{ spec: 'ua-pro-proxy-test', target: root, options: { uaFile: store.path, profileFile: join(home, 'profile.json') } }] })
  const savedAuth = JSON.parse(await readFile(authPath, 'utf8'))
  const account = Object.keys(savedAuth).find(key => savedAuth[key].metadata?.uaConnectionId === connection.id)
  assert.ok(account)
  const providers = await rpc('providers', { proxies: { 'ua-pro': { [account]: proxyURL } } })
  const provider = providers.find(item => item.id === 'ua-pro')
  assert.deepEqual(provider.models.map(model => model.id).sort(), ['claude-proxy-fixture', 'gpt-proxy-fixture'])
  const discovered = requests.length
  assert.ok(discovered > 0)
  const management = await rpc('authorize', { provider: 'ua-pro', method: 1, inputs: {}, account: 'new', proxy: 'direct' })
  const url = new URL(management.url)
  const state = await fetch(new URL('api/pro/state', url)).then(response => response.json())
  assert.equal(state.modelCatalogs[connection.id].source, 'host-cache')
  assert.equal(state.connections[0].newApiAccountId, siteAccount.id)
  const response = await fetch(new URL('api/pro/connections/models', url), { method: 'POST', headers: { origin: url.origin, 'content-type': 'application/json' }, body: JSON.stringify({ operationId: 'proxy-refresh', connection: state.connections[0], confirmNetwork: true }) })
  const result = await response.json()
  assert.equal(response.status, 200, JSON.stringify(result))
  assert.equal(result.source, 'upstream', JSON.stringify(result))
  assert.equal(result.cached, false)
  assert.equal(requests.length, discovered + 1)
  assert.ok(tunnelCount > 0)
  assert.ok(requests.every(item => item.path === '/v1/models' && item.authorization === 'Bearer proxy-only-fixture-key'))
  assert.ok(!JSON.stringify(result).includes('proxy-only-fixture-key'))
  console.log('PASS real Bun host: account proxy discovery and direct-context management refresh use the same local TLS proxy')
  const beforeDirect = requests.length
  const direct = await rpc('usage', { provider: 'ua-pro', account, proxy: 'direct' })
  assert.ok(direct.error, 'Unproxied bound-site usage must fail without leaving the fixture')
  assert.equal(requests.length, beforeDirect)
  assert.ok(stderr.includes('UA_FIXTURE_BLOCKED_NETWORK'))
  const blocked = () => stderr.split('\n').filter(line => line.startsWith('UA_FIXTURE_BLOCKED_NETWORK ')).map(line => line.trim().slice('UA_FIXTURE_BLOCKED_NETWORK '.length))
  async function boundRPCs(label, hostProxy) {
    const before = requests.length, blockedBefore = blocked().length
    const usage = await rpc('usage', { provider: 'ua-pro', account, proxy: hostProxy })
    assert.equal(usage.error, '', `${label}: ${JSON.stringify(usage)}`)
    assert.ok(usage.balance, `${label}: bound site balance is present`)
    assert.ok(requests.slice(before).some(item => item.path === '/api/user/self'))
    const beforeCheckin = requests.length
    const checkin = await rpc('checkin', { provider: 'ua-pro', account, proxy: hostProxy })
    assert.equal(checkin.outcome, 'claimed', `${label}: ${JSON.stringify(checkin)}`)
    assert.equal(checkin.credit, 1)
    assert.equal(requests.slice(beforeCheckin).filter(item => item.path === '/api/user/checkin' && item.method === 'POST').length, 1)
    const siteRequests = requests.slice(before)
    assert.ok(siteRequests.every(item => item.proxied))
    assert.ok(siteRequests.filter(item => item.path.startsWith('/api/user/')).every(item => item.authorization === 'Bearer site-only-fixture-token' && item.user === '17'))
    assert.ok(!JSON.stringify({ usage, checkin }).includes('site-only-fixture-token'))
    const rejected = blocked().slice(blockedBefore)
    assert.ok(rejected.every(path => path === '/v1/models'), `${label}: no site or unexpected-origin request bypassed the proxy; ${rejected.join(', ')}`)
    console.log(`PASS real Bun host RPC: ${label}; usage and checkin reached the local TLS proxy (${siteRequests.filter(item => item.path.startsWith('/api/')).length} site requests; ${rejected.length} direct model probes blocked)`)
  }
  await boundRPCs('RPC proxy with blank site proxy', proxyURL)
  await accounts.save({ ...await accounts.get(siteAccount.id), proxyUrl: proxyURL })
  checkedIn = false
  await boundRPCs('explicit site proxy overrides RPC direct', 'direct')
  console.log('NOTE RPC proxy values were supplied by this fixture; Magpie Go GUI forwarding was not exercised')
  await fetch(new URL('api/cancel', url), { method: 'POST', headers: { origin: url.origin, 'content-type': 'application/json' }, body: '{}' })
} finally {
  for (const task of pending.values()) clearTimeout(task.timer)
  lines?.close()
  if (child && child.exitCode === null) {
    const exited = new Promise(resolve => child.once('exit', resolve))
    child.kill()
    await Promise.race([exited, new Promise(resolve => { const timer = setTimeout(resolve, 3000); timer.unref() })])
    child.stdout?.destroy(); child.stderr?.destroy()
  }
  for (const socket of sockets) socket.destroy()
  for (const server of [proxy, upstream]) if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
  await rm(home, { recursive: true, force: true })
}
