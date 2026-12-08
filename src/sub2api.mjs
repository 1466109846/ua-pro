import { proxyAwareFetch } from './proxy-fetch.mjs';
import { normalizeSchedule, ScheduleValidationError } from './schedule.mjs';
import { AccountValidationError } from './account-errors.mjs';

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
const ENCODED_CONTROL = /%(?:0[0-9a-f]|1[0-9a-f]|7f|[89][0-9a-f])/iu;
const RESPONSE_LIMIT = 1024 * 1024;
const TIMEOUT_MS = 15000;
const QUOTA_PER_UNIT = 1000000;
const USER_AGENT = 'opencode/1.19.6';
const BALANCE_PATHS = Object.freeze(['/api/v1/user/profile', '/api/v1/auth/me', '/api/v1/users/profile']);

export const SUB2API_TEMPLATES = Object.freeze({
  panel: Object.freeze({ label: 'Panel 站点', statusPath: '/api/v1/user/checkin', checkinPath: '/api/v1/user/checkin' }),
  custom: Object.freeze({ label: 'Custom 站点', statusPath: '/api/checkin/status', checkinPath: '/api/checkin' }),
  redeem: Object.freeze({ label: 'Redeem 站点', statusPath: '/api/v1/redeem/checkin', checkinPath: '/api/v1/redeem/checkin' }),
});

const ERROR_MESSAGES = Object.freeze({
  auth: 'Sub2API Web Token 无效或已过期，请重新填写访问令牌。',
  credentials: '请填写 Sub2API Web Token。',
  refresh: 'Sub2API 访问令牌已过期，刷新令牌也无法更新登录状态。',
  http: 'Sub2API 站点请求失败，请检查站点地址和模板。',
  response: 'Sub2API 站点返回了无法识别的数据。',
  checkin: 'Sub2API 签到未完成，请在站点确认签到条件。',
  disabled: 'Sub2API 站点暂未开放签到。',
  network: '无法连接 Sub2API 站点，请检查地址、网络或代理。',
  timeout: 'Sub2API 站点请求超时，请稍后重试。',
  redirect: 'Sub2API 站点返回了重定向；为保护凭据，已停止请求。',
  balance: 'Sub2API 余额查询失败，请检查站点的余额接口。',
  turnstile: 'Sub2API 站点需要人机验证，请先在站点完成验证。',
  ambiguous: 'Sub2API 签到请求已提交，但结果未能确认，请在站点核实后再操作。',
});

export class Sub2ApiError extends Error {
  constructor(code = 'network', status = null) {
    const safeCode = Object.hasOwn(ERROR_MESSAGES, code) ? code : 'network';
    super(ERROR_MESSAGES[safeCode]);
    this.name = 'Sub2ApiError';
    this.code = safeCode;
    this.status = Number.isInteger(status) ? status : null;
  }
}

export function safeSub2ApiMessage(error) {
  return ERROR_MESSAGES[error instanceof Sub2ApiError ? error.code : 'network'] ?? ERROR_MESSAGES.network;
}

export function isSub2ApiAccount(account) {
  return account?.siteType === 'sub2api';
}

function textField(raw, key, fallback, limit, fields) {
  const value = raw[key] === undefined ? fallback : raw[key];
  if (typeof value !== 'string' || CONTROL.test(value) || value.length > limit) {
    fields[key] = '请输入不含控制字符且长度合理的文本。';
    return '';
  }
  return value.trim();
}

function urlField(value, key, fields, { required = false, hint = false } = {}) {
  if (!value) {
    if (required) fields[key] = '请输入 HTTPS 站点地址；本机回环地址可使用 HTTP。';
    return '';
  }
  try {
    const url = new URL(value);
    const loopback = /^127(?:\.\d{1,3}){3}$/u.test(url.hostname)
      || ['localhost', '::1', '[::1]'].includes(url.hostname.toLowerCase());
    if (!/^https?:\/\/[^/?#]+/iu.test(value) || !['http:', 'https:'].includes(url.protocol)
      || (url.protocol === 'http:' && !loopback) || url.username || url.password
      || (!hint && (value.includes('?') || value.includes('#')))
      || /\s|\\/u.test(value) || ENCODED_CONTROL.test(value)) throw new Error();
    return hint ? url.href : url.href.replace(/\/+$/u, '');
  } catch {
    fields[key] = '请输入无账号密码的 HTTPS 地址；API 根地址不能含查询参数或片段，本机回环地址可使用 HTTP。';
    return '';
  }
}

function proxyField(value, fields) {
  if (!value) return '';
  try {
    const url = new URL(value);
    if (!/^http:\/\//iu.test(value) || url.protocol !== 'http:' || !url.hostname
      || url.username || url.password || url.pathname !== '/'
      || value.includes('?') || value.includes('#') || /\s|\\/u.test(value) || ENCODED_CONTROL.test(value)) throw new Error();
    return url.href.replace(/\/$/u, '');
  } catch {
    fields.proxyUrl = '请填写 http://主机:端口 形式的 HTTP 代理；不支持 SOCKS、HTTPS 代理、账号密码、路径或查询参数。';
    return '';
  }
}

function scheduleFields(raw, fields) {
  try { return normalizeSchedule(raw.schedule); }
  catch (error) {
    if (!(error instanceof ScheduleValidationError)) throw error;
    const messages = {
      schedule: '请填写有效的自动签到设置。',
      'schedule.enabled': '自动签到必须为开关值。',
      'schedule.time': '请输入 HH:mm 格式的时间，范围为 00:00 至 23:59。',
      'schedule.timeZone': '请选择有效的时区，例如 Asia/Shanghai 或 UTC。',
    };
    for (const field of Object.keys(error.fields)) fields[field] = messages[field] ?? messages.schedule;
    return normalizeSchedule();
  }
}

export function normalizeSub2ApiConfig(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AccountValidationError();
  const fields = {};
  const name = textField(raw, 'name', 'Sub2API', 100, fields);
  if (!name) fields.name = '请输入账号名称。';
  const siteType = textField(raw, 'siteType', 'sub2api', 16, fields);
  if (siteType !== 'sub2api') fields.siteType = '站点类型必须是 sub2api。';
  const sub2apiTemplate = textField(raw, 'sub2apiTemplate', 'panel', 16, fields);
  if (!Object.hasOwn(SUB2API_TEMPLATES, sub2apiTemplate)) fields.sub2apiTemplate = '请选择 Panel、Custom 或 Redeem 签到模板。';
  const sub2apiBalancePath = textField(raw, 'sub2apiBalancePath', 'auto', 64, fields);
  if (sub2apiBalancePath !== 'auto' && !BALANCE_PATHS.includes(sub2apiBalancePath)) fields.sub2apiBalancePath = '请选择自动识别或有效的 Sub2API 余额接口。';
  const siteUrl = urlField(textField(raw, 'siteUrl', '', 2048, fields), 'siteUrl', fields, { required: true });
  const sub2apiLoginUrl = urlField(textField(raw, 'sub2apiLoginUrl', '', 2048, fields), 'sub2apiLoginUrl', fields, { hint: true });
  const proxyUrl = proxyField(textField(raw, 'proxyUrl', '', 2048, fields), fields);
  const username = textField(raw, 'username', '', 256, fields);
  if (!username) fields.username = '请输入账号邮箱或登录名，用于区分账号。';
  if (raw.authMode !== undefined && raw.authMode !== 'token') fields.authMode = 'Sub2API 必须使用 Web Token。';
  const accessToken = textField(raw, 'accessToken', '', 16384, fields);
  const refreshToken = textField(raw, 'refreshToken', '', 16384, fields);
  if (/^sk-/iu.test(accessToken)) fields.accessToken = '请填写网页登录的 auth_token，不能使用模型 API Key。';
  const unit = textField(raw, 'unit', sub2apiTemplate === 'redeem' ? 'CNY' : 'credits', 32, fields);
  if (!unit) fields.unit = '请输入单位标签。';
  const flag = key => raw[key] === undefined ? true : raw[key] === true;
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') fields.enabled = '必须为开关值。';
  if (raw.checkinEnabled !== undefined && typeof raw.checkinEnabled !== 'boolean') fields.checkinEnabled = '必须为开关值。';
  const schedule = scheduleFields(raw, fields);
  if (Object.keys(fields).length) throw new AccountValidationError('账号配置无效。', 400, fields);
  return { name, enabled: flag('enabled'), siteUrl, siteType: 'sub2api', sub2apiTemplate, sub2apiBalancePath,
    sub2apiLoginUrl, proxyUrl, userId: '', username, password: '', authMode: 'token', accessToken, cookie: '', refreshToken,
    quotaPerUnit: QUOTA_PER_UNIT, unit, checkinEnabled: flag('checkinEnabled'), schedule };
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function businessOk(payload) {
  return record(payload) && (!Object.hasOwn(payload, 'code') || payload.code === 0 || payload.code === '0')
    && payload.success !== false;
}

function dataOf(payload) {
  return Object.hasOwn(payload, 'data') ? payload.data : payload;
}

function businessFailure(payload, status, code = 'checkin') {
  return new Sub2ApiError([401, 403, '401', '403'].includes(payload?.code) ? 'auth' : code, status);
}

function successfulData(payload, status, code = 'checkin') {
  if (status < 200 || status >= 300) throw new Sub2ApiError('http', status);
  if (!businessOk(payload)) throw businessFailure(payload, status, code);
  const data = code === 'balance' ? payload.data : dataOf(payload);
  if (!record(data)) throw new Sub2ApiError('response', status);
  return data;
}

function challengeResponse(text, payload, headers) {
  if (headers?.get?.('cf-mitigated') === 'challenge'
    || /cf-chl-|\/cdn-cgi\/challenge-platform|cf-turnstile|challenges\.cloudflare\.com\/turnstile/iu.test(text)) return true;
  const data = record(payload) && record(payload.data) ? payload.data : payload;
  return [payload, data].some(item => record(item) && (
    item.turnstile_required === true || item.captcha_required === true
    || /^(?:TURNSTILE|CAPTCHA|CHALLENGE)_(?:REQUIRED|FAILED|INVALID)$/u.test(String(item.reason ?? item.code ?? ''))
    || (typeof item.message === 'string' && /\b(?:turnstile|captcha)(?:\s+verification)?\s+(?:is\s+)?(?:required|failed|invalid)\b|(?:请完成|需要|未通过)人机验证|验证码(?:验证)?失败/iu.test(item.message))
  ));
}

function duplicateClaim(template, status, payload) {
  const data = record(payload) && record(payload.data) ? payload.data : payload;
  const codes = [payload?.code, data?.code];
  if (status === 401 || status === 403 || status >= 500
    || codes.some(code => [401, 403, '401', '403'].includes(code) || Number(code) >= 500)) return false;
  const items = [payload, data].filter(record);
  const claimedReason = items.some(item => item.reason === 'CHECKIN_ALREADY_CLAIMED');
  if (template === 'panel') return claimedReason;
  if (template === 'custom') return status === 409 || codes.some(code => code === 409 || code === '409') || claimedReason;
  return status === 409 || codes.some(code => code === 409 || code === '409') || items.some(item => [item.reason, item.message].some(value => typeof value === 'string'
    && /^(?:already|CHECKIN_ALREADY_CLAIMED)$|\balready\s+(?:checked(?:[ -]in)?|signed[ -]in|claimed|redeemed)\b|已签到|已领取/iu.test(value.trim())));
}

function rewardQuota(value) {
  if (typeof value !== 'number' && (typeof value !== 'string'
    || !/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(value.trim()))) return null;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) return null;
  const scaled = amount * QUOTA_PER_UNIT;
  const quota = Math.round(scaled);
  const tolerance = Math.max(1e-7, Math.abs(scaled) * Number.EPSILON * 4);
  return Number.isSafeInteger(quota) && Math.abs(quota - scaled) <= tolerance ? quota : null;
}

function balanceQuota(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const text = String(value).trim();
  if (text.length > 128) return null;
  const match = /^(-?)(\d+(?:\.\d*)?|\.\d+)(?:e([+-]?\d+))?$/iu.exec(text);
  if (!match) return null;
  const [whole, fraction = ''] = match[2].split('.');
  const digits = `${whole}${fraction}`.replace(/^0+/u, '');
  if (!digits) return 0;
  const shift = 6 - fraction.length + Number(match[3] ?? 0);
  if (!Number.isSafeInteger(shift)) return null;
  let scaled;
  if (shift >= 0) {
    if (digits.length + shift > 16) return null;
    scaled = digits + '0'.repeat(shift);
  } else {
    if (-shift >= digits.length || /[1-9]/u.test(digits.slice(shift))) return null;
    scaled = digits.slice(0, shift);
  }
  const quota = Number(scaled);
  return Number.isSafeInteger(quota) ? (match[1] ? -quota : quota) : null;
}

function dateValue(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return null;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value ? value : null;
}

function outcome(account, data, state) {
  return { state, date: dateValue(data.checkin_date) ?? dateValue(data.date),
    rewardQuota: rewardQuota(account.sub2apiTemplate === 'redeem' ? data.reward : data.amount) };
}

function statusResult(account, payload, status) {
  const data = successfulData(payload, status);
  if (data.enabled === false) return { state: 'disabled', date: null, rewardQuota: null };
  if (data.enabled !== undefined && typeof data.enabled !== 'boolean') throw new Sub2ApiError('response', status);
  const checked = account.sub2apiTemplate === 'panel' ? data.claimed_today : data.checked_in;
  if (typeof checked !== 'boolean') throw new Sub2ApiError('response', status);
  if (checked) return outcome(account, data, 'already');
  if (account.sub2apiTemplate === 'custom') {
    if (data.can_checkin === false) return { state: 'disabled', date: null, rewardQuota: null };
    if (data.can_checkin !== true) throw new Sub2ApiError('response', status);
  }
  return { state: 'unchecked' };
}

function claimResult(account, payload, status) {
  if (duplicateClaim(account.sub2apiTemplate, status, payload)) {
    const data = record(payload.data) ? payload.data : payload;
    return outcome(account, data, 'already');
  }
  const data = successfulData(payload, status);
  const checked = account.sub2apiTemplate === 'panel' ? data.claimed_today : data.checked_in;
  if (checked !== undefined && checked !== true) throw new Sub2ApiError('response', status);
  const amount = account.sub2apiTemplate === 'redeem' ? data.reward : data.amount;
  if (payload.code === undefined && payload.success !== true && data.success !== true
    && checked !== true && rewardQuota(amount) === null) throw new Sub2ApiError('response', status);
  return outcome(account, data, 'success');
}

function cancelBody(body) {
  try { Promise.resolve(body?.cancel()).catch(() => {}); } catch { /* Best effort; the deadline never waits for cancellation. */ }
}

export function createSub2ApiClient({ fetchImpl = proxyAwareFetch, now = () => new Date() } = {}) {
  if (typeof fetchImpl !== 'function') throw new AccountValidationError('缺少网络请求实现。');

  async function request(account, endpoint, { method = 'GET', body, accessToken = account.accessToken, authenticated = true, statusRequest = false } = {}) {
    const url = new URL(`${account.siteUrl}${endpoint}`);
    if (url.origin !== new URL(account.siteUrl).origin) throw new Sub2ApiError('redirect');
    const headers = { Accept: 'application/json', 'User-Agent': USER_AGENT };
    if (authenticated) {
      if (!accessToken) throw new Sub2ApiError('credentials');
      headers.Authorization = `Bearer ${accessToken}`;
    }
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const controller = new AbortController();
    let response;
    let reader;
    let status = null;
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        cancelBody(reader ?? response?.body);
        reject(new Sub2ApiError('timeout', status));
      }, TIMEOUT_MS);
    });
    try {
      return await Promise.race([deadline, (async () => {
        response = await fetchImpl(url.href, { method, headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer', signal: controller.signal,
          ...(account.proxyUrl ? { proxy: account.proxyUrl } : {}) });
        if (controller.signal.aborted) {
          cancelBody(response?.body);
          throw new Sub2ApiError('timeout');
        }
        status = response.status;
        if (response.redirected || status >= 300 && status < 400
          || response.url && response.url !== url.href) throw new Sub2ApiError('redirect', status);
        if (!Number.isInteger(status) || status < 200 || status > 599) throw new Sub2ApiError('response');
        if (status === 401) throw new Sub2ApiError('auth', status);
        if (status === 404) throw new Sub2ApiError(statusRequest ? 'disabled' : 'http', status);
        if (status >= 500) throw new Sub2ApiError('http', status);
        if (response.headers?.get?.('cf-mitigated') === 'challenge') throw new Sub2ApiError('turnstile', status);
        const duplicateStatus = status === 409 && method === 'POST' && authenticated && !statusRequest
          && account.sub2apiTemplate !== 'panel';
        const contentLength = response.headers?.get?.('content-length');
        if (contentLength && /^\d+$/u.test(contentLength) && Number(contentLength) > RESPONSE_LIMIT) throw new Sub2ApiError('response', status);
        if (!response.body?.getReader) {
          if (duplicateStatus && response.body == null) return { status, payload: {} };
          throw new Sub2ApiError('response', status);
        }
        reader = response.body.getReader();
        const chunks = [];
        let length = 0;
        while (true) {
          const chunk = await reader.read();
          if (controller.signal.aborted) throw new Sub2ApiError('timeout', status);
          if (chunk.done) break;
          if (!(chunk.value instanceof Uint8Array)) throw new Sub2ApiError('response', status);
          length += chunk.value.byteLength;
          if (length > RESPONSE_LIMIT) throw new Sub2ApiError('response', status);
          chunks.push(chunk.value);
        }
        const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length));
        let payload;
        try {
          payload = JSON.parse(text, (key, value, context) => (
            key === 'balance' && typeof value === 'number' ? context?.source ?? null : value
          ));
        }
        catch {
          if (challengeResponse(text, null, response.headers)) throw new Sub2ApiError('turnstile', status);
          if (duplicateStatus) return { status, payload: {} };
          throw new Sub2ApiError('response', status);
        }
        if (challengeResponse('', payload, response.headers)) throw new Sub2ApiError('turnstile', status);
        if (status === 403) throw new Sub2ApiError('auth', status);
        if (!record(payload)) {
          if (duplicateStatus) return { status, payload: {} };
          throw new Sub2ApiError('response', status);
        }
        return { status, payload };
      })()]);
    } catch (error) {
      const failure = error instanceof Sub2ApiError ? error : new Sub2ApiError(controller.signal.aborted ? 'timeout' : 'network', status);
      if (status >= 400 && status < 500 && ['network', 'response', 'timeout'].includes(failure.code)) {
        throw new Sub2ApiError(status === 401 || status === 403 ? 'auth' : 'http', status);
      }
      throw failure;
    } finally {
      clearTimeout(timer);
      cancelBody(reader ?? response?.body);
      try { reader?.releaseLock(); } catch { /* A pending read may still be settling after the deadline. */ }
    }
  }

  async function refreshCredentials(account) {
    const response = await request(account, '/api/v1/auth/refresh', {
      method: 'POST', authenticated: false, body: { refresh_token: account.refreshToken },
    }).catch(error => {
      if (['auth', 'http', 'disabled', 'response'].includes(error.code)) throw new Sub2ApiError('refresh', error.status);
      throw error;
    });
    if (response.status < 200 || response.status >= 300 || !businessOk(response.payload)) throw new Sub2ApiError('refresh', response.status);
    const data = dataOf(response.payload);
    if (!record(data) || typeof data.access_token !== 'string') throw new Sub2ApiError('refresh', response.status);
    const accessToken = data.access_token.trim();
    let refreshToken = account.refreshToken;
    if (Object.hasOwn(data, 'refresh_token')) {
      if (typeof data.refresh_token !== 'string' || !data.refresh_token.trim()) throw new Sub2ApiError('refresh', response.status);
      refreshToken = data.refresh_token.trim();
    }
    if (!accessToken || /^sk-/iu.test(accessToken) || CONTROL.test(data.access_token) || data.access_token.length > 16384
      || CONTROL.test(refreshToken) || refreshToken.length > 16384
      || typeof data.refresh_token === 'string' && (CONTROL.test(data.refresh_token) || data.refresh_token.length > 16384)) {
      throw new Sub2ApiError('refresh', response.status);
    }
    return { accessToken, refreshToken };
  }

  async function checkin(raw) {
    const account = normalizeSub2ApiConfig(raw);
    if (!account.enabled || !account.checkinEnabled) throw new Sub2ApiError('disabled');
    if (!account.accessToken) throw new Sub2ApiError('credentials');
    const template = SUB2API_TEMPLATES[account.sub2apiTemplate];
    const month = account.sub2apiTemplate === 'redeem'
      ? new Date(new Date(now()).getTime() + 8 * 3600 * 1000).toISOString().slice(0, 7) : null;
    const statusPath = template.statusPath + (month ? `?month=${month}&page=1&page_size=1` : '');
    let credentials;
    let claimSent = false;
    const result = value => credentials ? { ...value, credentials } : value;
    try {
      let statusResponse;
      try {
        statusResponse = await request(account, statusPath, { statusRequest: true });
      } catch (error) {
        if (!(error instanceof Sub2ApiError) || error.code !== 'auth' || error.status !== 401 || !account.refreshToken) throw error;
        credentials = await refreshCredentials(account);
        statusResponse = await request(account, statusPath, { statusRequest: true, accessToken: credentials.accessToken });
      }
      const current = statusResult(account, statusResponse.payload, statusResponse.status);
      if (current.state !== 'unchecked') return result(current);
      claimSent = true;
      const claim = await request(account, template.checkinPath, { method: 'POST', accessToken: credentials?.accessToken ?? account.accessToken });
      return result(claimResult(account, claim.payload, claim.status));
    } catch (error) {
      let failure = error instanceof Sub2ApiError ? error : new Sub2ApiError('network');
      if (!claimSent && failure.code === 'disabled') return result({ state: 'disabled', date: null, rewardQuota: null });
      if (claimSent && (['network', 'timeout', 'response'].includes(failure.code)
        || failure.code === 'http' && failure.status >= 500)) failure = new Sub2ApiError('ambiguous', failure.status);
      if (credentials) failure.credentials = credentials;
      throw failure;
    }
  }

  async function balance(raw) {
    const account = normalizeSub2ApiConfig(raw);
    if (!account.enabled) throw new Sub2ApiError('disabled');
    if (!account.accessToken) throw new Sub2ApiError('credentials');
    const paths = account.sub2apiBalancePath === 'auto' ? BALANCE_PATHS : [account.sub2apiBalancePath];
    let credentials;

    async function profile(endpoint) {
      let response;
      try {
        response = await request(account, endpoint, { accessToken: credentials?.accessToken ?? account.accessToken });
        return successfulData(response.payload, response.status, 'balance');
      } catch (error) {
        const unauthorized = error instanceof Sub2ApiError && error.code === 'auth'
          && (error.status === 401 || [401, '401'].includes(response?.payload?.code));
        if (!unauthorized || credentials || !account.refreshToken) throw error;
        credentials = await refreshCredentials(account);
        const renewed = await request(account, endpoint, { accessToken: credentials.accessToken });
        return successfulData(renewed.payload, renewed.status, 'balance');
      }
    }

    try {
      for (const [index, endpoint] of paths.entries()) {
        let data;
        try { data = await profile(endpoint); }
        catch (error) {
          if (error instanceof Sub2ApiError && error.code === 'http' && [404, 405].includes(error.status)
            && index < paths.length - 1) continue;
          throw error;
        }
        const quota = balanceQuota(data.balance);
        if (quota === null) throw new Sub2ApiError('response');
        return { at: new Date(now()).toISOString(), quota, usedQuota: null, requestCount: null,
          ...(credentials ? { credentials } : {}) };
      }
    } catch (error) {
      const failure = error instanceof Sub2ApiError ? error : new Sub2ApiError('network');
      if (credentials) failure.credentials = credentials;
      throw failure;
    }
  }

  return { balance, checkin, supportsBalance: true, authoritativeCheckinDay: true };
}
