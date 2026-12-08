// Real Bun host integration: 12 independent providers and verified legacy-marker migration.
// Usage: node scripts/ua-host-independent-migration-smoke.mjs [host.js] [bun.exe]
// Only synthetic credentials in a new isolated HOME are used. No Go GUI is launched.
// The preload denies outbound network and subprocesses; the harness uses loopback management HTTP.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const scriptPath = fileURLToPath(import.meta.url)
const delay = ms => new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref() })
const GUARD_READY = 'UA_INDEPENDENT_GUARD_READY\n'
const SELFTEST_BLOCKED = 'UA_INDEPENDENT_SELFTEST_BLOCKED\n'
const UNEXPECTED_BLOCKED = 'UA_INDEPENDENT_UNEXPECTED_BLOCKED\n'

// This is a JS-runtime tripwire for the known host, not an OS firewall.
async function installGuard() {
  let selftest = false
  const block = () => {
    process.stderr.write(selftest ? SELFTEST_BLOCKED : UNEXPECTED_BLOCKED)
    throw new Error('UA independent fixture blocked outbound activity')
  }
  const deniedFetch = () => { block() }
  deniedFetch.preconnect = block
  globalThis.fetch = deniedFetch
  const net = (await import('node:net')).default
  net.Socket.prototype.connect = block
  net.connect = block
  net.createConnection = block
  const dns = (await import('node:dns')).default
  for (const name of ['lookup', 'lookupService', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTxt', 'reverse']) {
    if (typeof dns[name] === 'function') dns[name] = block
    if (typeof dns.promises?.[name] === 'function') dns.promises[name] = block
  }
  const tls = (await import('node:tls')).default
  tls.connect = block
  const http2 = (await import('node:http2')).default
  http2.connect = block
  if (typeof globalThis.WebSocket === 'function') globalThis.WebSocket = class { constructor() { block() } }
  for (const name of ['connect', 'udpSocket', 'spawn', 'spawnSync']) {
    if (typeof Bun[name] === 'function') Bun[name] = block
  }
  if (typeof Bun.serve === 'function') {
    const serve = Bun.serve.bind(Bun)
    Bun.serve = options => {
      if (options?.hostname !== '127.0.0.1') block()
      return serve(options)
    }
  }
  const cp = (await import('node:child_process')).default
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) cp[name] = block
  selftest = true
  for (const test of [
    () => globalThis.fetch('https://ua-independent-network-denied.invalid/'),
    () => net.connect({ host: '192.0.2.1', port: 443 }),
    () => dns.lookup('ua-independent-network-denied.invalid'),
    () => cp.spawn('ua-independent-subprocess-denied'),
  ]) {
    let rejected = false
    try { await test() } catch { rejected = true }
    if (!rejected) throw new Error('UA independent guard self-test failed')
  }
  selftest = false
  process.stderr.write(GUARD_READY)
}

async function run() {
  const hostPath = resolve(process.argv[2] ?? 'D:/TEST/magpie-v0.1.5739/internal/plugin/host.js')
  const bunPath = resolve(process.argv[3] ?? 'D:/Program/node/node_global/node_modules/bun/bin/bun.exe')
  const siteIds = ['lsg1103275794', 'xingchi', 'fgg', 'anyrouter114', 'chatflow', 'qingxiang', 'cluoli', 'any-Gemini-144', 'ag-144', 'any-110', 'AG-110', 'openminds']
  const providersExpected = ['ua-pro', ...siteIds.map(site => `ua-pro-${site.toLowerCase()}`)].sort()
  const syntheticKeys = ['sk-independent-normal-fixture', ...siteIds.map((_, index) => `sk-independent-site-fixture-${index}`)]
  const containsSyntheticKey = value => syntheticKeys.some(key => String(value).includes(key))
  const evidence = {
    pass: false,
    layer: 'real Bun host RPC with isolated synthetic HOME',
    siteCount: siteIds.length,
    openmindsPosition: siteIds.indexOf('openminds') + 1,
    stage: 'preflight',
    hostStartCount: 0,
    hostStoppedCount: 0,
    guardReadyCount: 0,
    guardSelftestBlockedCount: 0,
    unexpectedBlockedCount: 0,
    hostOutputHasSyntheticKey: false,
    allChildrenStopped: true,
  }
  let taskdir, home, authPath, modelsPath, uaFile, profileFile, currentHost
  const hosts = []
  const ensure = (value, code) => {
    evidence[code] = Boolean(value)
    if (!value) { const error = new Error(code); error.fixtureCheck = code; throw error }
  }
  const readJSON = async path => JSON.parse(await readFile(path, 'utf8'))
  const writeJSON = (path, data) => writeFile(path, JSON.stringify(data, null, 2) + '\n')
  const providerOfSlot = slot => slot.split('#')[0]
  const boundSlots = (auth, id) => Object.keys(auth).filter(slot => auth[slot]?.metadata?.uaConnectionId === id)

  class HostProcess {
    constructor(env) {
      this.env = env
      this.pending = new Map()
      this.sequence = 0
      this.closed = false
      this.tails = { stdout: '', stderr: '' }
      this.stderr = ''
    }
    scan(channel, chunk) {
      const text = this.tails[channel] + chunk.toString('utf8')
      if (containsSyntheticKey(text)) evidence.hostOutputHasSyntheticKey = true
      this.tails[channel] = text.slice(-Math.max(...syntheticKeys.map(key => key.length)))
      if (channel === 'stderr') this.stderr += chunk.toString('utf8')
    }
    rejectAll() {
      for (const task of this.pending.values()) { clearTimeout(task.timer); task.reject(new Error('Host RPC unavailable')) }
      this.pending.clear()
    }
    async start() {
      this.child = spawn(bunPath, ['--no-env-file', '--no-install', '--preload', scriptPath, hostPath], {
        cwd: home, env: this.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      })
      hosts.push(this)
      evidence.hostStartCount++
      evidence.allChildrenStopped = false
      this.done = new Promise(resolve => this.child.once('close', () => {
        this.closed = true
        evidence.hostStoppedCount++
        this.rejectAll()
        resolve()
      }))
      this.child.once('error', () => { evidence.spawnError = true; this.rejectAll() })
      this.child.once('exit', () => this.rejectAll())
      this.child.stdin.on('error', () => this.rejectAll())
      this.child.stdout.on('data', chunk => this.scan('stdout', chunk))
      this.child.stderr.on('data', chunk => this.scan('stderr', chunk))
      this.lines = createInterface({ input: this.child.stdout })
      this.lines.on('line', line => {
        let frame
        try { frame = JSON.parse(line) } catch { evidence.invalidHostFrame = true; this.rejectAll(); return }
        const task = this.pending.get(frame.id)
        if (!task || (!frame.error && !Object.hasOwn(frame, 'result'))) return
        clearTimeout(task.timer)
        this.pending.delete(frame.id)
        if (frame.error) {
          evidence.rpcErrorMethod = task.method
          task.reject(new Error('Host RPC rejected'))
        } else task.resolve(frame.result)
      })
      const init = await this.rpc('init', {
        authPath, modelsDevPath: modelsPath, directory: home, config: {}, prefer: {}, options: {},
        plugins: [{ spec: 'ua-pro-independent-migration-fixture', target: workspace, options: { uaFile, profileFile } }],
      })
      ensure(this.stderr.split(GUARD_READY).length - 1 === 1, 'guardReadyBeforeInit')
      ensure(this.stderr.split(SELFTEST_BLOCKED).length - 1 === 4, 'guardSelftestsPassed')
      ensure(Array.isArray(init?.plugins) && init.plugins.length === 1 && !init.plugins[0].error, 'hostPluginInitOK')
      return init
    }
    rpc(method, params = {}) {
      if (this.closed || !this.child) return Promise.reject(new Error('Host is closed'))
      const id = ++this.sequence
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id)
          evidence.rpcTimeoutMethod = method
          reject(new Error('Host RPC timed out'))
        }, 20000)
        this.pending.set(id, { resolve, reject, timer, method })
        this.child.stdin.write(JSON.stringify({ id, method, params }) + '\n', error => {
          if (error) this.rejectAll()
        })
      })
    }
    async stop() {
      if (!this.child || this.closed) return
      this.rejectAll()
      try { this.child.kill() } catch {}
      await Promise.race([this.done, delay(5000)])
      if (!this.closed) {
        try { this.child.kill('SIGKILL') } catch {}
        await Promise.race([this.done, delay(3000)])
      }
      ensure(this.closed, 'hostStoppedBeforeScratchChanges')
      this.lines?.close()
    }
  }

  async function management(host) {
    const flow = await host.rpc('authorize', { provider: 'ua-pro', method: 1, account: 'new', proxy: 'direct', inputs: {} })
    const url = new URL(flow?.url)
    ensure(url.protocol === 'http:' && url.hostname === '127.0.0.1' && !url.username && !url.password, 'managementIsLoopback')
    return url.href
  }
  async function post(base, route, body) {
    const url = new URL(route, base)
    ensure(url.origin === new URL(base).origin && url.hostname === '127.0.0.1', 'managementRequestIsLoopback')
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { 'content-type': 'application/json', origin: url.origin }, body: JSON.stringify(body),
    })
    const text = await response.text()
    ensure(!containsSyntheticKey(text), 'managementResponsesRedacted')
    const data = JSON.parse(text)
    evidence.lastManagementStatus = response.status
    ensure(response.status === 200, 'managementRequestSucceeded')
    return data
  }
  async function checkProviders(host, phase) {
    const providers = await host.rpc('providers')
    const ua = providers.filter(item => item.id === 'ua-pro' || item.id.startsWith('ua-pro-'))
    const ids = ua.map(item => item.id).sort()
    evidence[`${phase}ProviderIds`] = ids
    ensure(isDeepStrictEqual(ids, providersExpected), `${phase}HasAllTwelveIndependentProviders`)
    const parent = ua.find(item => item.id === 'ua-pro')
    const openminds = ua.find(item => item.id === 'ua-pro-openminds')
    ensure(parent?.signedIn === true && parent.accounts?.length === 1, `${phase}NormalAccountRemainsUnderParent`)
    ensure(openminds?.signedIn === true && openminds.accounts?.length === 1, `${phase}OpenmindsHasOneDedicatedAccount`)
  }

  try {
    for (const [path, check] of [[hostPath, 'realHostFile'], [bunPath, 'realBunFile']]) {
      const info = await lstat(path)
      ensure(info.isFile() && !info.isSymbolicLink(), check)
    }
    evidence.hostPath = hostPath
    evidence.hostSha256 = createHash('sha256').update(await readFile(hostPath)).digest('hex')
    const scratch = join(workspace, 'runtime', 'scratch')
    await mkdir(scratch, { recursive: true })
    taskdir = await mkdtemp(join(scratch, 'ua-host-independent-migration-'))
    evidence.evidencePath = join(taskdir, 'evidence.json')
    home = join(taskdir, 'home')
    await mkdir(home)
    authPath = join(home, 'plugin-auth.json')
    modelsPath = join(home, 'models.json')
    uaFile = join(home, 'ua-pro.json')
    profileFile = join(home, 'profile.json')
    await writeJSON(authPath, {})
    await writeJSON(modelsPath, {})
    await writeJSON(profileFile, {})
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(name)))
    Object.assign(env, {
      HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
      TMP: home, TEMP: home, TMPDIR: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_DATA_HOME: home,
      BUN_INSTALL: join(home, 'bun'), BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(home, 'bun-cache'),
      UA_HOST_INDEPENDENT_MIGRATION_GUARD: '1',
    })
    evidence.stage = 'hot-create'
    currentHost = new HostProcess(env)
    await currentHost.start()
    const base = await management(currentHost)
    const normal = await post(base, 'api/pro/connections/save', {
      operationId: 'independent-normal-neighbor',
      connection: { name: 'Normal UA PRO fixture', independent: false, enabled: true,
        baseURL: 'http://127.0.0.1:1', protocol: 'responses', models: ['gpt-independent-fixture'],
        auth: { source: 'stored', mode: 'api-key', key: syntheticKeys[0] } },
    })
    ensure(normal.registration === 'registered', 'normalAccountRegistered')
    let openminds
    for (const [index, siteId] of siteIds.entries()) {
      evidence.siteUnderTest = siteId
      const saved = await post(base, 'api/pro/connections/save', {
        operationId: `independent-site-${index}`,
        connection: { name: `${siteId} fixture`, siteId, independent: true, enabled: true,
          baseURL: `http://127.0.0.1:1/${siteId.toLowerCase()}`, protocol: 'responses', models: ['gpt-independent-fixture'],
          auth: { source: 'stored', mode: 'api-key', key: syntheticKeys[index + 1] } },
      })
      ensure(saved.registration === 'registered', 'independentAccountRegistered')
      const stored = await readJSON(uaFile)
      ensure(stored.registrations?.[saved.connection.id]?.provider === `ua-pro-${siteId.toLowerCase()}`, 'independentAccountHasNoParentFallback')
      if (siteId === 'openminds') openminds = saved.connection
    }
    await checkProviders(currentHost, 'hot')
    await currentHost.stop()
    currentHost = undefined

    evidence.stage = 'seed-isolated-legacy-marker'
    const auth = await readJSON(authPath)
    const normalSlots = boundSlots(auth, normal.connection.id)
    const originalSlots = boundSlots(auth, openminds.id)
    ensure(normalSlots.length === 1 && providerOfSlot(normalSlots[0]) === 'ua-pro', 'normalAccountSlotIsParent')
    ensure(originalSlots.length === 1 && providerOfSlot(originalSlots[0]) === 'ua-pro-openminds', 'freshOpenmindsSlotIsDedicated')
    const normalSlot = normalSlots[0]
    const normalBefore = structuredClone(auth[normalSlot])
    const legacySlot = 'ua-pro#legacy-openminds-slot'
    const migratedSlot = 'ua-pro-openminds#legacy-openminds-slot'
    const legacy = structuredClone(auth[originalSlots[0]])
    ensure(legacy.type === 'api' && legacy.key === `ua-pro:connection:${openminds.id}`, 'legacyMarkerHasVerifiedTypeAndConnectionKey')
    legacy.metadata = { ...legacy.metadata, uaConnectionId: openminds.id, uaIndependentSite: 'openminds',
      fixtureMigrationTag: 'retain-migration-metadata', fixtureCustom: { epoch: 7, nested: true } }
    const legacyMetadata = structuredClone(legacy.metadata)
    delete auth[originalSlots[0]]
    auth[legacySlot] = legacy
    const stored = await readJSON(uaFile)
    ensure(Boolean(stored.registrations?.[openminds.id]), 'legacyReceiptExists')
    stored.registrations[openminds.id] = { ...stored.registrations[openminds.id], state: 'registered', provider: 'ua-pro', account: legacySlot }
    await writeJSON(authPath, auth)
    await writeJSON(uaFile, stored)
    ensure(boundSlots(await readJSON(authPath), openminds.id).length === 1, 'seedContainsOnlyOldParentMarker')
    ensure(!Object.keys(await readJSON(authPath)).some(slot => providerOfSlot(slot) === 'ua-pro-openminds'), 'seedHasNoDedicatedOpenmindsSlot')

    evidence.stage = 'restart-and-migrate'
    currentHost = new HostProcess(env)
    await currentHost.start()
    const resumedBase = await management(currentHost)
    await post(resumedBase, 'api/pro/connections/sync', { operationId: 'migrate-independent-legacy-marker' })
    const migrated = await readJSON(authPath)
    const after = await readJSON(uaFile)
    const migratedMetadata = migrated[migratedSlot]?.metadata
    // Dedicated providers remove the old parent-routing flag; every other seeded
    // metadata field must survive, including fields unknown to the plugin.
    const expectedMetadata = structuredClone(legacyMetadata)
    delete expectedMetadata.uaIndependentSite
    const knownMetadataFields = new Set(['name', 'baseURL', 'protocol', 'models', 'siteId', 'uaConnectionId', 'uaIndependentSite', 'fixtureMigrationTag', 'fixtureCustom'])
    const changedMetadataFields = [...new Set([...Object.keys(legacyMetadata), ...Object.keys(migratedMetadata ?? {})])]
      .filter(field => !isDeepStrictEqual(legacyMetadata[field], migratedMetadata?.[field]))
    evidence.metadataChangedFields = changedMetadataFields.filter(field => knownMetadataFields.has(field))
    evidence.metadataOtherChangedFieldCount = changedMetadataFields.filter(field => !knownMetadataFields.has(field)).length
    const migrationChecks = {
      oldParentMarkerRemoved: !Object.hasOwn(migrated, legacySlot),
      migrationPreservedAccountSuffix: Object.hasOwn(migrated, migratedSlot),
      migrationPreservedCanonicalMetadata: isDeepStrictEqual(migratedMetadata, expectedMetadata),
      migrationRemovedParentRoutingFlag: typeof migratedMetadata?.uaIndependentSite === 'undefined',
      migrationConnectionMetadataMatches: migratedMetadata?.uaConnectionId === openminds.id,
      migrationBaseURLMetadataMatches: migratedMetadata?.baseURL === openminds.baseURL,
      migrationAccountNameMatches: migrated[migratedSlot]?.accountId === openminds.name,
      migrationPreservedCustomMetadata: migratedMetadata?.fixtureMigrationTag === legacyMetadata.fixtureMigrationTag && isDeepStrictEqual(migratedMetadata?.fixtureCustom, legacyMetadata.fixtureCustom),
      migrationPreservedMarkerCredential: migrated[migratedSlot]?.key === legacy.key && migrated[migratedSlot]?.type === legacy.type,
      normalNeighborUnchanged: isDeepStrictEqual(migrated[normalSlot], normalBefore),
      onlyOneDedicatedOpenmindsBinding: isDeepStrictEqual(boundSlots(migrated, openminds.id), [migratedSlot]),
      migrationReceiptIsDedicated: after.registrations?.[openminds.id]?.provider === 'ua-pro-openminds',
      migrationReceiptPreservedSuffix: after.registrations?.[openminds.id]?.account === migratedSlot,
    }
    Object.assign(evidence, migrationChecks)
    await checkProviders(currentHost, 'migrated')
    for (const [code, value] of Object.entries(migrationChecks)) ensure(value, code)
    await currentHost.stop()
    currentHost = undefined
    evidence.stage = 'verified'
    evidence.pass = true
  } catch (error) {
    evidence.failureCheck = error.fixtureCheck ?? 'UNEXPECTED_FIXTURE_ERROR'
    evidence.pass = false
    process.exitCode = 1
  } finally {
    for (const host of hosts) {
      try { await host.stop() } catch { evidence.pass = false; process.exitCode = 1 }
    }
    evidence.allChildrenStopped = hosts.every(host => host.closed)
    for (const host of hosts) {
      evidence.guardReadyCount += host.stderr.split(GUARD_READY).length - 1
      evidence.guardSelftestBlockedCount += host.stderr.split(SELFTEST_BLOCKED).length - 1
      evidence.unexpectedBlockedCount += host.stderr.split(UNEXPECTED_BLOCKED).length - 1
    }
    if (!evidence.allChildrenStopped || evidence.unexpectedBlockedCount || evidence.hostOutputHasSyntheticKey) {
      evidence.pass = false
      process.exitCode = 1
    }
    if (home && evidence.allChildrenStopped) {
      const inspect = async path => {
        const stat = await lstat(path)
        if (stat.isSymbolicLink()) throw new Error('Fixture cleanup refuses links')
        if (stat.isDirectory()) for (const entry of await readdir(path)) await inspect(join(path, entry))
      }
      try {
        await inspect(home)
        await rm(home, { recursive: true })
        evidence.syntheticHomeRemoved = true
      } catch {
        evidence.syntheticHomeRemoved = false
        evidence.pass = false
        process.exitCode = 1
      }
    }
    if (taskdir) await writeJSON(join(taskdir, 'evidence.json'), evidence)
    console.log(JSON.stringify(evidence, null, 2))
  }
}

if (typeof Bun !== 'undefined' && process.env.UA_HOST_INDEPENDENT_MIGRATION_GUARD === '1') await installGuard()
else await run()
