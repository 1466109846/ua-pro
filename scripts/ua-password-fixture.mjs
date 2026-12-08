// Browser reproduction of password replacement using synthetic credentials and loopback services only.
// Usage: node scripts/ua-password-fixture.mjs <empty runtime/scratch folder> [--runtime <node or bun executable>]
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, readFile, writeFile, readdir, lstat } from 'node:fs/promises'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'

const scratch = fileURLToPath(new URL('../runtime/scratch/', import.meta.url))
const folder = resolve(process.argv[2] ?? '')
const within = relative(scratch, folder)
if (!within || within.startsWith('..') || isAbsolute(within)) throw new Error('Use an empty folder inside runtime/scratch')
const oldPassword = 'fixture-old-password'
const newPassword = 'fixture-new-password + & 中文'

if (!process.argv.includes('--serve')) {
  await mkdir(folder, { recursive: true })
  if ((await lstat(folder)).isSymbolicLink() || (await readdir(folder)).length) throw new Error('Fixture folder must be empty and cannot be a link')
  const runtime = process.argv.includes('--runtime') ? process.argv[process.argv.indexOf('--runtime') + 1] : process.execPath
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (/^(ANTHROPIC|CLAUDE|CODEX|OPENAI|MAGPIE|XDG|UA_PRO)_|^(NODE_OPTIONS|BUN_OPTIONS|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|NODE_USE_ENV_PROXY)$/i.test(key)) delete env[key]
  Object.assign(env, { HOME: folder, USERPROFILE: folder, APPDATA: folder, LOCALAPPDATA: folder, XDG_CONFIG_HOME: folder,
    XDG_CACHE_HOME: folder, XDG_DATA_HOME: folder, TMP: folder, TEMP: folder, TMPDIR: folder,
    UA_PRO_FILE: join(folder, 'ua-pro.json'), MAGPIE_CLAUDE_PROFILE_FILE: join(folder, 'profile.json'), BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(folder, 'bun-cache') })
  const child = spawn(runtime, [fileURLToPath(import.meta.url), folder, '--serve'], { cwd: folder, env, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
  child.on('error', error => { console.error(error.message); process.exitCode = 1 })
  createInterface({ input: child.stdout }).on('line', async line => {
    const info = JSON.parse(line)
    await writeFile(join(folder, 'ready.json'), JSON.stringify(info))
    console.log(JSON.stringify(info))
  })
  process.once('SIGTERM', () => child.kill())
  process.once('SIGINT', () => child.kill())
  await new Promise(done => child.once('exit', code => { process.exitCode = code ?? 1; done() }))
} else {
  const { createAccountManager } = await import('../src/accounts.mjs')
  const { createProfileStore } = await import('../src/store.mjs')
  const { createUAStore } = await import('../src/ua-store.mjs')
  const { createUAService } = await import('../src/ua-service.mjs')
  const { startSetupServer } = await import('../src/setup-server.mjs')
  const logins = []
  let manager, session, account
  const server = createServer(async (request, response) => {
    const json = (value, status = 200) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)) }
    if (request.url === '/fixture/stats') {
      const disk = JSON.parse(await readFile(join(folder, 'accounts.json'), 'utf8')).accounts.find(item => item.id === account.id)
      return json({ savedNewPassword: disk.password === newPassword, savedOldPassword: disk.password === oldPassword,
        passwordPresent: Boolean(disk.password), checkinState: disk.checkin.state,
        logins, restartReadsNewPassword: (await createAccountManager({ path: join(folder, 'accounts.json') }).get(account.id)).secrets.password && disk.password === newPassword })
    }
    if (request.url === '/fixture/stop' && request.method === 'POST') { json({ stopped: true }); await session.close(); server.closeAllConnections(); server.close(); return }
    if (request.url === '/api/user/login' && request.method === 'POST') {
      let body = ''
      for await (const chunk of request) body += chunk
      const submitted = JSON.parse(body)
      const correct = submitted.username === 'fixture-user' && submitted.password === newPassword
      logins.push({ usedNewPassword: submitted.password === newPassword, usedOldPassword: submitted.password === oldPassword, correctUsername: submitted.username === 'fixture-user' })
      if (!correct) return json({ success: false, message: '用户名或密码错误，或用户已被封禁' })
      response.setHeader('set-cookie', 'session=fixture-fresh; Path=/; HttpOnly')
      return json({ success: true, data: { id: 42, checked_in: true } })
    }
    if (request.url === '/api/user/self') return json({ success: true, data: { id: 42, quota: 12500000, used_quota: 500000, request_count: 2 } })
    if (request.url === '/v1/models') return json({ data: [] })
    return json({}, 404)
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const origin = `http://127.0.0.1:${server.address().port}`
  const fetchImpl = (input, init) => {
    if (new URL(input).origin !== origin) throw new Error('Fixture rejects requests outside its own loopback service')
    return fetch(input, init)
  }
  manager = createAccountManager({ path: join(folder, 'accounts.json'), fetchImpl })
  account = await manager.save({ name: 'Password fixture', siteType: 'agentrouter', siteUrl: origin, userId: '42', username: 'fixture-user', password: oldPassword,
    authMode: 'cookie', cookie: 'session=fixture-old', schedule: { enabled: false } })
  const store = createUAStore(join(folder, 'ua-pro.json'))
  const legacyStore = createProfileStore(join(folder, 'profile.json'))
  const uaService = createUAService({ store, legacyStore, accountManager: manager, fetchImpl, runtime: () => ({ mode: 'standalone', storagePath: store.path, observed: [] }) })
  session = await startSetupServer({ store: legacyStore, accountManager: manager, uaService, finishOnSave: false, timeoutMs: 30 * 60 * 1000, shutdownDelayMs: 0, saveRecoveryGraceMs: 0 })
  console.log(JSON.stringify({ accounts: new URL('accounts', session.url).href, stats: `${origin}/fixture/stats`, stop: `${origin}/fixture/stop`, runtime: process.versions.bun ? `Bun ${process.versions.bun}` : `Node ${process.version}` }))
  await session.finished
  server.closeAllConnections()
  await new Promise(done => server.close(done))
}
