// Loopback fixture for per-account proxies: an HTTPS New API site that only a local CONNECT proxy can reach.
// Usage: node scripts/ua-account-proxy-fixture.mjs <empty folder inside runtime/scratch> [--runtime <bun or node executable>]
// The site and the proxy stay in this Node process (Bun's node:http cannot answer CONNECT). The management page
// runs in a child of the chosen runtime, so NODE_EXTRA_CA_CERTS can make it trust the throwaway certificate.
import { spawn, spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createServer as httpServer } from 'node:http'
import { createServer as httpsServer } from 'node:https'
import { connect } from 'node:net'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const SITE = 'site.ua-proxy.invalid'
const TOKEN = 'proxy-fixture-token'
const scratch = fileURLToPath(new URL('../runtime/scratch/', import.meta.url))
const args = process.argv.slice(2)
const root = resolve(args[0] ?? '')
const scope = relative(scratch, root)
if (!scope || scope.startsWith('..') || isAbsolute(scope)) throw new Error('Use an isolated fixture folder inside runtime/scratch')

if (args.includes('--serve')) {
  const { createAccountManager } = await import('../src/accounts.mjs')
  const { createProfileStore } = await import('../src/store.mjs')
  const { createUAStore } = await import('../src/ua-store.mjs')
  const { createUAService } = await import('../src/ua-service.mjs')
  const { startSetupServer } = await import('../src/setup-server.mjs')
  const store = createUAStore(join(root, 'ua-pro.json'))
  const legacyStore = createProfileStore(join(root, 'profile.json'))
  const accountManager = createAccountManager({ path: join(root, 'accounts.json') })
  const uaService = createUAService({ store, legacyStore, accountManager, runtime: () => ({ mode: 'standalone', storagePath: store.path, observed: [] }) })
  const session = await startSetupServer({ store: legacyStore, accountManager, uaService, finishOnSave: false, timeoutMs: 30 * 60 * 1000, shutdownDelayMs: 0, saveRecoveryGraceMs: 0 })
  console.log(JSON.stringify({ url: session.url, runtime: process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}` }))
  const stop = () => { void session.close() }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  await session.finished
  await session.close()
} else {
  const runtime = args.includes('--runtime') ? args[args.indexOf('--runtime') + 1] : process.execPath
  const stats = { sni: [], self: 0, status: 0, checkinGet: 0, checkinPost: 0, rejectedAuth: 0, tunnels: [], refused: [] }
  const sockets = new Set()
  const track = socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {}) }
  let site, proxy, child, closing
  const close = () => closing ??= (async () => {
    child?.kill()
    for (const socket of sockets) socket.destroy()
    for (const server of [proxy, site]) if (server) { server.closeAllConnections?.(); await new Promise(done => server.close(() => done())) }
  })()
  try {
    const key = join(root, 'site-key.pem'), cert = join(root, 'site-cert.pem')
    const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', `/CN=${SITE}`, '-addext', `subjectAltName=DNS:${SITE}`], { cwd: root, encoding: 'utf8', timeout: 15000, windowsHide: true })
    if (made.error || made.status !== 0) throw new Error('openssl could not create the fixture certificate')
    let checked = false, quota = 2500000
    site = httpsServer({ key: await readFile(key), cert: await readFile(cert) }, (req, res) => {
      const url = new URL(req.url, `https://${SITE}`)
      const today = new Date().toISOString().slice(0, 10)
      stats.sni.push(req.socket.servername ?? null)
      res.setHeader('content-type', 'application/json')
      if (req.headers.authorization !== `Bearer ${TOKEN}` || req.headers['new-api-user'] !== '7') { stats.rejectedAuth++; res.statusCode = 401; return res.end('{"success":false,"message":"fixture credentials required"}') }
      if (url.pathname === '/api/user/self') { stats.self++; return res.end(JSON.stringify({ success: true, data: { id: 7, quota, used_quota: 500000, request_count: 4 } })) }
      if (url.pathname === '/api/status') { stats.status++; return res.end('{"success":true,"data":{"turnstile_check":false,"checkin_enabled":true}}') }
      if (url.pathname === '/api/user/checkin' && req.method === 'GET') { stats.checkinGet++; return res.end(JSON.stringify({ success: true, data: { enabled: true, stats: { checked_in_today: checked, records: checked ? [{ checkin_date: today, quota_awarded: 500000 }] : [] } } })) }
      if (url.pathname === '/api/user/checkin' && req.method === 'POST') { stats.checkinPost++; checked = true; quota += 500000; return res.end(JSON.stringify({ success: true, data: { checkin_date: today, quota_awarded: 500000 } })) }
      res.statusCode = 404
      res.end('{}')
    })
    await new Promise(done => site.listen(0, '127.0.0.1', done))
    proxy = httpServer((req, res) => {
      if (req.url === '/fixture-stats') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(stats)) }
      // A shell cannot always deliver SIGTERM to a Windows process; this stops the site, proxy and page together.
      if (req.url === '/fixture-stop') { res.end('stopping'); return void close() }
      stats.refused.push(`${req.method} ${req.url}`)
      res.writeHead(502)
      res.end()
    })
    proxy.on('connect', (req, socket, head) => {
      track(socket)
      if (req.url !== `${SITE}:443`) { stats.refused.push(`CONNECT ${req.url}`); return socket.end('HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n') }
      stats.tunnels.push(req.url)
      const upstream = connect(site.address().port, '127.0.0.1', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length) upstream.write(head)
        socket.pipe(upstream).pipe(socket)
      })
      track(upstream)
      upstream.on('close', () => socket.destroy())
      socket.on('close', () => upstream.destroy())
    })
    await new Promise(done => proxy.listen(0, '127.0.0.1', done))
    const env = { ...process.env }
    for (const name of Object.keys(env)) if (/^(ANTHROPIC|CLAUDE|CODEX|OPENAI|MAGPIE|XDG|UA_PRO)_|^(NODE_OPTIONS|BUN_OPTIONS|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|NODE_USE_ENV_PROXY)$/i.test(name)) delete env[name]
    Object.assign(env, { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TMP: root, TEMP: root, TMPDIR: root, NODE_EXTRA_CA_CERTS: cert, BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(root, 'bun-cache') })
    child = spawn(runtime, [fileURLToPath(import.meta.url), root, '--serve'], { cwd: root, env, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
    const ready = await new Promise((done, fail) => {
      child.once('error', fail)
      child.once('exit', code => fail(new Error(`management page exited with ${code}`)))
      createInterface({ input: child.stdout }).once('line', line => done(JSON.parse(line)))
    })
    const proxyUrl = `http://127.0.0.1:${proxy.address().port}`
    console.log(JSON.stringify({ accounts: new URL('accounts', ready.url).href, runtime: ready.runtime, pid: child.pid, siteUrl: `https://${SITE}`, userId: '7', token: TOKEN, proxyUrl, stats: `${proxyUrl}/fixture-stats`, stop: `${proxyUrl}/fixture-stop` }))
    process.once('SIGTERM', () => { void close() })
    process.once('SIGINT', () => { void close() })
    await new Promise(done => child.once('exit', done))
  } finally { await close() }
}
