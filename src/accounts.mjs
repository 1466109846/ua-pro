import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink, stat } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { AccountValidationError, createNewApiClient, isAnyRouterPat, NewApiError, normalizeAccountConfig, safeNewApiMessage, usesAnyRouterSignIn } from './newapi.mjs';
import { scheduleDate, scheduleOccurrence } from './schedule.mjs';

export { AccountValidationError } from './newapi.mjs';
const MAX_ACCOUNTS = 100;
const MAX_HISTORY = 90;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
// All managers sharing a file share the transaction queue and network deduplication.
const sessions = new Map();
const freshStatus = () => ({ stale: false, error: null, lastAttemptAt: null });
const freshCheckin = () => ({ date: null, checkedAt: null, lastAttemptAt: null, rewardQuota: null, state: 'unknown', message: '' });
const identity = a => JSON.stringify([a.siteUrl, a.siteType, a.userId || `username:${a.username}`]);
const balanceIdentity = a => JSON.stringify([a.siteUrl, a.userId || `username:${a.username}`]);
const loginIdentity = a => JSON.stringify([a.siteUrl, a.siteType, a.userId, a.username]);
// AgentRouter signs in with a password, regardless of the stored balance session.
const checkinFingerprint = a => createHash('sha256').update(JSON.stringify([
  a.siteUrl, a.siteType, a.userId,
  ...(a.siteType === 'agentrouter' ? [a.username, a.password] : [a.authMode, a.authMode === 'token' ? a.accessToken : a.cookie]),
])).digest('hex');
const ALIAS_CREDENTIAL_CONFLICT = '同一站点账号的别名使用不同登录凭据，请单独选择账号签到或统一凭据后重试。';
const missing = () => new AccountValidationError('账号不存在。', 404);
const own = (state, id) => { const account = state.accounts.find(a => a.id === id); if (!account) throw missing(); return account; };
const successful = result => ['success', 'already', 'already_checked'].includes(result?.state);
const day = value => new Date(value).toISOString().slice(0, 10);
const amount = (quota, divisor) => quota === null || quota === undefined || !Number.isFinite(quota / divisor) ? null : quota / divisor;
const localDay = (value, timeZone) => {
  const at = value instanceof Date ? value : typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
  if (at === null) return null;
  try { return scheduleDate(at, timeZone); } catch { return null; }
};
function attemptDay(checkin, timeZone) {
  return localDay(checkin?.lastAttemptAt, timeZone) ?? localDay(checkin?.checkedAt, timeZone);
}

function projectSnapshot(snapshot, divisor) {
  if (!snapshot) return null;
  return { at: snapshot.at, quota: snapshot.quota, usedQuota: snapshot.usedQuota, requestCount: snapshot.requestCount,
    remaining: amount(snapshot.quota, divisor), used: amount(snapshot.usedQuota, divisor),
    deltaBalance: amount(snapshot.deltaQuota, divisor), deltaUsed: amount(snapshot.deltaUsedQuota, divisor),
    deltaRequests: snapshot.deltaRequests, reset: snapshot.reset };
}

function publicAccount(account) {
  const config = normalizeAccountConfig(account);
  const secrets = { accessToken: Boolean(account.accessToken), cookie: Boolean(account.cookie) };
  // Keep legacy New API clients byte-compatible; AgentRouter always needs the password flag.
  if (config.siteType === 'agentrouter' || config.password) secrets.password = Boolean(account.password);
  return { id: account.id, revision: account.revision, ...config, accessToken: '', cookie: '', password: '', secrets,
    snapshot: projectSnapshot(account.snapshot, account.quotaPerUnit),
    history: account.history.map(item => projectSnapshot(item, account.quotaPerUnit)),
    status: { ...account.status },
    checkin: { date: account.checkin.date, checkedAt: account.checkin.checkedAt,
      lastAttemptAt: account.checkin.lastAttemptAt ?? null, rewardQuota: account.checkin.rewardQuota,
      reward: amount(account.checkin.rewardQuota, account.quotaPerUnit), state: account.checkin.state, message: account.checkin.message } };
}

function alreadyResult(account, source) {
  const current = publicAccount(account);
  const recorded = source ?? account;
  const rewardQuota = Number.isSafeInteger(recorded.checkin?.rewardQuota) && recorded.checkin.rewardQuota >= 0
    ? recorded.checkin.rewardQuota : current.checkin.rewardQuota;
  return { ...current, checkin: { ...current.checkin,
    date: recorded.checkin?.date ?? current.checkin.date,
    checkedAt: recorded.checkin?.checkedAt ?? current.checkin.checkedAt,
    lastAttemptAt: recorded.checkin?.lastAttemptAt ?? current.checkin.lastAttemptAt,
    rewardQuota,
    reward: amount(rewardQuota, account.quotaPerUnit),
    state: 'already', message: '今日已签到。' } };
}

function totalsFor(accounts) {
  const groups = new Map();
  for (const account of accounts) {
    if (!groups.has(account.unit)) groups.set(account.unit, []);
    groups.get(account.unit).push(account);
  }
  return Object.fromEntries([...groups].map(([unit, configured]) => {
    const unique = new Map();
    for (const account of configured) {
      const previous = unique.get(identity(account));
      // Prefer a current successful snapshot; aliases never multiply money.
      if (!previous || !previous.snapshot && account.snapshot || previous.status.stale && !account.status.stale && account.snapshot || previous.status.stale === account.status.stale && (account.snapshot?.at ?? '') > (previous.snapshot?.at ?? '')) unique.set(identity(account), account);
    }
    const entries = [...unique.values()];
    const available = entries.filter(a => a.snapshot);
    const total = key => {
      if (!available.length || available.some(a => a.snapshot[key] === null)) return null;
      const value = available.reduce((sum, a) => sum + a.snapshot[key], 0);
      return Number.isFinite(value) ? value : null;
    };
    const delta = key => available.length === entries.length && entries.every(a => !a.status.stale && a.snapshot[key] !== null) ? total(key) : null;
    return [unit, { remaining: total('remaining'), used: total('used'), deltaBalance: delta('deltaBalance'), deltaUsed: delta('deltaUsed'),
      accountCount: entries.length, configuredCount: configured.length, availableCount: available.length, staleCount: entries.filter(a => a.status.stale).length }];
  }));
}

/** Independent accounts.json; all methods are async, and no network occurs on CRUD. */
export function createAccountManager({ path, fetchImpl, now = () => new Date(), uuid = randomUUID, client } = {}) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new AccountValidationError('账号文件必须使用绝对路径。');
  path = resolve(path);
  const key = process.platform === 'win32' ? path.toLowerCase() : path;
  if (!sessions.has(key)) sessions.set(key, { tail: Promise.resolve(), refreshes: new Map(), checkins: new Map() });
  const session = sessions.get(key);
  const api = client ?? createNewApiClient({ fetchImpl, now });
  const timestamp = () => new Date(now()).toISOString();
  const locked = task => {
    const result = session.tail.then(task, task);
    session.tail = result.catch(() => {});
    return result;
  };

  async function read() {
    try {
      if ((await stat(path)).size > MAX_FILE_BYTES) throw new Error();
      const state = JSON.parse(await readFile(path, 'utf8'));
      if (state.version !== 1 || !Array.isArray(state.accounts) || state.accounts.length > MAX_ACCOUNTS) throw new Error();
      const ids = new Set();
      for (const account of state.accounts) {
        if (!account || typeof account.id !== 'string' || !account.id || ids.has(account.id) || typeof account.revision !== 'string' || !Array.isArray(account.history) || account.history.length > MAX_HISTORY || !account.status || !account.checkin) throw new Error();
        Object.assign(account, normalizeAccountConfig(account));
        ids.add(account.id);
      }
      return state;
    } catch (error) {
      if (error?.code === 'ENOENT') return { version: 1, accounts: [] };
      throw new AccountValidationError('账号文件无法读取。', 500);
    }
  }

  async function write(state) {
    let temporary; let handle;
    try {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      temporary = `${path}.${randomUUID()}.tmp`;
      handle = await open(temporary, 'wx', 0o600);
      await handle.writeFile(JSON.stringify(state, null, 2), 'utf8');
      await handle.sync();
      await handle.close(); handle = null;
      await rename(temporary, path); temporary = null;
    } catch { throw new AccountValidationError('账号文件无法保存。', 500); }
    finally { if (handle) await handle.close().catch(() => {}); if (temporary) await unlink(temporary).catch(() => {}); }
  }

  async function list() {
    return locked(async () => { const accounts = (await read()).accounts.map(publicAccount); return { accounts, totals: totalsFor(accounts) }; });
  }
  async function get(id) { return locked(async () => publicAccount(own(await read(), id))); }

  async function save(raw, clearSecrets = []) {
    if (!Array.isArray(clearSecrets) || clearSecrets.some(name => !['accessToken', 'cookie', 'password'].includes(name))) throw new AccountValidationError('清除凭据的字段无效。');
    const config = normalizeAccountConfig(raw);
    return locked(async () => {
      const state = await read();
      const previous = raw.id === undefined ? null : own(state, raw.id);
      if (previous && raw.revision !== undefined && raw.revision !== previous.revision) {
        throw new AccountValidationError('账号配置已更改，请刷新后重试。', 409);
      }
      if (!previous && state.accounts.length >= MAX_ACCOUNTS) throw new AccountValidationError('最多保存 100 个账号。', 409);
      if (config.schedule.enabled && state.accounts.some(account => account !== previous
        && identity(account) === identity(config) && account.schedule.enabled)) {
        throw new AccountValidationError('自动签到设置冲突。', 400, {
          'schedule.enabled': '同一站点账号的别名只能设置一份自动签到，请先关闭另一份',
        });
      }
      const sameAccount = previous && balanceIdentity(previous) === balanceIdentity(config);
      const sameLogin = previous && loginIdentity(previous) === loginIdentity(config);
      for (const secret of ['accessToken', 'cookie', 'password']) {
        const preserve = secret === 'password' ? sameLogin : sameAccount;
        config[secret] = config[secret] || (!preserve || clearSecrets.includes(secret) ? '' : previous?.[secret] ?? '');
      }
      // Updating a login password must clear prior check-in state so manual and scheduled runs immediately use it;
      // replacing a New API credential also clears a same-day failure block without losing confirmed success.
      const passwordChanged = Boolean(previous && config.password !== previous.password);
      const credentialReplaced = passwordChanged || Boolean(previous && config.siteType === 'newapi' && (
        (config.accessToken && config.accessToken !== previous.accessToken) ||
        (config.cookie && config.cookie !== previous.cookie)
      ));
      const keepCheckin = sameLogin && !passwordChanged && (!credentialReplaced || successful(previous.checkin));
      const account = { ...config, id: previous?.id ?? uuid(), revision: randomUUID(),
        snapshot: sameAccount ? previous.snapshot : null,
        history: sameAccount ? previous.history : [],
        status: sameAccount ? previous.status : freshStatus(),
        checkin: keepCheckin ? previous.checkin : freshCheckin() };
      if (typeof account.id !== 'string' || !account.id || state.accounts.some(a => a.id === account.id && a !== previous)) throw new AccountValidationError('无法创建唯一账号 ID。', 409);
      if (previous) state.accounts[state.accounts.indexOf(previous)] = account;
      else state.accounts.push(account);
      await write(state);
      return publicAccount(account);
    });
  }

  async function remove(id) {
    return locked(async () => { const state = await read(); own(state, id); state.accounts = state.accounts.filter(a => a.id !== id); await write(state); return { removed: true }; });
  }

  async function performRefresh(captured) {
    const at = timestamp();
    let reading; let failure;
    try {
      reading = await api.balance({ ...captured });
      if (!reading || !Number.isSafeInteger(reading.quota) || !Number.isSafeInteger(reading.usedQuota) || reading.usedQuota < 0) throw new NewApiError('response');
      if (reading.requestCount !== null && (!Number.isSafeInteger(reading.requestCount) || reading.requestCount < 0)) throw new NewApiError('response');
    } catch (error) { failure = safeNewApiMessage(error); }
    return locked(async () => {
      const state = await read(); const current = own(state, captured.id);
      if (current.revision !== captured.revision || identity(current) !== identity(captured)) return publicAccount(current);
      current.status = { lastAttemptAt: at, stale: Boolean(failure), error: failure ?? null };
      if (!failure) {
        const prior = current.snapshot;
        const usedReset = Boolean(prior && reading.usedQuota < prior.usedQuota);
        const countsAvailable = prior?.requestCount != null && reading.requestCount !== null;
        const requestReset = countsAvailable && reading.requestCount < prior.requestCount;
        current.snapshot = { at: reading.at && Number.isFinite(Date.parse(reading.at)) ? new Date(reading.at).toISOString() : at,
          quota: reading.quota, usedQuota: reading.usedQuota, requestCount: reading.requestCount,
          deltaQuota: prior ? reading.quota - prior.quota : null,
          deltaUsedQuota: prior && !usedReset ? reading.usedQuota - prior.usedQuota : null,
          deltaRequests: countsAvailable && !requestReset ? reading.requestCount - prior.requestCount : null,
          reset: usedReset || requestReset };
        current.history = [...current.history, current.snapshot].slice(-MAX_HISTORY);
      }
      await write(state);
      return publicAccount(current);
    });
  }

  async function refresh(id) {
    const captured = await locked(async () => structuredClone(own(await read(), id)));
    if (!captured.enabled) return publicAccount(captured);
    const requestKey = `${id}:${captured.revision}`;
    if (!session.refreshes.has(requestKey)) {
      const pending = performRefresh(captured).finally(() => { if (session.refreshes.get(requestKey) === pending) session.refreshes.delete(requestKey); });
      session.refreshes.set(requestKey, pending);
    }
    return session.refreshes.get(requestKey);
  }

  function checkinResult(result, at, timeZone = 'UTC') {
    const states = ['success', 'already', 'disabled', 'requires_verification', 'unknown', 'error'];
    const state = result?.state === 'already_checked' ? 'already' : states.includes(result?.state) ? result.state : 'error';
    const validDate = /^\d{4}-\d{2}-\d{2}$/u.test(result?.date ?? '') && Number.isFinite(Date.parse(result.date)) && day(result.date) === result.date;
    const fallbackDay = localDay(at, timeZone) ?? day(at);
    const messages = { success: '签到成功。', already: '今日已签到。', disabled: '站点未启用签到。', requires_verification: '请前往站点完成验证码后签到。', unknown: '签到结果未确认，请在站点确认记录；不会自动重试。', error: '签到未完成，请前往站点检查。' };
    return { date: successful({ state }) ? validDate ? result.date : fallbackDay : null,
      checkedAt: successful({ state }) ? at : null,
      lastAttemptAt: at,
      rewardQuota: successful({ state }) && Number.isSafeInteger(result.rewardQuota) && result.rewardQuota >= 0 ? result.rewardQuota : null,
      state, message: messages[state],
      // Returned site dates are authoritative; the configured schedule zone is the fallback.
      dedupeDay: successful({ state }) ? fallbackDay : null };
  }

  async function performCheckin(captured, aliases, options) {
    const at = timestamp(); let result; let authUpdate = null;
    try {
      const response = await api.checkin({ ...captured }, options);
      result = checkinResult(response, at, captured.schedule.timeZone);
      if (response?.authenticated === true) {
        const session = typeof response.cookie === 'string' && response.cookie
          && response.cookie.length <= 32768 && !CONTROL.test(response.cookie) ? response.cookie : null;
        if (typeof response.userId === 'string' && /^[1-9]\d*$/u.test(response.userId) && response.userId.length <= 32) {
          authUpdate = { ...authUpdate, userId: response.userId };
        }
        if (session) {
          authUpdate = { ...authUpdate, cookie: session };
          // A password-only AgentRouter login can immediately use its new session.
          // Existing PATs are never downgraded or replaced.
          if (captured.authMode === 'token' && !captured.accessToken) authUpdate.authMode = 'cookie';
        }
      }
    } catch (error) {
      const code = error instanceof NewApiError ? error.code : null;
      const state = code === 'turnstile' ? 'requires_verification' : code === 'ambiguous' ? 'unknown' : 'error';
      result = { ...checkinResult({ state }, at, captured.schedule.timeZone), message: safeNewApiMessage(error) };
    }
    const capturedIdentity = identity(captured);
    const fingerprint = checkinFingerprint(captured);
    const updated = await locked(async () => {
      const state = await read(); const initiator = state.accounts.find(a => a.id === captured.id);
      if (!initiator || initiator.revision !== captured.revision || identity(initiator) !== capturedIdentity
        || checkinFingerprint(initiator) !== fingerprint) return [];
      const written = [];
      const applyResult = current => {
        const priorLogin = loginIdentity(current); const priorMode = current.authMode;
        if (authUpdate?.userId) current.userId = authUpdate.userId;
        if (authUpdate?.cookie) current.cookie = authUpdate.cookie;
        if (authUpdate?.authMode && current.authMode === 'token' && !current.accessToken) current.authMode = authUpdate.authMode;
        // Discovered login fields invalidate an editor opened before authentication.
        if (loginIdentity(current) !== priorLogin || current.authMode !== priorMode) current.revision = randomUUID();
        current.checkin = { ...result };
        written.push({ id: current.id, revision: current.revision });
      };
      applyResult(initiator);
      for (const alias of aliases) {
        const current = state.accounts.find(a => a.id === alias.id);
        if (current && current !== initiator && current.revision === alias.revision && identity(current) === capturedIdentity
          && checkinFingerprint(current) === fingerprint) applyResult(current);
      }
      await write(state); return written;
    });
    if (successful(result)) {
      // A later refresh failure only marks the balance stale, never changes checkin success.
      for (const alias of updated) {
        try {
          const current = await locked(async () => own(await read(), alias.id));
          if (current.revision === alias.revision) await refresh(alias.id);
        } catch { /* A removed alias or a failed refresh cannot undo a confirmed checkin. */ }
      }
    }
  }

  async function checkin(id, { turnstileToken, expectedRevision, requireMatchingAliases = false } = {}) {
    const selection = await locked(async () => {
      const state = await read(); const captured = own(state, id);
      if (expectedRevision !== undefined) {
        if (expectedRevision !== captured.revision) throw new AccountValidationError('账号配置已更改，本次自动签到已取消。', 409);
        if (!captured.schedule.enabled || !scheduleOccurrence(captured.schedule, new Date(now()))) {
          throw new AccountValidationError('自动签到已关闭或已错过指定时间，本次未执行。', 409);
        }
      }
      if (!captured.enabled || !captured.checkinEnabled) return { skip: publicAccount(captured) };
      // Check the current id/revision before joining; identity, not revision, deduplicates POSTs.
      const requestKey = identity(captured);
      const fingerprint = checkinFingerprint(captured);
      const matchingIdentity = state.accounts.filter(a => identity(a) === requestKey);
      // A batch may have waited for another identity, so recheck before starting or joining any POST.
      if (requireMatchingAliases && matchingIdentity.some(a => a.enabled && a.checkinEnabled && checkinFingerprint(a) !== fingerprint)) {
        throw new AccountValidationError(ALIAS_CREDENTIAL_CONFLICT, 409);
      }
      const running = session.checkins.get(requestKey);
      if (running) {
        if (running.fingerprint !== fingerprint) throw new AccountValidationError('旧凭据的签到仍在进行，请等待结束后手动再签到；本次未发送请求。', 409);
        return { pending: running.pending };
      }
      const sameIdentity = matchingIdentity.filter(a => checkinFingerprint(a) === fingerprint);
      const scheduleDay = localDay(now(), captured.schedule.timeZone);
      if (expectedRevision !== undefined && scheduleDay) {
        // A manual or earlier timer attempt at any result blocks a second automatic POST
        // for the same local schedule day; the persisted first record is never rewritten.
        const attempted = sameIdentity.find(a => attemptDay(a.checkin, captured.schedule.timeZone) === scheduleDay);
        if (attempted) {
          return { skip: successful(attempted.checkin) ? alreadyResult(captured, attempted) : publicAccount(captured) };
        }
      }
      // AnyRouter PATs read the site's month calendar, whose day can differ from the schedule zone.
      const hasCalendar = captured.siteType === 'newapi' && (!usesAnyRouterSignIn(captured) || isAnyRouterPat(captured));
      const authoritative = hasCalendar && api.authoritativeCheckinDay;
      const known = sameIdentity.find(a => successful(a.checkin)
        && (attemptDay(a.checkin, captured.schedule.timeZone) ?? a.checkin.dedupeDay ?? a.checkin.date) === scheduleDay);
      if (known && !authoritative) {
        // Protocols without a calendar report same-day repeats from the first confirmed record.
        if (!hasCalendar) return { skip: alreadyResult(captured, known) };
        if (captured !== known) { captured.checkin = { ...known.checkin }; await write(state); }
        return { skip: publicAccount(captured) };
      }
      const aliases = sameIdentity.filter(a => a.enabled && a.checkinEnabled).map(a => ({ id: a.id, revision: a.revision }));
      const pending = performCheckin(structuredClone(captured), aliases, { turnstileToken }).finally(() => {
        if (session.checkins.get(requestKey)?.pending === pending) session.checkins.delete(requestKey);
      });
      session.checkins.set(requestKey, { fingerprint, pending });
      // Do not await network while holding the file transaction queue.
      return { pending };
    });
    if (selection.skip) return selection.skip;
    await selection.pending;
    return get(id);
  }

  async function refreshAll() {
    const { accounts } = await list();
    for (const account of accounts.filter(a => a.enabled)) {
      try { await refresh(account.id); } catch { /* Isolate deletion and individual account failures. */ }
    }
    return list();
  }
  async function checkinAll() {
    const accounts = await locked(async () => (await read()).accounts.filter(a => a.enabled && a.checkinEnabled)
      .map(a => ({ id: a.id, identity: identity(a), fingerprint: checkinFingerprint(a) })));
    const groups = new Map();
    for (const account of accounts) {
      if (!groups.has(account.identity)) groups.set(account.identity, []);
      groups.get(account.identity).push(account);
    }
    const errors = [];
    for (const aliases of groups.values()) {
      if (new Set(aliases.map(a => a.fingerprint)).size > 1) {
        errors.push(...aliases.map(a => ({ id: a.id, message: ALIAS_CREDENTIAL_CONFLICT })));
        continue;
      }
      try { await checkin(aliases[0].id, { requireMatchingAliases: true }); }
      catch (error) {
        const message = error instanceof AccountValidationError ? error.message : '签到未完成，请单独选择账号签到后重试。';
        errors.push(...aliases.map(a => ({ id: a.id, message })));
      }
    }
    const result = await list();
    return errors.length ? { ...result, errors } : result;
  }
  return { list, get, save, remove, refresh, checkin, refreshAll, checkinAll };
}
