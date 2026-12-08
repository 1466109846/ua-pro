import { createServer } from 'node:http'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createProfileStore } from '../src/store.mjs'
import { createAccountManager } from '../src/accounts.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { createUAService } from '../src/ua-service.mjs'
import { startSetupServer } from '../src/setup-server.mjs'

const scratch = fileURLToPath(new URL('../runtime/scratch/', import.meta.url))
const root = resolve(process.argv[2] ?? '')
const scope = relative(scratch, root)
if (!scope || scope.startsWith('..') || isAbsolute(scope)) throw new Error('Use an isolated fixture folder inside runtime/scratch')
const counts = { self: 0, login: 0, checkin: 0, cookieOnModels: 0, keyUsage: 0 }
let checked = false, loggedIn = false
const at = '2026-11-12T12:00:00.000Z'
let upstream, session, closing
const close = () => closing ??= (async () => { await session?.close(); if (upstream) { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)) } })()
try {
  upstream = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8')
    const url = new URL(req.url, 'http://127.0.0.1')
    res.setHeader('content-type', 'application/json')
    if (url.pathname === '/fixture-stats') return res.end(JSON.stringify(counts))
    if (url.pathname === '/api/usage/token/') {
      counts.keyUsage++
      if (req.headers.authorization !== 'Bearer sk-upgrade-fixture-key') { res.statusCode = 401; return res.end('{"success":false}') }
      return res.end('{"code":true,"data":{"object":"token_usage","total_granted":5000000,"total_used":500000,"total_available":4500000,"unlimited_quota":false,"expires_at":0}}')
    }
    if (url.pathname === '/api/status') return res.end('{"success":true,"data":{"checkin_enabled":true,"turnstile_check":false,"quota_per_unit":500000}}')
    if (url.pathname === '/api/user/self') {
      counts.self++
      const id = req.headers.cookie?.includes('agent-session') ? 2 : 1
      return res.end(JSON.stringify({ success: true, data: { id, quota: id === 2 ? 7500000 : 4500000, used_quota: 500000, request_count: 1 } }))
    }
    if (url.pathname === '/api/user/login') {
      counts.login++
      const data = JSON.parse(raw)
      if (data.username !== 'fixture-agent' || data.password !== 'fixture-password' || req.headers.authorization || req.headers.cookie) { res.statusCode = 401; return res.end('{"success":false}') }
      res.setHeader('set-cookie', 'session=agent-session; Path=/; HttpOnly')
      const checked_in = !loggedIn
      loggedIn = true
      return res.end(JSON.stringify({ success: true, data: { id: 2, username: data.username, checked_in, quota: 7500000, used_quota: 500000 } }))
    }
    if (url.pathname === '/api/user/checkin' && req.method === 'GET') return res.end(JSON.stringify({ success: true, data: { enabled: true, stats: { checked_in_today: checked, records: checked ? [{ checkin_date: '2026-11-12', quota_awarded: 250000 }] : [] } } }))
    if (url.pathname === '/api/user/checkin' && req.method === 'POST') { counts.checkin++; checked = true; return res.end('{"success":true,"data":{"checkin_date":"2026-11-12","quota_awarded":250000}}') }
    if (url.pathname === '/v1/models') { if (req.headers.cookie) counts.cookieOnModels++; return res.end('{"data":[{"id":"gpt-fixture"}]}') }
    res.statusCode = 404
    res.end('{}')
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const baseURL = `http://127.0.0.1:${upstream.address().port}`
  const store = createUAStore(join(root, 'ua-pro.json'))
  const legacyStore = createProfileStore(join(root, 'profile.json'))
  const accountManager = createAccountManager({ path: join(root, 'accounts.json'), now: () => new Date(at) })
  if (process.env.UA_BALANCE_UPGRADE_FIXTURE === '1') {
    await store.initialize()
    const existing = await accountManager.save({ name: 'Existing without login', siteUrl: baseURL, userId: '11105', authMode: 'token', accessToken: '', cookie: '',
      schedule: { enabled: true, time: '19:00', timeZone: 'Asia/Shanghai' } })
    await store.saveConnection({ connection: { name: 'Previously configured Key', baseURL: baseURL + '/v1', models: ['gpt-fixture'], newApiAccountId: existing.id,
      auth: { mode: 'api-key', key: 'sk-upgrade-fixture-key' } } })
    await accountManager.save({ name: 'Existing with login Cookie', siteUrl: baseURL, userId: '1', authMode: 'cookie', cookie: 'session=preserved-cookie' })
  }
  const uaService = createUAService({ store, legacyStore, accountManager })
  session = await startSetupServer({ store: legacyStore, accountManager, uaService, finishOnSave: false, timeoutMs: 300000, shutdownDelayMs: 0, saveRecoveryGraceMs: 0 })
  console.log(JSON.stringify({ url: session.url, baseURL }))
  process.once('SIGTERM', () => { void close() })
  process.once('SIGINT', () => { void close() })
  await session.finished
} finally { await close() }
