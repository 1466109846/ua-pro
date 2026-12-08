// Real Magpie v0.1.5739 Bun RPC password-save acceptance. Run with Node.
// Usage: node scripts/ua-host-password-smoke.mjs [host.js] [bun.exe]
// Only this fixture's private scratch files are written. Output is booleans/counts.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const scriptPath = fileURLToPath(import.meta.url)
const delay = ms => new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref() })

// A JS runtime tripwire for the known host, not an OS firewall.
async function installGuard() {
  const origin = process.env.UA_HOST_PASSWORD_MOCK_ORIGIN
  const endpoint = new URL(origin)
  const block = () => { process.stderr.write('UA_PASSWORD_NETWORK_BLOCKED\n'); throw new Error('Fixture network blocked') }
  const checkURL = input => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    if (url.origin !== origin || url.username || url.password) block()
  }
  const checkSocket = (host, port) => {
    if (host !== '127.0.0.1' || Number(port) !== Number(endpoint.port)) block()
  }
  const nativeFetch = globalThis.fetch
  globalThis.fetch = Object.assign((input, options = {}) => {
    checkURL(input)
    if (options.proxy) block()
    return nativeFetch(input, { ...options, redirect: 'manual' })
  }, nativeFetch)
  const net = (await import('node:net')).default
  const connectSocket = net.Socket.prototype.connect
  net.Socket.prototype.connect = function (...args) {
    const a = Array.isArray(args[0]) ? args[0] : args
    const value = a[0]
    checkSocket(value && typeof value === 'object' ? value.host ?? value.hostname : a[1], value && typeof value === 'object' ? value.port : value)
    return connectSocket.apply(this, args)
  }
  const dns = (await import('node:dns')).default
  for (const name of ['lookup', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'reverse']) {
    if (typeof dns[name] === 'function') {
      const original = dns[name].bind(dns)
      dns[name] = (host, ...args) => { if (host !== '127.0.0.1') block(); return original(host, ...args) }
    }
    if (typeof dns.promises?.[name] === 'function') {
      const original = dns.promises[name].bind(dns.promises)
      dns.promises[name] = async (host, ...args) => { if (host !== '127.0.0.1') block(); return original(host, ...args) }
    }
  }
  const http2 = (await import('node:http2')).default
  const connectH2 = http2.connect.bind(http2)
  http2.connect = (url, ...args) => { checkURL(url); return connectH2(url, ...args) }
  const tls = (await import('node:tls')).default
  tls.connect = block
  if (typeof globalThis.WebSocket === 'function') {
    const WS = globalThis.WebSocket
    globalThis.WebSocket = class extends WS { constructor(url, ...args) { checkURL(url); super(url, ...args) } }
  }
  if (typeof Bun.connect === 'function') {
    const connect = Bun.connect.bind(Bun)
    Bun.connect = options => { checkSocket(options.hostname ?? options.host, options.port); return connect(options) }
  }
  if (typeof Bun.udpSocket === 'function') Bun.udpSocket = block
  if (typeof Bun.serve === 'function') {
    const serve = Bun.serve.bind(Bun)
    Bun.serve = options => { if (options.hostname !== '127.0.0.1') block(); return serve(options) }
  }
  for (const name of ['spawn', 'spawnSync']) Bun[name] = block
  const cp = (await import('node:child_process')).default
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) cp[name] = block

  // Ensure the guard rejects an off-fixture URL before DNS or a connection.
  let rejected = false
  try { await globalThis.fetch('https://ua-host-password-denied.invalid/') } catch { rejected = true }
  if (!rejected) throw new Error('Network guard self-test failed')
  const NativeDate = Date
  const offset = Number(process.env.UA_HOST_PASSWORD_CLOCK_OFFSET)
  if (![0, 86400000].includes(offset)) throw new Error('Invalid fixture clock offset')
  globalThis.Date = class extends NativeDate {
    constructor(...args) { super(...(args.length ? args : [NativeDate.now() + offset])) }
    static now() { return NativeDate.now() + offset }
  }
  process.stderr.write('UA_PASSWORD_GUARD_READY\n')
}

async function run() {
  const hostPath = resolve(process.argv[2] ?? 'D:/TEST/magpie-v0.1.5739/internal/plugin/host.js')
  const bunPath = resolve(process.argv[3] ?? 'D:/Program/node/node_global/node_modules/bun/bin/bun.exe')
  const oldPassword = 'ua-host-password-old-fixture'
  const newPassword = 'POST'
  const username = 'ua-host-password-fixture'
  const passwords = [oldPassword, newPassword]
  const containsPassword = value => passwords.some(password => String(value).includes(password))
  const evidence = { pass: false, realBunFile: false, hostFile: false, scratchCreated: false, setupCompleted: false,
    initialHostStarted: false, passwordSaveChecked: false, beforeRestartChecked: false, restartStarted: false,
    afterRestartChecked: false, rpcError: false, rpcTimeout: false, invalidRPC: false, spawnError: false,
    hostOutputHasPassword: false, guardReadyCount: 0, blockedNetworkCount: 0, unexpectedRequestCount: 0,
    hostStartCount: 0, hostStoppedCount: 0, loginCount: 0, newPasswordCount: 0, oldPasswordCount: 0,
    unexpectedPasswordCount: 0, allChildrenStopped: true, loopbackClosed: true, scratchRemoved: false }
  const ensure = (value, key) => { evidence[key] = Boolean(value); if (!value) throw new Error('Fixture check failed') }
  let taskdir, home, server, currentHost, hostDigest
  const sockets = new Set(), hosts = [], logins = []
  let siteRequests = 0, balanceRequests = 0, managementOrigin
  let authPath, modelsPath, uaFile, profileFile, accountsPath

  class HostProcess {
    constructor(env) { this.env = env; this.pending = new Map(); this.sequence = 0; this.closed = false; this.tails = { stdout: '', stderr: '' }; this.readyCount = 0; this.blockedCount = 0 }
    scan(channel, chunk) {
      const text = this.tails[channel] + chunk.toString('utf8')
      if (containsPassword(text)) evidence.hostOutputHasPassword = true
      this.tails[channel] = text.slice(-Math.max(...passwords.map(value => value.length)))
      if (channel === 'stderr') {
        this.stderr = (this.stderr ?? '') + chunk.toString('utf8')
        this.readyCount = this.stderr.split('UA_PASSWORD_GUARD_READY\n').length - 1
        this.blockedCount = this.stderr.split('UA_PASSWORD_NETWORK_BLOCKED\n').length - 1
      }
    }
    rejectAll() {
      for (const task of this.pending.values()) { clearTimeout(task.timer); task.reject(new Error('Host RPC failed')) }
      this.pending.clear()
    }
    async start() {
      this.child = spawn(bunPath, ['--preload', scriptPath, hostPath], { cwd: home, env: this.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      evidence.hostStartCount++
      evidence.allChildrenStopped = false
      this.done = new Promise(resolve => this.child.once('close', () => { this.closed = true; evidence.hostStoppedCount++; this.rejectAll(); resolve() }))
      this.child.once('error', () => { evidence.spawnError = true; this.rejectAll() })
      this.child.once('exit', () => this.rejectAll())
      this.child.stdin.on('error', () => { evidence.rpcError = true; this.rejectAll() })
      this.child.stdout.on('data', chunk => this.scan('stdout', chunk))
      this.child.stderr.on('data', chunk => this.scan('stderr', chunk))
      this.lines = createInterface({ input: this.child.stdout })
      this.lines.on('line', line => {
        let frame
        try { frame = JSON.parse(line) } catch { evidence.invalidRPC = true; this.rejectAll(); return }
        const task = this.pending.get(frame.id)
        if (!task || (!frame.error && !Object.hasOwn(frame, 'result'))) return
        clearTimeout(task.timer); this.pending.delete(frame.id)
        if (frame.error) { evidence.rpcError = true; task.reject(new Error('Host RPC rejected')) } else task.resolve(frame.result)
      })
      const result = await this.rpc('init', { authPath, modelsDevPath: modelsPath, directory: home, config: {}, prefer: {}, options: {},
        plugins: [{ spec: 'ua-pro-password-smoke', target: workspace, options: { uaFile, profileFile } }] })
      ensure(Array.isArray(result?.plugins) && result.plugins.length === 1 && result.plugins.every(plugin => !plugin.error), 'pluginInitOK')
      ensure(this.readyCount === 1, 'preloadGuardReady')
    }
    rpc(method, params = {}) {
      if (this.closed || !this.child) return Promise.reject(new Error('Host is not running'))
      const id = ++this.sequence
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { this.pending.delete(id); evidence.rpcTimeout = true; reject(new Error('Host RPC timed out')) }, 20000)
        this.pending.set(id, { resolve, reject, timer })
        this.child.stdin.write(JSON.stringify({ id, method, params }) + '\n', error => { if (error) { evidence.rpcError = true; this.rejectAll() } })
      })
    }
    async stop() {
      if (!this.child || this.closed) return
      this.rejectAll()
      try { this.child.kill() } catch {}
      await Promise.race([this.done, delay(5000)])
      if (!this.closed) { try { this.child.kill('SIGKILL') } catch {}; await Promise.race([this.done, delay(3000)]) }
      if (!this.closed) throw new Error('Host did not close; keep scratch')
      this.lines?.close()
    }
  }

  async function request(base, route, body) {
    const url = new URL(route, new URL('.', base))
    if (url.origin !== managementOrigin || url.hostname !== '127.0.0.1') throw new Error('Management request outside fixture')
    const response = await fetch(url, { method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: body === undefined ? {} : { 'content-type': 'application/json', origin: url.origin }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await response.text()
    ensure(!containsPassword(text), 'managementResponsesRedacted')
    return { status: response.status, body: JSON.parse(text) }
  }
  async function hostAccount() {
    const raw = await readFile(authPath, 'utf8')
    ensure(!containsPassword(raw) && !/"password"\s*:/i.test(raw), 'hostAuthHasNoSitePassword')
    const entries = Object.entries(JSON.parse(raw)).filter(([, auth]) => auth?.metadata?.uaConnectionId === evidenceConnection.id)
    ensure(entries.length === 1, 'oneBoundHostAccount')
    return entries[0][0]
  }
  let evidenceConnection
  async function checkin(host, account, prefix) {
    const before = logins.length
    const result = await host.rpc('checkin', { provider: 'ua-pro', account, proxy: 'direct' })
    ensure(!containsPassword(JSON.stringify(result)), `${prefix}RPCResultRedacted`)
    ensure(result?.outcome === 'claimed', `${prefix}CheckinClaimed`)
    const captured = logins.slice(before)
    evidence[`${prefix}LoginCount`] = captured.length
    evidence[`${prefix}NewPasswordCount`] = captured.filter(item => item.newPassword).length
    evidence[`${prefix}OldPasswordCount`] = captured.filter(item => item.oldPassword).length
    ensure(captured.length === 1 && captured.every(item => item.newPassword && !item.oldPassword && item.validUsername), `${prefix}OnlyNewPassword`)
  }

  try {
    const bunInfo = await lstat(bunPath)
    ensure(bunInfo.isFile() && !bunInfo.isSymbolicLink(), 'realBunFile')
    const hostInfo = await lstat(hostPath)
    ensure(hostInfo.isFile() && !hostInfo.isSymbolicLink(), 'hostFile')
    hostDigest = createHash('sha256').update(await readFile(hostPath)).digest('hex')
    ensure(oldPassword !== newPassword && newPassword.length > 0, 'distinctVirtualPasswords')
    const scratchRoot = join(workspace, 'runtime', 'scratch')
    await mkdir(scratchRoot, { recursive: true })
    taskdir = await mkdtemp(join(scratchRoot, 'ua-host-password-'))
    evidence.scratchCreated = true
    home = join(taskdir, 'home')
    await mkdir(home)
    accountsPath = join(home, 'accounts.json'); uaFile = join(home, 'ua-pro.json'); profileFile = join(home, 'profile.json')
    authPath = join(home, 'plugin-auth.json'); modelsPath = join(home, 'models.json')
    await writeFile(modelsPath, '{}\n')
    await writeFile(profileFile, '{}\n')
    server = createServer(async (req, res) => {
      siteRequests++
      const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json', connection: 'close' }); res.end(JSON.stringify(body)) }
      try {
        let text = ''
        for await (const chunk of req) { text += chunk.toString('utf8'); if (text.length > 65536) throw new Error('Fixture request too large') }
        const path = new URL(req.url, 'http://127.0.0.1').pathname
        if (path === '/v1/models' && req.method === 'GET') return send(200, { data: [{ id: 'gpt-password-fixture' }] })
        if (path === '/api/user/login' && req.method === 'POST') {
          const body = JSON.parse(text)
          const observed = { newPassword: body.password === newPassword, oldPassword: body.password === oldPassword, validUsername: body.username === username }
          logins.push(observed)
          if (!observed.newPassword || !observed.validUsername) return send(401, { success: false, message: 'incorrect password' })
          res.setHeader('set-cookie', 'session=password-fixture-session; Path=/; HttpOnly')
          return send(200, { success: true, data: { id: 17, checked_in: true } })
        }
        if (path === '/api/user/self' && req.method === 'GET') {
          balanceRequests++
          if (req.headers.cookie !== 'session=password-fixture-session' || req.headers['new-api-user'] !== '17') return send(401, { success: false })
          return send(200, { success: true, data: { id: 17, quota: 12000, used_quota: 3000, request_count: 2 } })
        }
        evidence.unexpectedRequestCount++
        send(404, { success: false })
      } catch { evidence.unexpectedRequestCount++; if (!res.headersSent) send(500, { success: false }); else res.destroy() }
    })
    server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
    evidence.loopbackClosed = false
    const mockOrigin = `http://127.0.0.1:${server.address().port}`
    const { createAccountManager } = await import(pathToFileURL(join(workspace, 'src/accounts.mjs')).href)
    const { createUAStore } = await import(pathToFileURL(join(workspace, 'src/ua-store.mjs')).href)
    const manager = createAccountManager({ path: accountsPath })
    const siteAccount = await manager.save({ name: 'Password fixture', siteUrl: mockOrigin, siteType: 'agentrouter', userId: '17', username,
      password: oldPassword, authMode: 'cookie', checkinEnabled: true, schedule: { enabled: false } })
    const seeded = JSON.parse(await readFile(accountsPath, 'utf8'))
    ensure(seeded.accounts.length === 1 && seeded.accounts[0].password === oldPassword, 'seededOldPassword')
    const store = createUAStore(uaFile)
    await store.initialize()
    const { connection } = await store.saveConnection({ connection: { name: 'Password bound connection', baseURL: `${mockOrigin}/v1`, protocol: 'auto',
      models: ['gpt-password-fixture'], newApiAccountId: siteAccount.id, auth: { source: 'stored', mode: 'api-key', key: 'ua-password-model-fixture' } } })
    evidenceConnection = connection
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(name)))
    Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TMP: home, TEMP: home, TMPDIR: home,
      XDG_CONFIG_HOME: join(home, 'xdg-config'), XDG_CACHE_HOME: join(home, 'xdg-cache'), XDG_DATA_HOME: join(home, 'xdg-data'),
      XDG_STATE_HOME: join(home, 'xdg-state'), XDG_RUNTIME_DIR: join(home, 'xdg-runtime'), UA_PRO_FILE: uaFile,
      MAGPIE_CLAUDE_PROFILE_FILE: profileFile, BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(home, 'bun-cache'),
      UA_HOST_PASSWORD_PRELOAD: '1', UA_HOST_PASSWORD_MOCK_ORIGIN: mockOrigin, UA_HOST_PASSWORD_CLOCK_OFFSET: '0' })
    for (const dir of ['xdg-config', 'xdg-cache', 'xdg-data', 'xdg-state', 'xdg-runtime', 'bun-cache']) await mkdir(join(home, dir))
    evidence.setupCompleted = true
    currentHost = new HostProcess(env); hosts.push(currentHost)
    await currentHost.start(); evidence.initialHostStarted = true
    const account = await hostAccount()
    const management = await currentHost.rpc('authorize', { provider: 'ua-pro', method: 1, inputs: {}, account: 'new', proxy: 'direct' })
    const managementURL = new URL(management.url)
    ensure(managementURL.hostname === '127.0.0.1' && managementURL.protocol === 'http:', 'managementLoopback')
    managementOrigin = managementURL.origin
    const listed = await request(managementURL, 'api/accounts')
    ensure(listed.status === 200 && listed.body.accounts?.length === 1, 'managementAccountsRead')
    const current = listed.body.accounts[0]
    ensure(current.id === siteAccount.id && typeof current.revision === 'string' && Boolean(current.revision), 'currentRevisionRead')
    ensure(listed.body.connections?.some(item => item.id === connection.id && item.newApiAccountId === siteAccount.id), 'managementBindingRead')
    const saved = await request(managementURL, 'api/accounts/save', { account: { ...current, password: newPassword }, expectedRevision: current.revision, clearSecrets: [] })
    ensure(saved.status === 200, 'saveHTTP200')
    ensure(saved.body.account?.id === current.id && saved.body.account.password === '' && saved.body.account.secrets?.password === true, 'saveReplyRedacted')
    ensure(saved.body.account.revision !== current.revision, 'saveRevisionChanged')
    const stored = JSON.parse(await readFile(accountsPath, 'utf8'))
    ensure(stored.accounts.length === 1 && stored.accounts[0].password === newPassword, 'savedPasswordIsNew')
    ensure(stored.accounts[0].revision === saved.body.account.revision, 'savedRevisionMatchesReply')
    ensure(logins.length === 0, 'saveDidNotSendLogin')
    evidence.passwordSaveChecked = true
    await checkin(currentHost, account, 'beforeRestart')
    await hostAccount()
    evidence.beforeRestartChecked = true
    await currentHost.stop()
    ensure(currentHost.closed, 'firstHostClosedBeforeRestart')
    const persisted = JSON.parse(await readFile(accountsPath, 'utf8'))
    ensure(persisted.accounts[0].password === newPassword, 'newPasswordPersistedAfterStop')
    const restartEnv = { ...env, UA_HOST_PASSWORD_CLOCK_OFFSET: '86400000' }
    currentHost = new HostProcess(restartEnv); hosts.push(currentHost)
    await currentHost.start(); evidence.restartStarted = true
    const restartedAccount = await hostAccount()
    ensure(restartedAccount === account, 'restartAccountBindingPreserved')
    await checkin(currentHost, restartedAccount, 'afterRestart')
    await hostAccount()
    ensure(JSON.parse(await readFile(accountsPath, 'utf8')).accounts[0].password === newPassword, 'newPasswordPersistedAfterRestart')
    ensure(balanceRequests === 2, 'bothCheckinsRefreshedBalance')
    ensure(evidence.unexpectedRequestCount === 0, 'onlyExpectedMockRoutes')
    ensure(!evidence.hostOutputHasPassword, 'hostOutputRedacted')
    evidence.afterRestartChecked = true
    evidence.pass = true
  } catch {
    evidence.pass = false
    process.exitCode = 1
  } finally {
    for (const host of hosts) { try { await host.stop() } catch { evidence.pass = false; process.exitCode = 1 } }
    evidence.allChildrenStopped = hosts.every(host => host.closed)
    evidence.guardReadyCount = hosts.reduce((total, host) => total + host.readyCount, 0)
    evidence.blockedNetworkCount = hosts.reduce((total, host) => total + host.blockedCount, 0)
    evidence.loginCount = logins.length
    evidence.newPasswordCount = logins.filter(item => item.newPassword).length
    evidence.oldPasswordCount = logins.filter(item => item.oldPassword).length
    evidence.unexpectedPasswordCount = logins.filter(item => !item.newPassword && !item.oldPassword).length
    evidence.siteRequestCount = siteRequests
    evidence.balanceRequestCount = balanceRequests
    if (server) {
      const closed = new Promise(resolve => server.close(() => { evidence.loopbackClosed = true; resolve() }))
      for (const socket of sockets) socket.destroy()
      server.closeAllConnections()
      await Promise.race([closed, delay(3000)])
    }
    if (hostDigest) {
      try { evidence.hostSourceUnchanged = createHash('sha256').update(await readFile(hostPath)).digest('hex') === hostDigest }
      catch { evidence.hostSourceUnchanged = false }
    }
    if (taskdir && evidence.allChildrenStopped && evidence.loopbackClosed) {
      const inspect = async path => {
        const info = await lstat(path)
        if (info.isSymbolicLink()) throw new Error('Refuse scratch cleanup through a link')
        if (info.isDirectory()) for (const name of await readdir(path)) await inspect(join(path, name))
      }
      try { await inspect(taskdir); await rm(taskdir, { recursive: true, force: true }); evidence.scratchRemoved = true }
      catch { evidence.pass = false; process.exitCode = 1 }
    }
    if (!evidence.allChildrenStopped || !evidence.loopbackClosed || !evidence.scratchRemoved || !evidence.hostSourceUnchanged || evidence.hostOutputHasPassword
      || evidence.guardReadyCount !== hosts.length || evidence.blockedNetworkCount !== hosts.length) { evidence.pass = false; process.exitCode = 1 }
    console.log(JSON.stringify(evidence, null, 2))
  }
}

if (typeof Bun !== 'undefined' && process.env.UA_HOST_PASSWORD_PRELOAD === '1') await installGuard()
else await run()
