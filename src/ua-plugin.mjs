import { createHash, randomUUID } from 'node:crypto'
import { AsyncResource } from 'node:async_hooks'
import { readFile } from 'node:fs/promises'
import { readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { uaStorePath, prepareUAStorage } from './ua-storage.mjs'
export { uaStorePath, prepareUAStorage } from './ua-storage.mjs'
import { createUAStore } from './ua-store.mjs'
import { createNativeAuthMethod, nativeTemplateChoice, nativeTemplateSelectionId } from './ua-native-template.mjs'
import { createUAService } from './ua-service.mjs'
import { createUAModelCatalog } from './ua-model-catalog.mjs'
import { createUATransport, protocolForModel, SDK_BY_PROTOCOL, apiBase, discoverUA, siteRoot, modelQueryScope } from './ua-runtime.mjs'
import { startSetupServer } from './setup-server.mjs'
import { createProfileStore } from './store.mjs'
import { createAccountManager } from './accounts.mjs'
import { ensureCheckinScheduler } from './scheduler.mjs'
import { isDeepStrictEqual } from 'node:util'
import { createUAUsage } from './ua-usage.mjs'
import { createKeyUsage } from './key-usage.mjs'
import { resolveProfilePath } from './runtime.mjs'

const PREFIX = 'ua-pro:connection:'
const observed = new Map()
const stores = new Map()
const modelRoutes = new Map()
const hosts = new Map()
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 20)
const authFingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
function sharedStore(path) {
  if (!stores.has(path)) stores.set(path, createUAStore(path))
  return stores.get(path)
}
const canonicalProvider = value => String(value).toLowerCase()
const slotProvider = value => String(value).split('#')[0]
const owns = (provider, account) => canonicalProvider(slotProvider(account)) === provider
function providerOf(connection) { return connection.independent && connection.siteId ? `ua-pro-${connection.siteId.toLowerCase()}` : 'ua-pro' }
const hostPresence = new Map()
// auth.provider is synchronous in the host. Share a metadata-validated presence
// cache across site hooks; never cache credentials or turn a read failure into sign-out.
function presentProviders(directory) {
  const path = join(directory, 'plugin-auth.json')
  let entry = hostPresence.get(path)
  try {
    const info = statSync(path, { bigint: true })
    const stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
    if (entry?.stamp === stamp) return entry.providers
    const value = JSON.parse(readFileSync(path, 'utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
    const providers = new Set(Object.keys(value).filter(slot => slot === 'ua-pro' || slot.startsWith('ua-pro-') || slot.startsWith('ua-pro#')).map(slot => canonicalProvider(slotProvider(slot))))
    hostPresence.set(path, { stamp, providers })
    if (hostPresence.size > 64) hostPresence.delete(hostPresence.keys().next().value)
    return providers
  } catch { return entry?.providers ?? null }
}
function safeModel(model) { return typeof model === 'string' && model && !/[\x00-\x1f\x7f]/.test(model) }

function hostFor(input, path) {
  const scope = JSON.stringify([input.directory ?? '', path])
  if (!hosts.has(scope)) hosts.set(scope, { slots: new Map(), providers: new Map(), siteProviders: new Map() })
  return hosts.get(scope)
}

export async function createUAPlugin(input = {}, options = {}, dependencies = {}, siteId = '') {
  const allowed = ['uaFile', 'profileFile', 'accountBindings', 'baseURL', 'userAgent', 'headers', 'models', 'parameters', 'searches']
  if (!options || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).some(key => !allowed.includes(key))) throw new Error('UA PRO 插件选项无效')
  const storage = dependencies.uaStore ? { path: dependencies.uaStore.path, imported: false } : await prepareUAStorage({ input, options })
  const path = storage.path
  const store = dependencies.uaStore ?? sharedStore(path)
  const hostAuthSet = input.client?.auth?.set ? AsyncResource.bind(input.client.auth.set.bind(input.client.auth)) : null
  const hostAuthRemove = input.client?.auth?.remove ? AsyncResource.bind(input.client.auth.remove.bind(input.client.auth)) : null
  await store.initialize()
  const id = siteId ? `ua-pro-${siteId.toLowerCase()}` : 'ua-pro'
  const host = hostFor(input, store.path)
  if (siteId && input.magpie) host.siteProviders.set(id, id)
  const runtimeProviderOf = (connection, snapshot) => {
    const provider = providerOf(connection)
    const receipt = snapshot?.registrations?.[connection.id]
    // A receipt only counts while it still matches the connection's current identity;
    // editing siteId or the independent switch must move the account, not keep the old slot.
    const current = connection.independent ? (host.siteProviders.get(provider) ?? provider) : 'ua-pro'
    if (receipt?.state === 'registered' && owns(receipt.provider, receipt.account) && (receipt.provider === current || (connection.independent && receipt.provider === provider))) return receipt.provider
    return connection.independent ? host.siteProviders.get(provider) ?? 'ua-pro' : 'ua-pro'
  }
  let providerActive = !siteId || !input.magpie, declaredConfig, declared = {}
  const attachConfig = config => {
    declaredConfig = config
    config.provider ??= {}
    declared = config.provider[id] ?? { name: siteId ? `UA PRO · ${siteId}` : 'UA PRO', npm: '@ai-sdk/openai-compatible', models: {} }
  }
  const knownProviders = new Set([id, 'ua-pro'])
  const refreshIdentity = snapshot => {
    for (const connection of snapshot.connections) {
      knownProviders.add(providerOf(connection))
      knownProviders.add(runtimeProviderOf(connection, snapshot))
    }
  }
  const siteConflict = (connection, snapshot) => connection.independent && snapshot.connections.some(other => other.independent && providerOf(other) === providerOf(connection) && other.baseURL !== connection.baseURL)
  const updatePresence = (snapshot, all) => {
    refreshIdentity(snapshot)
    if (!siteId || !input.magpie) return
    const provider = host.siteProviders.get(id) ?? id
    if (provider === 'ua-pro') {
      providerActive = false
      return
    }
    providerActive = snapshot.connections.some(connection => connection.enabled && providerOf(connection) === id) && Object.keys(all).some(account => owns(provider, account) && slotProvider(account) === provider)
    if (!providerActive && declaredConfig?.provider) delete declaredConfig.provider[id]
    else if (providerActive && declaredConfig?.provider && !declaredConfig.provider[id]) declaredConfig.provider[id] = declared
  }
  const refreshProviders = async () => {
    const snapshot = await store.snapshot(), all = await auths()
    for (const lifecycle of host.providers.values()) lifecycle.updatePresence(snapshot, all)
    const configured = new Set(snapshot.connections.filter(item => item.independent).map(providerOf))
    for (const [provider, runtimeProvider] of host.siteProviders) {
      if (configured.has(provider)) continue
      host.siteProviders.delete(provider)
      if (runtimeProvider === 'ua-pro') continue
      host.providers.delete(provider)
      for (const slot of host.slots.values()) {
        if (slot.provider !== provider) continue
        slot.provider = slot.hooks = slot.loading = undefined
        if (slot.config?.provider) delete slot.config.provider[provider]
      }
    }
  }
  const mountSite = async (connection, provider) => {
    if (!input.magpie || !connection.independent) return
    const slots = [...host.slots.values()]
    const matching = slots.find(slot => slot.provider === provider)
    if (matching) return matching.loading
    if (host.providers.has(provider)) return
    const slot = slots.find(slot => !slot.provider && slot.config)
    if (!slot) {
      host.siteProviders.set(provider, 'ua-pro')
      return
    }
    slot.provider = provider
    host.siteProviders.set(provider, provider)
    slot.loading = createUAPlugin(input, options, { ...dependencies, uaStore: store }, connection.siteId).then(hooks => {
      host.providers.get(provider).attachConfig(slot.config)
      slot.hooks = hooks
    }, error => {
      host.siteProviders.delete(provider)
      slot.provider = slot.loading = undefined
      throw error
    })
    return slot.loading
  }
  const legacyStore = dependencies.legacyStore ?? createProfileStore(resolveProfilePath({ configPath: options.profileFile ?? (input.directory ? join(dirname(path), 'profile.json') : undefined) }))
  const accountManager = dependencies.accountManager ?? createAccountManager({ path: join(dirname(path), 'accounts.json') })
  if (input.magpie && !siteId) (dependencies.startScheduler ?? ensureCheckinScheduler)({ accountManager, stateDirectory: join(dirname(path), 'schedule-claims'), onError: () => {} })
  const fetchImpl = dependencies.fetchImpl ?? globalThis.fetch
  const modelCatalog = dependencies.modelCatalog ?? createUAModelCatalog(store.path)
  const contexts = new Map()
  const contextHeader = `x-magpie-ua-pro-context-${randomUUID()}`
  const auths = async () => {
    if (dependencies.readHostAuth) return dependencies.readHostAuth()
    if (!input.directory) return {}
    try { const value = JSON.parse(await readFile(join(input.directory, 'plugin-auth.json'), 'utf8')); if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(); return value }
    catch (error) { if (error.code === 'ENOENT') return {}; throw new Error('无法读取宿主账号，停止操作以保护已有凭据') }
  }
  const readAuth = async (provider, account) => (await auths())[account || provider]
  const connectionStatus = async (connection, all = {}, snapshot) => {
    snapshot ??= await store.snapshot({ lifecycle: true })
    refreshIdentity(snapshot)
    const provider = input.magpie ? runtimeProviderOf(connection, snapshot) : providerOf(connection)
    const receipt = snapshot.registrations?.[connection.id]
    const recorded = canonicalProvider(receipt?.provider) === provider && owns(provider, receipt.account) ? provider + receipt.account.slice(slotProvider(receipt.account).length) : undefined
    const existingSlots = Object.entries(all).filter(([slot, auth]) => slotProvider(slot) === provider && auth?.type === 'api' && auth.key === PREFIX + connection.id && (!auth.metadata?.uaConnectionId || auth.metadata.uaConnectionId === connection.id)).map(([slot]) => slot)
    const account = connection.auth?.source === 'host' ? connection.auth.account : recorded ?? existingSlots[0] ?? `${provider}#${digest(connection.id)}`
    const base = { connectionId: connection.id, provider, account, name: connection.name }
    if (!connection.enabled) return { ...base, status: 'disabled' }
    if (siteConflict(connection, snapshot)) return { ...base, status: 'conflict', message: '站点 id 大小写冲突且地址不同；请编辑目标连接使用不同的站点 id，原账号和凭据保留' }
    if (connection.auth?.source === 'host') {
      const saved = all[account]
      const endpoint = saved?.metadata?.baseURL ?? saved?.metadata?.endpoint
      if (slotProvider(account) !== provider) return { ...base, status: 'legacy', message: '旧宿主账号的供应商 id 含大写；请在概览核对并恢复此账号' }
      const usable = saved?.type === 'api' && saved.key && endpoint
      if (usable && siteRoot(endpoint) === siteRoot(connection.baseURL)) return { ...base, status: 'registered' }
      // The native Key lives only in the host, so syncing can never restore this connection.
      const message = !saved ? `Magpie 中已没有宿主账号 ${account}；原生 Key 只保存在宿主，同步无法恢复。需要时请在 Magpie 重新添加，否则可删除这个连接`
        : usable ? `宿主账号 ${account} 已改用其他上游地址，这个连接是旧地址的记录，同步不会更新；删除它不影响该宿主账号`
          : `宿主账号 ${account} 缺少可用的 API Key 或上游地址；请在 Magpie 重新登录该账号`
      return { ...base, status: receipt?.state === 'registered' ? 'signed-out' : 'unregistered', message }
    }
    const saved = all[account]
    if (saved && (saved.type !== 'api' || saved.key !== PREFIX + connection.id || saved.metadata?.uaConnectionId && saved.metadata.uaConnectionId !== connection.id)) return { ...base, status: 'conflict', message: '目标宿主账号已被其他凭据占用，未覆盖' }
    if (!saved && receipt?.state === 'registered') return { ...base, status: 'signed-out', message: `宿主账号已移除；本地连接保留，点击“同步到宿主”可重新启用 ${provider}` }
    return { ...base, status: saved ? 'registered' : 'unregistered' }
  }
  const register = async (connection, { syncBinding = false, explicit = false } = {}) => {
    let all = await auths()
    const snapshot = await store.snapshot({ lifecycle: true })
    let current = await connectionStatus(connection, all, snapshot)
    if (current.status === 'conflict') throw new Error(current.message)
    if (current.status === 'disabled' || current.status === 'legacy') return current
    if (connection.auth?.source === 'host' && !syncBinding) return current
    const receipt = snapshot.registrations?.[connection.id]
    const canonicalSiteProvider = providerOf(connection)
    if (!explicit && current.status === 'signed-out' && receipt?.provider === canonicalSiteProvider) return current
    const recordedProvider = canonicalProvider(receipt?.provider ?? '')
    const aliases = Object.entries(all).filter(([slot, auth]) => auth?.type === 'api' && auth.key === PREFIX + connection.id && (!auth.metadata?.uaConnectionId || auth.metadata.uaConnectionId === connection.id) &&
      slotProvider(slot) !== canonicalSiteProvider && (owns(canonicalSiteProvider, slot) ||
        receipt?.state === 'registered' && slot === receipt.account && (recordedProvider === 'ua-pro' || recordedProvider.startsWith('ua-pro-')) && owns(recordedProvider, slot) ||
        connection.independent && slotProvider(slot) === 'ua-pro' && canonicalProvider(auth.metadata?.uaIndependentSite ?? '') === canonicalProvider(connection.siteId)))
    if (!explicit && current.status !== 'registered' && receipt?.state !== 'pending' && !aliases.length) return current
    if (!hostAuthSet) return { ...current, status: 'host-unavailable', message: '请从 Magpie 打开管理页后同步连接' }
    const siteProvider = canonicalSiteProvider
    const wasLoaded = host.providers.has(siteProvider)
    await mountSite(connection, siteProvider)
    if (input.magpie && connection.independent && host.siteProviders.get(siteProvider) !== siteProvider) {
      return { ...current, status: 'reload-required', message: host.slots.size
        ? `独立供应商槽位已满（最多 ${host.slots.size} 个）；连接已保存，请减少独立站点并重载插件后同步。本次未更改宿主账号。`
        : '独立供应商槽位尚未加载；连接已保存，请重载插件后同步。本次未更改宿主账号。' }
    }
    const mounted = !wasLoaded && host.providers.has(siteProvider)
    all = await auths()
    current = await connectionStatus(connection, all, await store.snapshot({ lifecycle: true }))
    if (current.status === 'conflict') throw new Error(current.message)
    if (aliases.length) {
      if (!hostAuthRemove) throw new Error('宿主不支持旧站点账号规范化；原账号保留')
      // Normalize each verified slot, preserving its suffix, label and metadata.
      // Preflight every destination before moving any account; never collapse
      // several legacy slots into the deterministic default account.
      const destinations = new Map()
      for (const [slot, original] of aliases) {
        const destination = current.provider + slot.slice(slotProvider(slot).length)
        const occupied = destinations.get(destination) ?? all[destination]
        if (occupied && !isDeepStrictEqual(occupied, original)) throw new Error('旧站点恢复目标已被其他凭据占用，未移除原账号')
        destinations.set(destination, original)
      }
      for (const [slot, original] of aliases) {
        const destination = current.provider + slot.slice(slotProvider(slot).length)
        const latest = await auths()
        if (!isDeepStrictEqual(latest[slot], original) || latest[destination] && !isDeepStrictEqual(latest[destination], original)) throw new Error('宿主账号已变化，停止旧站点恢复')
        const response = await hostAuthSet({ path: { id: destination }, body: original })
        if (response?.data !== true || !isDeepStrictEqual((await auths())[destination], original)) throw new Error('宿主未确认旧站点恢复，原账号保留')
        await removeAuthReference(slot, original)
      }
      all = await auths()
      const first = aliases[0][0]
      if (!all[current.account]) current = { ...current, account: current.provider + first.slice(slotProvider(first).length) }
    }
    const existing = all[current.account]
    const metadata = { ...(existing ?? aliases[0]?.[1])?.metadata }
    if (syncBinding && typeof connection.newApiAccountId === 'string') {
      if (connection.newApiAccountId) metadata.newApiAccountId = connection.newApiAccountId
      else if (existing?.metadata?.newApiAccountId) metadata.newApiAccountId = ''
    }
    if (connection.independent && providerOf(connection) !== current.provider) metadata.uaIndependentSite = connection.siteId
    else delete metadata.uaIndependentSite
    let body
    if (connection.auth?.source === 'host') {
      if (current.status !== 'registered') return current
      body = { ...existing, accountId: connection.name, metadata }
    } else {
      body = { ...(existing ?? aliases[0]?.[1]), type: 'api', key: PREFIX + connection.id, accountId: connection.name,
        metadata: { ...metadata, uaConnectionId: connection.id, baseURL: connection.baseURL } }
    }
    // A newly visible hook also needs the host's auth event when its account already existed.
    if (mounted || !isDeepStrictEqual(existing, body)) {
      const response = await hostAuthSet({ path: { id: current.account }, body })
      const confirmed = (await auths())[current.account]
      if (response?.data !== true || !isDeepStrictEqual(confirmed, body)) throw new Error('宿主未确认连接注册，请同步后核对')
    }
    await store.confirmRegistration({ id: connection.id, provider: current.provider, account: current.account, expectedRevision: connection.revision })
    const target = host.providers.get(providerOf(connection)) ?? host.providers.get(current.provider)
    target?.updatePresence(await store.snapshot({ lifecycle: true }), await auths())
    if (!host.siteProviders.has(canonicalSiteProvider) && canonicalSiteProvider !== 'ua-pro') host.siteProviders.set(canonicalSiteProvider, 'ua-pro')
    const { message: _previousMessage, ...registered } = current
    return { ...registered, status: 'registered' }
  }
  const syncConnections = async () => {
    const snapshot = await store.snapshot()
    const connections = []
    for (const connection of snapshot.connections) {
      try { connections.push(await register(connection, { explicit: true })) }
      catch { connections.push({ connectionId: connection.id, provider: providerOf(connection), status: 'failed', message: '宿主同步未完成；配置和凭据保留，请核对冲突后重试' }) }
    }
    await refreshProviders()
    return { connections, message: connections.some(item => item.status === 'failed') ? '部分连接同步失败；配置和凭据已保留，请核对冲突后重试' : '宿主同步结果已核对' }
  }
  const removeAuthReference = async (account, original) => {
    if (!hostAuthRemove) throw new Error('宿主不支持账号移除；连接和凭据保留')
    const current = (await auths())[account]
    if (!isDeepStrictEqual(current, original)) throw new Error('宿主账号已变化，未移除；请重新读取')
    const response = await hostAuthRemove({ path: { id: account } })
    if (response?.data !== true || (await auths())[account] !== undefined) throw new Error('宿主未确认账号移除；本地连接和凭据保留')
  }
  const unregister = async connection => {
    const provider = providerOf(connection)
    const all = await auths()
    const marker = PREFIX + connection.id
    // A native slot whose address moved now maps to a newer connection; deleting this old record must keep it.
    const movedAway = auth => {
      const endpoint = auth?.metadata?.baseURL ?? auth?.metadata?.endpoint
      try { return typeof endpoint === 'string' && new URL(endpoint).href.replace(/\/+$/, '') !== connection.baseURL } catch { return false }
    }
    const matches = Object.entries(all).filter(([slot, auth]) =>
      (owns(provider, slot) || auth.metadata?.uaIndependentSite?.toLowerCase() === connection.siteId?.toLowerCase()) &&
      (connection.auth.source === 'host' ? slot === connection.auth.account && !movedAway(auth) : auth.type === 'api' && auth.key === marker))
    for (const [slot, auth] of matches) {
      if (connection.auth.source !== 'host' && auth.metadata?.uaConnectionId && auth.metadata.uaConnectionId !== connection.id) throw new Error('宿主账号映射冲突，未移除')
      await removeAuthReference(slot, auth)
    }
  }
  const restoreHostAccount = async data => {
    const account = data.account
    if (data.confirmRestore !== true || typeof account !== 'string' || typeof data.expectedFingerprint !== 'string') throw new Error('恢复旧宿主账号需要明确确认并重新核对状态')
    const provider = canonicalProvider(slotProvider(account))
    const snapshot = await store.snapshot({ lifecycle: true })
    refreshIdentity(snapshot)
    if (!knownProviders.has(provider) || provider === 'ua-pro' || slotProvider(account) === provider) throw new Error('此账号不是可恢复的旧独立站点账号')
    const current = (await auths())[account]
    if (!current || authFingerprint(current) !== data.expectedFingerprint) throw new Error('宿主账号已变化，未恢复；请重新读取')
    if (current.type !== 'api' || typeof current.key !== 'string' || !current.key || current.key.startsWith(PREFIX)) throw new Error('此入口只恢复旧站点原生 API 凭据')
    const targets = snapshot.connections.filter(connection => providerOf(connection) === provider)
    const endpoint = current.metadata?.baseURL ?? current.metadata?.endpoint
    if (!targets.length || targets.some(connection => siteConflict(connection, snapshot)) || !endpoint || !targets.some(connection => siteRoot(connection.baseURL) === siteRoot(endpoint))) throw new Error('旧站点地址或大小写身份冲突，请先核对目标连接')
    if (!hostAuthSet || !hostAuthRemove) throw new Error('宿主不支持安全恢复，原凭据保留')
    const destination = provider + account.slice(slotProvider(account).length)
    const beforeMove = async () => {
      const all = await auths()
      if (authFingerprint(all[account]) !== data.expectedFingerprint) throw new Error('宿主账号已变化，未恢复；请重新读取')
      if (all[destination] && !isDeepStrictEqual(all[destination], current)) throw new Error('恢复目标账号已被其他凭据占用，原账号保留')
      const response = await hostAuthSet({ path: { id: destination }, body: current })
      if (response?.data !== true || !isDeepStrictEqual((await auths())[destination], current)) throw new Error('宿主未确认恢复，旧账号保留')
      await removeAuthReference(account, current)
    }
    await store.moveHostReference({ account, provider, destination, beforeMove })
    const lifecycle = host.providers.get(provider)
    if (lifecycle) await lifecycle.map(current, {}, destination)
    await refreshProviders()
    await prepareState()
    return { restored: true, account: destination, provider, message: '旧宿主账号已恢复到小写站点 id；原 Key、账号元数据与其他站点保留' }
  }
  const removeHostAccount = async data => {
    const account = data.account
    if (data.confirmRemoval !== true || typeof account !== 'string' || typeof data.expectedFingerprint !== 'string') throw new Error('移除失效宿主账号需要明确确认并重新核对状态')
    refreshIdentity(await store.snapshot())
    if (!knownProviders.has(canonicalProvider(slotProvider(account)))) throw new Error('此账号不属于当前 UA PRO 供应商')
    const current = (await auths())[account]
    if (!current || authFingerprint(current) !== data.expectedFingerprint) throw new Error('宿主账号已变化，未移除；请重新读取')
    if (current.type !== 'api' || typeof current.key !== 'string' || !current.key.startsWith(PREFIX)) throw new Error('只允许移除本插件的失效连接标记，不移除原生凭据')
    const selected = current.key.slice(PREFIX.length)
    const snapshot = await store.snapshot()
    if (snapshot.connections.some(connection => connection.id === selected && connection.enabled && canonicalProvider(slotProvider(account)) === providerOf(connection))) throw new Error('此宿主账号仍有可用连接，不能作为失效引用移除')
    await removeAuthReference(account, current)
    return { removed: true, account, message: '失效宿主账号引用已移除；其他连接、模板和站点账号保留' }
  }
  const routeKey = scope => `${store.path}:${scope}`
  const modelFetchFor = scope => {
    const key = routeKey(scope)
    const saved = modelRoutes.get(key)
    if (saved && Date.now() - saved.at <= 15 * 60 * 1000) return saved.fetch
    modelRoutes.delete(key)
    return fetchImpl
  }
  const service = createUAService({ store, legacyStore, accountManager, fetchImpl, readAuth, modelCatalog, modelFetchFor, prepareState: () => prepareState(), onConnectionSaved: input.client?.auth?.set ? connection => register(connection, { syncBinding: true, explicit: true }) : undefined,
    onConnectionRemoving: input.magpie ? unregister : undefined,
    onConnectionRemoved: input.magpie ? refreshProviders : undefined,
    restoreHostAccount: input.client?.auth?.set ? restoreHostAccount : undefined,
    removeHostAccount: input.client?.auth?.remove ? removeHostAccount : undefined,
    syncConnections: input.client?.auth?.set ? syncConnections : undefined,
    runtime: async snapshot => {
      const all = await auths()
      const lifecycle = await store.snapshot({ lifecycle: true })
      return { mode: input.magpie ? 'host' : 'standalone', storagePath: store.path, storage,
        hostAccounts, hostAccountErrors,
        connections: await Promise.all((snapshot?.connections ?? []).map(connection => connectionStatus(connection, all, lifecycle))),
        observed: [...observed.values()].filter(item => item.provider === id) }
    } })
  const getNativeConnection = async (auth, provider = {}, accountHint) => {
    if (auth?.type !== 'api' || typeof auth.key !== 'string' || !auth.key.trim()) return null
    const snapshot = await store.snapshot({ secrets: true })
    const marker = auth.key.startsWith(PREFIX) ? auth.key.slice(PREFIX.length) : null
    const selected = auth.metadata?.uaConnectionId ?? marker
    if (marker && selected !== marker) throw new Error('宿主账号引用与连接标记不一致，请核对账号')
    if (selected) {
      const connection = snapshot.connections.find(item => item.id === selected)
      if (!connection || runtimeProviderOf(connection, snapshot) !== id || connection.enabled === false) throw new Error('此连接已移除、停用或属于其他站点')
      return connection
    }
    const configuredSite = snapshot.connections.find(item => runtimeProviderOf(item, snapshot) === id && item.independent && (!auth.metadata?.uaIndependentSite || auth.metadata.uaIndependentSite.toLowerCase() === item.siteId.toLowerCase()))
    const configuredSiteBase = configuredSite && (!auth.metadata?.uaIndependentSite || auth.metadata.uaIndependentSite.toLowerCase() === configuredSite.siteId.toLowerCase()) ? configuredSite.baseURL : undefined
    const configuredBase = auth.metadata?.baseURL ?? auth.metadata?.endpoint ?? configuredSiteBase ?? provider.options?.baseURL ?? provider.api ?? declared.api ?? options.baseURL
    if (!configuredBase) throw new Error('请为当前账号填写上游 Base URL')
    siteRoot(configuredBase)
    const baseURL = new URL(configuredBase).href.replace(/\/+$/, '')
    const all = await auths()
    const owned = slot => typeof slot === 'string' && (slot === id || slot.startsWith(id + '#'))
    const scope = accountHint ?? input.magpie?.account?.(id)
    const matches = Object.entries(all).filter(([slot, saved]) => (owned(slot) || auth.metadata?.uaIndependentSite && slot.startsWith('ua-pro#')) && isDeepStrictEqual(saved, auth))
    const account = owned(scope) && isDeepStrictEqual(all[scope], auth) ? scope : matches.length === 1 ? matches[0][0] : matches.length === 0 && !Object.keys(all).length ? id : null
    if (!account) throw new Error('无法唯一识别当前宿主账号，请从明确的账号入口重新打开')
    const nativeSelectionId = nativeTemplateSelectionId(auth.metadata)
    let connection = snapshot.connections.find(item => runtimeProviderOf(item, snapshot) === id && item.auth.source === 'host' && item.auth.account === account && item.baseURL === baseURL)
    if (connection?.enabled === false) throw new Error('此连接已停用，请在管理页明确启用后再使用')
    if (!connection || nativeSelectionId && connection.nativeTemplateSelectionId !== nativeSelectionId) {
      const selection = nativeSelectionId ? { ...nativeTemplateChoice(snapshot, auth.metadata.uaTemplate, auth.metadata.protocol), id: nativeSelectionId } : null
      const connectionId = connection?.id ?? `host.${digest([id, account, baseURL])}`
      const existing = snapshot.connections.find(item => item.id === connectionId)
      if (!connection && existing) throw new Error('宿主连接身份冲突，未覆盖已有配置')
      const result = await store.saveConnection({ connection: connection ?? { id: connectionId, name: auth.accountId ?? `${id} 账号`, enabled: true, siteId: runtimeProviderOf({ independent: true, siteId }, snapshot) === 'ua-pro' ? '' : siteId, independent: Boolean(siteId),
        baseURL, protocol: selection?.protocol ?? auth.metadata?.protocol ?? 'auto', apiPaths: {}, modelProtocols: {}, models: [],
        auth: { source: 'host', mode: 'api-key', provider: id, account, key: '', value: '' }, modelBindings: {},
        ...(selection ? { binding: selection.binding, nativeTemplateSelectionId: nativeSelectionId } : {}),
        ...(typeof auth.metadata?.newApiAccountId === 'string' ? { newApiAccountId: auth.metadata.newApiAccountId } : {}) } }, selection ? { nativeSelection: selection } : {})
      connection = result.connection
    }
    if (connection.enabled === false) throw new Error('此连接已停用，请在管理页明确启用后再使用')
    return connection
  }
  let hostAccounts = [], hostAccountErrors = []
  const prepareState = async () => {
    const all = await auths()
    const snapshot = await store.snapshot({ lifecycle: true })
    refreshIdentity(snapshot)
    const next = [], errors = []
    for (const [account, auth] of Object.entries(all).filter(([slot]) => siteId ? owns(id, slot) : knownProviders.has(canonicalProvider(slotProvider(slot))))) {
      const provider = canonicalProvider(slotProvider(account))
      const entry = { account, provider, name: auth.accountId || `${provider} 账号`, fingerprint: authFingerprint(auth), removable: false }
      if (slotProvider(account) !== provider) {
        const targets = snapshot.connections.filter(connection => providerOf(connection) === provider)
        const recoverable = auth.type === 'api' && typeof auth.key === 'string' && !auth.key.startsWith(PREFIX) && targets.length > 0 && !targets.some(connection => siteConflict(connection, snapshot))
        next.push({ ...entry, status: 'legacy', recoverable, message: `旧供应商 id 含大写，宿主操作不可达；可核对并恢复到 ${provider}，原凭据保留` })
        errors.push(account)
        continue
      }
      try {
        const connection = provider === id ? await getNativeConnection(auth, declared, account) : snapshot.connections.find(connection => providerOf(connection) === provider && (connection.auth.source === 'host' ? connection.auth.account === account : auth.key === PREFIX + connection.id))
        if (!connection && provider !== id && auth.type === 'api' && !auth.key?.startsWith(PREFIX)) {
          next.push({ ...entry, status: 'native', message: '独立站点原生凭据保留；请从该站点打开管理以核对连接' })
          continue
        }
        if (connection?.auth.source === 'host') await store.confirmRegistration({ id: connection.id, provider, account, expectedRevision: connection.revision })
        next.push({ ...entry, ...(connection ? { connectionId: connection.id, status: 'mapped' } : { status: 'unsupported' }) })
      } catch {
        next.push({ ...entry, status: 'unresolved', removable: auth.type === 'api' && typeof auth.key === 'string' && auth.key.startsWith(PREFIX), message: '宿主账号缺少可用的连接配置；原凭据未改动，请核对存储路径或重新关联' })
        errors.push(account)
      }
    }
    hostAccounts = next
    hostAccountErrors = errors
    updatePresence(await store.snapshot(), all)
  }
  const executeWithAuth = (auth, connection, fallback = readAuth) => async (provider, account) => connection.auth.source === 'host' && connection.auth.provider === provider && connection.auth.account === account
    ? { ...auth, metadata: { baseURL: connection.baseURL, ...auth.metadata } } : fallback(provider, account)
  const management = async () => {
    await prepareState()
    const all = await auths()
    const scope = input.magpie?.account?.(id)
    const owned = Object.keys(all).filter(slot => slot === id || slot.startsWith(id + '#'))
    const account = typeof scope === 'string' && (scope === id || scope.startsWith(id + '#')) ? scope : owned.length === 1 ? owned[0] : null
    const originalAuth = account ? all[account] : undefined
    const connection = originalAuth ? await getNativeConnection(originalAuth, declared, account).catch(() => null) : null
    const hostBinding = originalAuth && connection ? { account, selected: originalAuth.metadata?.newApiAccountId ?? connection.newApiAccountId ?? null, changed: false } : undefined
    const conflict = message => Object.assign(new Error(message), { status: 409 })
    const finishBinding = async () => {
      if (!hostBinding?.changed) return
      if (!isDeepStrictEqual((await auths())[account], originalAuth)) throw conflict('宿主账号已改变，余额绑定未写入；请重新打开核对')
      const bound = (await store.snapshot()).connections.find(item => item.id === connection.id)
      if (!bound) throw conflict('连接已移除，余额绑定未写入')
      let saved
      try { saved = await service.execute('connections/save', { connection: { ...bound, newApiAccountId: hostBinding.selected ?? '' }, expectedRevision: bound.revision }) }
      catch { throw conflict('余额与签到绑定未保存，请重新打开并核对站点与账号') }
      if (saved.registration !== 'registered') throw conflict('绑定已保存在连接中，宿主尚未确认；请重新打开管理页同步')
      hostBinding.changed = false
    }
    const beforeHostHandoff = async rows => {
      await finishBinding()
      const snapshot = await store.snapshot({ lifecycle: true }), latest = await auths()
      for (const row of rows.filter(item => item.status === 'registered')) {
        const saved = snapshot.connections.find(item => item.id === row.connectionId)
        const current = saved && await connectionStatus(saved, latest, snapshot)
        if (current?.status !== 'registered' || current.provider !== row.provider || current.account !== row.account) {
          throw conflict(`宿主账号映射已变化：${row.name || row.connectionId}；请重新读取后核对，此次未返回 Magpie。`)
        }
      }
    }
    const session = await (dependencies.startSetup ?? startSetupServer)({ store: legacyStore, accountManager, hostBinding, uaService: service, finishOnSave: false,
      ...(input.magpie && hostAuthSet ? { hostSyncProvider: id, beforeHostHandoff } : {}) })
    return { url: new URL('pro', session.url).href, method: 'auto', instructions: '在 UA PRO 中管理连接和模板。点击“同步并返回 Magpie”完成当前供应商的同步。',
      async callback(_code, { signal } = {}) {
        let stop, preserveReceipt = false
        try {
          const result = await (signal ? Promise.race([session.finished, new Promise(resolve => { stop = () => resolve({ status: 'cancelled' }); if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true }) })]) : session.finished)
          if (result.status === 'timeout') return { type: 'failed', error: '配置会话已超时；已保存的更改保留' }
          if (signal?.aborted) return { type: 'failed', error: '配置已取消；此前保存的更改保留' }
          if (result.status === 'managed' && result.hostSync) {
            const target = typeof result.provider === 'string' ? canonicalProvider(result.provider) : ''
            if (target !== id || !knownProviders.has(target) || !Array.isArray(result.accounts) || result.accounts.length === 0) {
              return { type: 'failed', error: '宿主同步回交信息无效；账号记录已保留，请重新打开管理页核对' }
            }
            const all = await auths()
            const snapshot = await store.snapshot({ lifecycle: true })
            for (const slot of result.accounts) {
              if (!owns(target, slot) || !all[slot]) return { type: 'failed', error: `宿主账号 ${slot} 已变化；账号记录已保留，请重新打开核对` }
              let matched = false
              for (const item of snapshot.connections) {
                const current = await connectionStatus(item, all, snapshot)
                if (item.enabled && current.status === 'registered' && current.provider === target && current.account === slot) { matched = true; break }
              }
              if (!matched) return { type: 'failed', error: `宿主账号 ${slot} 与 WebUI 连接映射不符；账号记录已保留，请重新同步` }
            }
            // Return only the verified provider so Magpie's completion restores the right row.
            preserveReceipt = true
            return { type: 'success', provider: target }
          }
          try { await finishBinding() }
          catch (error) { return { type: 'failed', error: error.status === 409 ? error.message : '余额与签到绑定未保存，请重新打开管理页核对' } }
          // The host only saves a login that yields a credential or an existing account.
          if (!account && !Object.keys(await auths()).some(slot => slot === id || slot.startsWith(id + '#'))) return { type: 'failed', error: '尚未同步任何连接到宿主；已保存的配置保留，请在管理页点击“同步到宿主”' }
          return { type: 'success' }
        } finally {
          if (stop) signal.removeEventListener('abort', stop)
          if (preserveReceipt && session.retire) await session.retire()
          else await session.close()
        }
      } }
  }
  const resolveAccount = async auth => {
    const matches = Object.entries(await auths()).filter(([slot, saved]) => (slot === id || slot.startsWith(id + '#')) && isDeepStrictEqual(saved, auth))
    return matches.length === 1 ? matches[0][0] : null
  }
  const usageHooks = createUAUsage({ providerId: id, input, options, accountManager, getConnection: getNativeConnection, resolveAccount,
    queryKeyUsage: (connection, auth) => createKeyUsage({ fetchImpl, readAuth: executeWithAuth(auth, connection) })(connection) })
  const nativeAuth = input.magpie ? await createNativeAuthMethod({ store }) : { type: 'api', label: '连接上游 API key', placeholder: '此上游的模型 API key', prompts: [{ type: 'text', key: 'baseURL', message: '上游 Base URL', placeholder: 'https://your-service.example', validate(value) { try { siteRoot(value); return undefined } catch { return '请填写有效的 HTTPS Base URL（本机可用 HTTP）' } } }] }
  host.providers.set(id, { updatePresence, attachConfig, map: getNativeConnection })
  return {
    async config(config) {
      attachConfig(config)
      config.provider[id] ??= declared
      const snapshot = await store.snapshot({ secrets: true, lifecycle: true })
      refreshIdentity(snapshot)
      for (const connection of snapshot.connections.filter(item => item.enabled && providerOf(item) === id)) {
        try { await register(connection) }
        catch { /* A failed account registration must not hide other accounts. */ }
      }
      updatePresence(snapshot, await auths())
    },
    auth: {
      get provider() {
        if (!siteId || !input.magpie) return id
        // The host exposes no sign-out callback to plugins. Observe only file
        // changes while the host enumerates hooks, without a timer or credentials.
        const present = input.directory && !dependencies.readHostAuth ? presentProviders(input.directory) : null
        if (present) return present.has(id) ? id : undefined
        return providerActive ? id : undefined
      },
      methods: [nativeAuth, { type: 'oauth', label: '打开 UA PRO 管理', authorize: management }],
      async loader(getAuth, provider) {
        const auth = await getAuth()
        const connection = await getNativeConnection(auth, provider)
        if (!connection) return {}
        return { baseURL: siteRoot(connection.baseURL) + '/v1', apiKey: '',
          fetch: async (url, init = {}) => {
            const current = await getAuth()
            const bound = await getNativeConnection(current, provider)
            if (!bound) throw new Error('当前账号未登录')
            const headers = new Headers(init.headers)
            const token = headers.get(contextHeader)
            const host = contexts.get(token)?.value ?? {}
            contexts.delete(token)
            headers.delete(contextHeader)
            const transport = createUATransport({ getSnapshot: () => store.snapshot({ secrets: true }), getConnection: snapshot => snapshot.connections.find(item => item.id === bound.id),
              readAuth: executeWithAuth(current, bound), fetchImpl, getContext: () => host,
              observe: value => { observed.set(`${id}:${bound.id}`, { ...value, provider: id, at: new Date().toISOString() }); if (observed.size > 256) observed.delete(observed.keys().next().value) } })
            return transport(url, { ...init, headers })
          } }
      },
      usage: usageHooks.usage,
      checkin: usageHooks.checkin,
    },
    provider: { id, async models(provider = {}, { auth } = {}) {
      const connection = await getNativeConnection(auth, provider)
      if (!connection) return provider.models ?? {}
      const queryAuth = executeWithAuth(auth, connection)
      if (input.magpie) {
        const key = routeKey(await modelQueryScope(connection, queryAuth))
        // Keep the host's account proxy context for management callbacks. Never
        // bind credentials here; queryUAModels resolves them for each request.
        modelRoutes.delete(key)
        modelRoutes.set(key, { at: Date.now(), fetch: AsyncResource.bind((url, init) => fetchImpl(url, init)) })
        if (modelRoutes.size > 128) modelRoutes.delete(modelRoutes.keys().next().value)
      }
      const list = await discoverUA(connection, { fetchImpl, readAuth: queryAuth, catalog: modelCatalog, source: 'host' })
      return Object.fromEntries(list.filter(item => safeModel(item.id)).map(item => {
        const protocol = protocolForModel(connection, item.id)
        const existing = provider.models?.[item.id] ?? {}
        return [item.id, { ...existing, ...item, api: { ...(existing.api ?? {}), id: existing.api?.id ?? item.id, url: apiBase(connection, protocol), npm: SDK_BY_PROTOCOL[protocol] },
          provider: { api: apiBase(connection, protocol), npm: SDK_BY_PROTOCOL[protocol] } }]
      }))
    } },
    async 'chat.headers'(context, output) {
      if (context?.model?.providerID !== id && context?.provider?.info?.id !== id) return
      const now = Date.now()
      for (const [key, item] of contexts) if (now - item.at > 60000) contexts.delete(key)
      if (contexts.size >= 2048) contexts.delete(contexts.keys().next().value)
      const token = randomUUID()
      contexts.set(token, { at: now, value: { sessionID: context.sessionID, model: context.model?.id ?? context.model?.api?.id } })
      output.headers[contextHeader] = token
    },
  }
}

export async function createUASite(input, options, slot) {
  const storage = await prepareUAStorage({ input, options })
  const store = sharedStore(storage.path)
  await store.initialize()
  const state = await store.snapshot()
  const ids = [...new Map(state.connections.filter(item => item.independent && item.siteId).map(item => [item.siteId.toLowerCase(), item.siteId])).values()]
  const siteId = ids[slot]
  if (!input.magpie) return siteId ? createUAPlugin(input, options, { uaStore: store }, siteId) : {}

  // Magpie loads exports once but enumerates their hooks again after auth changes.
  // Keep empty slots invisible without making another plugin load necessary.
  const entry = {}
  hostFor(input, store.path).slots.set(slot, entry)
  if (siteId) {
    entry.provider = `ua-pro-${siteId.toLowerCase()}`
    entry.hooks = await createUAPlugin(input, options, { uaStore: store }, siteId)
  }
  return {
    async config(config) {
      entry.config = config
      await entry.hooks?.config(config)
    },
    get auth() { return entry.hooks?.auth },
    get provider() { return entry.hooks?.auth.provider ? entry.hooks.provider : undefined },
    get 'chat.headers'() { return entry.hooks?.['chat.headers'] },
  }
}
