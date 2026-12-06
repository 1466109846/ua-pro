import { gunzipSync } from 'node:zlib';
import { proxyAwareFetch } from './proxy-fetch.mjs';
import { normalizeSchedule, ScheduleValidationError } from './schedule.mjs';

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
const RESPONSE_LIMIT = 1024 * 1024;
const TIMEOUT_MS = 15000;
const VERIFICATION = /验证码|人机验证|滑动验证|captcha|turnstile|acw_sc__v2|aliyun_waf/iu;
const CHALLENGE_PAGE = /\/cdn-cgi\/challenge-platform\/|\b_cf_chl_opt\b|<title\b[^>]*>\s*just a moment(?:\.{3}|…)?\s*<\/title>/iu;
const CREDENTIAL_FAILURE = /密码错误|用户名或密码|账号或密码|incorrect password|wrong password|invalid (?:password|credential)/iu;
const ANYROUTER_ORIGIN = 'https://anyrouter.top';
const EDGE_COOKIE_NAMES = new Set(['acw_tc', 'acw_sc__v2', 'cdn_sec_tc']);
const COOKIE_VALUE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*$/;
const ARG1 = /\b(?:var|let|const)\s+arg1\s*=\s*(['"])([0-9a-fA-F]{40})\1/g;
const UNSBOX = [15, 35, 29, 24, 33, 16, 1, 38, 10, 9, 19, 31, 40, 27, 22, 23, 25, 13, 6, 11, 39, 18, 20, 8, 14, 21, 32, 26, 2, 30, 7, 4, 17, 5, 3, 28, 34, 37, 12, 36];
const XOR = Buffer.from('3000176000856006061501533003690027800375', 'hex');

export const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
const ANYROUTER_BROWSER_HEADERS = Object.freeze({
  'User-Agent': BROWSER_UA,
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  'sec-ch-ua': '"Chromium";v="143", "Google Chrome";v="143", "Not A(Brand";v="24"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"macOS"',
  'sec-fetch-dest': 'empty',
  'sec-fetch-mode': 'cors',
  'sec-fetch-site': 'same-origin',
  priority: 'u=1, i',
});
const AGENTROUTER_BROWSER_HEADERS = Object.freeze({
  'User-Agent': BROWSER_UA,
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
});

/** Pure-data Alibaba Cloud ESA arg1 solver; treats HTML strictly as untrusted data (no eval/VM). */
export function solveWafChallenge(raw) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 256 * 1024) return '';
  const matches = [...raw.matchAll(ARG1)];
  if (matches.length !== 1) return '';
  const shuffled = Buffer.from(UNSBOX.map(i => matches[0][2][i - 1]).join(''), 'hex');
  for (let i = 0; i < shuffled.length; i++) shuffled[i] ^= XOR[i];
  return `acw_sc__v2=${shuffled.toString('hex')}`;
}

function isVerificationPage(text) {
  return /^\s*</u.test(text) && (VERIFICATION.test(text) || CHALLENGE_PAGE.test(text) || Boolean(solveWafChallenge(text)));
}

function isShieldChallenge(response, text) {
  return isVerificationPage(text)
    || (/text\/html/i.test(response?.headers?.get?.('content-type') ?? '') && /\barg1\s*=/.test(text ?? ''))
    || /denied/i.test(response?.headers?.get?.('x-tengine-error') ?? '');
}

/** Operation-local ephemeral edge cookie jar (acw_tc / acw_sc__v2 / cdn_sec_tc); never persisted. */
function createEdgeCookieJar(originUrl, now) {
  const origin = new URL(originUrl);
  const host = origin.hostname.toLowerCase();
  const cookies = new Map();
  const currentMs = () => Number(new Date(now()));

  function applyHeaders(headers, requestPath = '/') {
    const combined = headers?.get?.('set-cookie');
    const lines = typeof headers?.getSetCookie === 'function'
      ? headers.getSetCookie()
      : combined ? combined.split(/,(?=\s*[^;=,\s]+=)/u) : [];
    const at = currentMs();
    for (const rawLine of lines) {
      const line = String(rawLine);
      if (Buffer.byteLength(line) > 8192) continue;
      const parts = line.split(';').map(part => part.trim()).filter(Boolean);
      if (!parts.length) continue;
      const eq = parts[0].indexOf('=');
      if (eq <= 0) continue;
      const name = parts[0].slice(0, eq).trim();
      const value = parts[0].slice(eq + 1).trim();
      if (!EDGE_COOKIE_NAMES.has(name) || !COOKIE_VALUE.test(value)) continue;
      let domainOk = true;
      let path = '/';
      let expires = Infinity;
      for (const attr of parts.slice(1)) {
        const sep = attr.indexOf('=');
        const k = (sep > 0 ? attr.slice(0, sep) : attr).trim().toLowerCase();
        const v = sep > 0 ? attr.slice(sep + 1).trim() : '';
        if (k === 'domain') {
          const clean = v.replace(/^\./, '').toLowerCase();
          if (!clean || (host !== clean && !host.endsWith(`.${clean}`))) { domainOk = false; break; }
        } else if (k === 'path' && v.startsWith('/')) {
          path = v;
        } else if (k === 'max-age' && /^-?\d+$/.test(v)) {
          const seconds = Number(v);
          expires = seconds <= 0 ? 0 : at + seconds * 1000;
        } else if (k === 'expires' && expires === Infinity) {
          const parsed = Date.parse(v);
          if (Number.isFinite(parsed)) expires = parsed;
        }
      }
      if (!domainOk) continue;
      if (expires <= at || !value) cookies.delete(name);
      else cookies.set(name, { value, path, expires });
    }
  }

  function setSolved(pair) {
    const eq = pair.indexOf('=');
    if (eq <= 0) return;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (!EDGE_COOKIE_NAMES.has(name) || !COOKIE_VALUE.test(value)) return;
    cookies.set(name, { value, path: '/', expires: currentMs() + 3600 * 1000 });
  }

  function headerFor(pathname) {
    const at = currentMs();
    const out = [];
    for (const [name, entry] of cookies) {
      if (entry.expires <= at) { cookies.delete(name); continue; }
      if (pathname === entry.path || pathname.startsWith(entry.path.endsWith('/') ? entry.path : `${entry.path}/`) || entry.path === '/') {
        out.push(`${name}=${entry.value}`);
      }
    }
    return out.join('; ');
  }

  return { applyHeaders, setSolved, headerFor };
}

function mergeCookieHeader(baseCookie, edgeCookie) {
  if (!edgeCookie) return baseCookie || '';
  if (!baseCookie) return edgeCookie;
  const existingNames = new Set(baseCookie.split(';').map(p => p.split('=')[0]?.trim().toLowerCase()).filter(Boolean));
  const extra = edgeCookie.split(';').map(p => p.trim()).filter(p => {
    const name = p.split('=')[0]?.trim().toLowerCase();
    return name && !existingNames.has(name);
  });
  return extra.length ? `${baseCookie}; ${extra.join('; ')}` : baseCookie;
}

function hasSystemAccessToken(account) {
  return account?.authMode === 'token' && typeof account.accessToken === 'string' && account.accessToken.length > 0 && !account.accessToken.startsWith('sk-');
}

export function isAnyRouterPat(account) {
  return hasSystemAccessToken(account) && usesAnyRouterSignIn(account);
}

export function usesAnyRouterSignIn(account) {
  if (account.siteType !== 'newapi') return false;
  if (account.checkinProtocol !== 'auto') return account.checkinProtocol === 'sign_in';
  return new URL(account.siteUrl).origin === ANYROUTER_ORIGIN;
}

function officialAnyRouterOrigin(account) {
  return account.siteType === 'newapi' && new URL(account.siteUrl).origin === ANYROUTER_ORIGIN;
}

function signInReward(message, account) {
  if (account.unit.toUpperCase() !== 'USD') return null;
  const match = /(?:获得|奖励|领取|received|awarded|earned)\s*[$＄]\s*(\d+(?:\.\d+)?)(?!\d|[.,]\d|[eE][+-]?\d)/iu.exec(message);
  if (!match) return null;
  const scaled = Number(match[1]) * account.quotaPerUnit;
  const quota = Math.round(scaled);
  return Number.isSafeInteger(quota) && quota > 0 && Math.abs(scaled - quota) <= Number.EPSILON * scaled ? quota : null;
}

export class AccountValidationError extends Error {
  constructor(message = '账号配置无效。', status = 400, fields = {}) {
    super(message);
    this.name = 'AccountValidationError';
    this.status = status;
    this.fields = fields;
  }
}

const ERRORS = Object.freeze({
  timeout: '站点请求超时，请稍后手动重试。',
  network: '无法连接站点，请检查地址与网络；站点需要代理才能访问时，可在账号设置里填写代理地址。',
  proxy: '经代理访问站点失败，请检查代理地址、代理软件是否在运行，以及该代理能否访问这个站点；代理正常时，请在站点确认服务状态。',
  redirect: '站点返回了重定向；为保护凭据，已停止请求。',
  auth: '站点认证失败，请检查系统访问令牌、Cookie 和用户 ID。',
  http: '站点请求失败，请在站点确认服务状态。',
  response: '站点返回了无效的数据。',
  size: '站点响应超过允许大小。',
  identity: '站点返回的用户 ID 与配置不一致，已停止操作。',
  credentials: '请填写所选认证方式对应的系统访问令牌或 Cookie。',
  login_credentials: '请填写 AgentRouter 用户名和密码。',
  disabled: '该账号或签到功能未启用。',
  checkin: '签到未完成，请前往站点检查签到条件。',
  cookie_required: '当前令牌缺少签到权限或站点要求登录 Cookie，请检查令牌权限或改用 Cookie。',
  pat_scope: 'AnyRouter 访问令牌（nap_）权限不足：余额需要 profile:read，签到还需要 wallet:read 和 wallet:write，请在站点 /security 页面重新创建令牌。',
  pat_auth: 'AnyRouter 访问令牌无效、已过期或已撤销，请在站点 /security 页面重新创建 nap_ 令牌。',
  pat_required: 'AnyRouter 官方站点查询余额与自动签到需要 nap_ 访问令牌，登录 Cookie 和 sk- 模型 key 无法使用。请在站点 /security 页面创建令牌（勾选 profile:read、wallet:read、wallet:write），认证方式选系统访问令牌。',
  session_required: 'AnyRouter 签到需要 Cookie 认证，请选择 Cookie 并填写含 session 的站点登录 Cookie。',
  turnstile: '站点要求验证码，请前往站点完成验证后重试。',
  ambiguous: '签到结果未确认；不会自动重试，请在站点确认记录。',
});

export const AGENTROUTER_UA = BROWSER_UA;

export class NewApiError extends Error {
  constructor(code = 'network', status = null, siteMessage = null) {
    super(ERRORS[code] ?? ERRORS.network);
    this.name = 'NewApiError';
    this.code = Object.hasOwn(ERRORS, code) ? code : 'network';
    this.status = Number.isInteger(status) ? status : null;
    this.siteMessage = cleanSiteMessage(siteMessage);
  }
}

/** Site text is untrusted: strip markup/control chars, mask key-like strings, cap length. */
export function cleanSiteMessage(value) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\u0000-\u001f\u007f<>]/gu, ' ')
    .replace(/\b(?:sk|ak|key|token)[-_][A-Za-z0-9_-]{6,}|[A-Za-z0-9_-]{32,}/giu, '[已隐藏]')
    .replace(/\s+/gu, ' ').trim();
  return text ? text.slice(0, 120) : null;
}

/** Fixed local messages cross the boundary; a cleaned site reason may be appended. */
export function safeNewApiMessage(error) {
  if (!(error instanceof NewApiError)) return ERRORS.network;
  const base = ERRORS[error.code] ?? ERRORS.network;
  return error.siteMessage ? `${base}（站点返回：${error.siteMessage}）` : base;
}

/** Keep only the site's session cookie pair; never persist unrelated Set-Cookie values. */
function sessionCookie(headers) {
  const combined = headers.get('set-cookie');
  const values = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : combined ? combined.split(/,(?=\s*[^;=,\s]+=)/u) : [];
  for (const value of values) {
    const pair = String(value).split(';')[0].trim();
    const separator = pair.indexOf('=');
    if (separator <= 0 || pair.slice(0, separator).trim().toLowerCase() !== 'session') continue;
    if (CONTROL.test(pair) || pair.length > 32768) continue;
    return pair;
  }
  return null;
}

/** Whitelist the account config; no model-router headers are accepted here. */
export function normalizeAccountConfig(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AccountValidationError();
  const fields = {};
  function text(key, fallback = '', limit = 256) {
    const value = raw[key] ?? fallback;
    if (typeof value !== 'string' || CONTROL.test(value) || value.length > limit) {
      fields[key] = '请输入不含控制字符且长度合理的文本。';
      return '';
    }
    return value.trim();
  }
  function flag(key) {
    if (raw[key] !== undefined && typeof raw[key] !== 'boolean') fields[key] = '必须为开关值。';
    return raw[key] === undefined ? true : raw[key] === true;
  }
  const siteType = text('siteType', 'newapi', 16);
  if (!['newapi', 'agentrouter'].includes(siteType)) fields.siteType = '请选择 New API 或 AgentRouter。';
  const checkinProtocol = siteType === 'newapi' ? text('checkinProtocol', 'auto', 16) : 'auto';
  if (!['auto', 'checkin', 'sign_in'].includes(checkinProtocol)) fields.checkinProtocol = '请选择自动、标准 New API 或 AnyRouter 签到。';
  let siteUrl = text('siteUrl', '', 2048);
  try {
    const url = new URL(siteUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || siteUrl.includes('?') || siteUrl.includes('#') || siteUrl.includes('\\') || /%(?:0[0-9a-f]|1[0-9a-f]|7f)/iu.test(siteUrl)) throw new Error();
    const loopback = /^127(?:\.\d{1,3}){3}$/u.test(url.hostname) || ['localhost', '::1', '[::1]'].includes(url.hostname.toLowerCase());
    siteUrl = url.href.replace(/\/+$/u, '');
    if (siteType === 'agentrouter' && url.protocol === 'http:' && !loopback) fields.siteUrl = 'AgentRouter 必须使用 HTTPS 或本机回环地址。';
    if (checkinProtocol === 'sign_in' && url.protocol === 'http:' && !loopback) fields.siteUrl = 'AnyRouter 签到必须使用 HTTPS 或本机回环地址。';
  } catch { fields.siteUrl = '请输入不含账号、密码、查询参数或片段的 HTTP(S) 站点地址。'; }
  let proxyUrl = text('proxyUrl', '', 2048);
  if (proxyUrl && !fields.proxyUrl) {
    try {
      const url = new URL(proxyUrl);
      // Bun's fetch and the Node tunnel both speak plain HTTP proxies; credentials would need secret storage.
      if (url.protocol !== 'http:' || !url.hostname || url.username || url.password || url.pathname !== '/' || proxyUrl.includes('?') || proxyUrl.includes('#')) throw new Error();
      proxyUrl = url.href.replace(/\/$/u, '');
    } catch { fields.proxyUrl = '请填写 http://主机:端口 形式的 HTTP 代理，例如 http://127.0.0.1:7890；不支持 SOCKS、HTTPS 代理、账号密码、路径或查询参数。'; }
  }
  const userId = text('userId', '', 32);
  if (siteType === 'newapi' && !/^[1-9]\d*$/u.test(userId) || siteType === 'agentrouter' && userId && !/^[1-9]\d*$/u.test(userId)) fields.userId = '用户 ID 必须为正整数字符串。';
  const name = text('name', siteType === 'agentrouter' ? 'AgentRouter' : 'New API', 100);
  if (!name) fields.name = '请输入账号名称。';
  const authMode = text('authMode', 'token', 16);
  if (!['token', 'cookie'].includes(authMode)) fields.authMode = '请选择令牌或 Cookie 认证。';
  const username = text('username', '', 256);
  const password = raw.password ?? '';
  if (typeof password !== 'string' || CONTROL.test(password) || password.length > 4096) fields.password = '请输入不含控制字符且长度合理的密钥。';
  const accessToken = text('accessToken', '', 16384);
  const cookie = text('cookie', '', 32768).replace(/^cookie:\s*/iu, '');
  const quotaPerUnit = raw.quotaPerUnit ?? 500000;
  if (typeof quotaPerUnit !== 'number' || !Number.isFinite(quotaPerUnit) || quotaPerUnit <= 0) fields.quotaPerUnit = '额度倍率必须为有限正数。';
  const unit = text('unit', 'USD', 32);
  if (!unit) fields.unit = '请输入单位标签。';
  const enabled = flag('enabled');
  const checkinEnabled = flag('checkinEnabled');
  let schedule;
  try { schedule = normalizeSchedule(raw.schedule); }
  catch (error) {
    if (!(error instanceof ScheduleValidationError)) throw error;
    const messages = {
      schedule: '请填写有效的自动签到设置。',
      'schedule.enabled': '自动签到必须为开关值。',
      'schedule.time': '请输入 HH:mm 格式的时间，范围为 00:00 至 23:59。',
      'schedule.timeZone': '请选择有效的时区，例如 Asia/Shanghai 或 UTC。',
    };
    for (const field of Object.keys(error.fields)) fields[field] = messages[field] ?? messages.schedule;
  }
  if (Object.keys(fields).length) throw new AccountValidationError('账号配置无效。', 400, fields);
  return { name, enabled, siteUrl, siteType, checkinProtocol, proxyUrl, userId, username, password, authMode, accessToken, cookie, quotaPerUnit, unit, checkinEnabled, schedule };
}

/** fetchImpl must honor init.proxy the way Bun's fetch does; the default also covers Node. */
export function createNewApiClient({ fetchImpl = proxyAwareFetch, now = () => new Date() } = {}) {
  if (typeof fetchImpl !== 'function') throw new AccountValidationError('缺少网络请求实现。');
  const timestamp = () => new Date(now()).toISOString();

  async function request(account, endpoint, { method = 'GET', body, accountAuth = true, cookieJar, anyRouter = false, edgeJar, checkinRequest = false } = {}) {
    const url = new URL(`${account.siteUrl}${endpoint}`);
    if (url.origin !== new URL(account.siteUrl).origin) throw new NewApiError('redirect');
    const anyRouterResponse = anyRouter || officialAnyRouterOrigin(account);
    const maxAttempts = method === 'GET' && edgeJar && (anyRouterResponse || account.siteType === 'agentrouter') ? 2 : 1;

    function buildHeaders() {
      const headers = anyRouter
        ? { ...ANYROUTER_BROWSER_HEADERS, Referer: `${account.siteUrl}/`, 'Cache-Control': 'no-store' }
        : account.siteType === 'agentrouter'
          ? { ...AGENTROUTER_BROWSER_HEADERS, Referer: `${account.siteUrl}/` }
          : { Accept: 'application/json' };
      if ((anyRouter || account.siteType === 'agentrouter') && method === 'POST') headers.Origin = url.origin;
      if (anyRouter && checkinRequest) headers['X-Requested-With'] = 'XMLHttpRequest';
      let cookie = '';
      if (accountAuth) {
        if (account.siteType === 'agentrouter') {
          if (account.userId) headers['New-Api-User'] = account.userId;
          if (account.authMode === 'token') {
            if (!account.accessToken) throw new NewApiError('credentials');
            headers.Authorization = account.accessToken;
          } else {
            if (!account.cookie) throw new NewApiError('credentials');
            cookie = account.cookie;
          }
        } else {
          // AnyRouter console PATs (nap_) authenticate from Bearer alone, like the reference plugin.
          if (!(anyRouter && hasSystemAccessToken(account) && account.accessToken.startsWith('nap_'))) headers['New-Api-User'] = account.userId;
          if (account.authMode === 'token') {
            if (!account.accessToken) throw new NewApiError('credentials');
            headers.Authorization = `Bearer ${account.accessToken}`;
          } else {
            if (!account.cookie) throw new NewApiError('credentials');
            cookie = account.cookie;
          }
        }
      }
      const mergedCookie = mergeCookieHeader(cookie, edgeJar?.headerFor(url.pathname) ?? '');
      if (mergedCookie) headers.Cookie = mergedCookie;
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      return headers;
    }

    async function readBodyText(response, setReader) {
      if (!response.body?.getReader) throw new NewApiError('response');
      const reader = response.body.getReader();
      setReader(reader);
      const chunks = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > RESPONSE_LIMIT) { void reader.cancel().catch(() => {}); throw new NewApiError('size'); }
        chunks.push(Buffer.from(value));
      }
      let buffer = Buffer.concat(chunks, size);
      // Some hosts strip Content-Encoding without inflating the body; detect gzip magic bytes.
      if (buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) {
        try { buffer = gunzipSync(buffer, { maxOutputLength: RESPONSE_LIMIT }); }
        catch (error) { throw new NewApiError(error?.code === 'ERR_BUFFER_TOO_LARGE' ? 'size' : 'response'); }
      }
      return buffer.toString('utf8');
    }

    const controller = new AbortController();
    let timer;
    let reader;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        void reader?.cancel().catch(() => {});
        reject(new NewApiError('timeout'));
      }, TIMEOUT_MS);
    });
    try {
      return await Promise.race([deadline, (async () => {
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          const headers = buildHeaders();
          // Leave the key out without a proxy: Magpie then applies its own proxy settings.
          const via = account.proxyUrl ? { proxy: account.proxyUrl } : {};
          const response = await fetchImpl(url.href, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer', signal: controller.signal, ...via });
          const rejectResponse = (code, status = response.status) => { void response.body?.cancel().catch(() => {}); throw new NewApiError(code, status); };
          if (response.redirected || response.status >= 300 && response.status < 400 || response.url && new URL(response.url).origin !== url.origin) rejectResponse('redirect');
          edgeJar?.applyHeaders(response.headers, url.pathname);
          const contentType = response.headers.get('content-type') ?? '';
          const tengine = response.headers.get('x-tengine-error') ?? '';
          const allowChallengeRetry = attempt + 1 < maxAttempts && !/http_ratelimit|http_security_level_rule/i.test(tengine);
          if ((anyRouterResponse || account.siteType === 'agentrouter') && (response.headers.get('cf-mitigated') === 'challenge'
            || response.status === 403 && VERIFICATION.test(contentType))) rejectResponse('turnstile');
          // Site APIs fail with JSON. Bun hands back a refused CONNECT (502, 407 …) as the proxy's own response.
          const proxyFailure = account.proxyUrl && !response.ok && !/json/iu.test(contentType);
          if (proxyFailure && !anyRouterResponse) rejectResponse('proxy');
          if (!response.ok) {
            // Check explicit page signals even when a challenge is mislabeled as JSON.
            let raw = '';
            try { raw = (await response.text()).slice(0, 4096); } catch {}
            if (allowChallengeRetry && isShieldChallenge(response, raw)) {
              const solved = solveWafChallenge(raw);
              if (solved) { edgeJar.setSolved(solved); continue; }
            }
            if ((anyRouterResponse || account.siteType === 'agentrouter') && isVerificationPage(raw)) throw new NewApiError('turnstile', response.status);
            if (proxyFailure) rejectResponse('proxy');
            // Keep the site's own reason (bounded, cleaned later) so 4xx failures are diagnosable.
            let siteMessage = null;
            try {
              const parsed = JSON.parse(raw);
              if (parsed && typeof parsed.message === 'string') siteMessage = parsed.message;
            } catch {}
            throw new NewApiError(response.status === 401 || response.status === 403 ? 'auth' : 'http', response.status, siteMessage);
          }
          if (Number(response.headers.get('content-length')) > RESPONSE_LIMIT) rejectResponse('size');
          if (cookieJar && typeof cookieJar === 'object') {
            const cookie = sessionCookie(response.headers);
            if (cookie) cookieJar.cookie = cookie;
          }
          const text = await readBodyText(response, nextReader => { reader = nextReader; });
          if (allowChallengeRetry && isShieldChallenge(response, text)) {
            const solved = solveWafChallenge(text);
            if (solved) { edgeJar.setSolved(solved); continue; }
          }
          if ((anyRouterResponse || account.siteType === 'agentrouter') && isVerificationPage(text)) throw new NewApiError('turnstile', response.status);
          let result;
          try { result = JSON.parse(text); }
          catch { throw new NewApiError('response'); }
          if (!result || typeof result !== 'object' || Array.isArray(result)) throw new NewApiError('response');
          return result;
        }
      })()]);
    } catch (error) {
      if (error instanceof NewApiError) throw error;
      throw new NewApiError(controller.signal.aborted ? 'timeout' : account.proxyUrl ? 'proxy' : 'network');
    } finally { clearTimeout(timer); }
  }

  async function agentRouterBalance(account) {
    if (!/^[1-9]\d*$/u.test(account.userId)) throw new NewApiError('identity');
    if (account.authMode === 'token' ? !account.accessToken : !account.cookie) throw new NewApiError('credentials');
    const edgeJar = createEdgeCookieJar(account.siteUrl, now);
    const result = await request(account, '/api/user/self', { edgeJar });
    if (result.success !== true || !result.data || typeof result.data !== 'object') throw new NewApiError('response');
    const data = result.data;
    const id = typeof data.id === 'number' && Number.isSafeInteger(data.id) ? String(data.id)
      : typeof data.id === 'string' && /^[1-9]\d*$/u.test(data.id) ? data.id : null;
    if (!id || id !== account.userId) throw new NewApiError('identity');
    if (!Number.isSafeInteger(data.quota) || !Number.isSafeInteger(data.used_quota) || data.used_quota < 0) throw new NewApiError('response');
    const requestCount = data.request_count === undefined || data.request_count === null ? 0 : data.request_count;
    if (!Number.isSafeInteger(requestCount) || requestCount < 0) throw new NewApiError('response');
    return { at: timestamp(), quota: data.quota, usedQuota: data.used_quota, requestCount };
  }

  async function verifiedSelf(account, anyRouter = false, edgeJar = undefined) {
    const result = await request(account, '/api/user/self', { anyRouter, edgeJar });
    if ((anyRouter || officialAnyRouterOrigin(account)) && result.success === false && typeof result.message === 'string' && VERIFICATION.test(result.message)) throw new NewApiError('turnstile');
    if (result.success !== true || !result.data || typeof result.data !== 'object') throw new NewApiError('response');
    const data = result.data;
    const id = typeof data.id === 'number' && Number.isSafeInteger(data.id) ? String(data.id) : data.id;
    if (typeof id !== 'string' || id !== account.userId) throw new NewApiError('identity');
    return data;
  }

  // new-api v1 PAT contract: 401 is an invalid or expired token, 403 a missing scope or undeclared route.
  function patError(error) {
    if (!(error instanceof NewApiError) || error.code !== 'auth') return error;
    return new NewApiError(error.status === 403 ? 'pat_scope' : 'pat_auth', error.status, error.siteMessage);
  }
  const scopeDenied = (r) => r?.code === 'ACCESS_TOKEN_SCOPE_DENIED';
  // message_key is the untranslated new-api v1 key; older sites only send the message.
  const siteKey = (r) => typeof r?.message_key === 'string' ? r.message_key : r?.message;

  async function balance(raw) {
    const account = normalizeAccountConfig(raw);
    if (account.siteType === 'agentrouter') return agentRouterBalance(account);
    if (officialAnyRouterOrigin(account) && !hasSystemAccessToken(account)) throw new NewApiError('pat_required');
    const anyRouter = officialAnyRouterOrigin(account) || usesAnyRouterSignIn(account);
    const edgeJar = anyRouter ? createEdgeCookieJar(account.siteUrl, now) : undefined;
    let data;
    try { data = await verifiedSelf(account, anyRouter, edgeJar); }
    catch (error) { throw anyRouter && hasSystemAccessToken(account) ? patError(error) : error; }
    const requestCount = anyRouter && data.request_count == null ? null : data.request_count;
    if (!Number.isSafeInteger(data.quota) || !Number.isSafeInteger(data.used_quota) || data.used_quota < 0) throw new NewApiError('response');
    if (!(anyRouter && requestCount === null) && (!Number.isSafeInteger(requestCount) || requestCount < 0)) throw new NewApiError('response');
    return { at: timestamp(), quota: data.quota, usedQuota: data.used_quota, requestCount };
  }

  async function agentRouterCheckin(account) {
    if (!account.username || !account.password) throw new NewApiError('login_credentials');
    const cookieJar = {};
    let result;
    try {
      result = await request(account, '/api/user/login', {
        method: 'POST',
        body: { username: account.username, password: account.password },
        accountAuth: false,
        cookieJar,
      });
    } catch (error) {
      if (!(error instanceof NewApiError)) throw new NewApiError('ambiguous');
      if (['credentials', 'identity', 'redirect', 'auth', 'turnstile'].includes(error.code)) throw error;
      // A 4xx response is a definite rejection; a 5xx/body/transport failure may
      // have happened after the site completed the login.
      if (error.code === 'http' && Number.isInteger(error.status) && error.status >= 400 && error.status < 500) {
        throw new NewApiError('checkin', error.status, error.siteMessage);
      }
      throw new NewApiError('ambiguous', error.status, error.siteMessage);
    }
    if (result.success === false) {
      const message = typeof result.message === 'string' ? result.message.trim() : '';
      if (VERIFICATION.test(message)) throw new NewApiError('turnstile', null, message);
      if (CREDENTIAL_FAILURE.test(message)) throw new NewApiError('auth', null, message);
      throw new NewApiError('checkin', null, result.message);
    }
    if (result.success !== true) throw new NewApiError('ambiguous');
    if (!result.data || typeof result.data !== 'object') throw new NewApiError('ambiguous');
    const data = result.data;
    const discovered = typeof data.id === 'number' && Number.isSafeInteger(data.id) && data.id > 0 ? String(data.id)
      : typeof data.id === 'string' && /^[1-9]\d*$/u.test(data.id) ? data.id : null;
    if (!discovered) throw new NewApiError('identity');
    if (account.userId && account.userId !== discovered) throw new NewApiError('identity');
    if (data.checked_in !== undefined && data.checked_in !== true && data.checked_in !== false) throw new NewApiError('ambiguous');
    return { state: data.checked_in === true ? 'success' : 'already', date: null, rewardQuota: null,
      userId: discovered, cookie: cookieJar.cookie, authenticated: true };
  }

  async function anyRouterCheckin(account) {
    if (account.authMode !== 'cookie' || !/(?:^|;)\s*session=[^;\s]+\s*(?=;|$)/u.test(account.cookie)) throw new NewApiError('session_required');
    const edgeJar = createEdgeCookieJar(account.siteUrl, now);
    await verifiedSelf(account, true, edgeJar);
    let result;
    try { result = await request(account, '/api/user/sign_in', { method: 'POST', anyRouter: true, edgeJar, checkinRequest: true }); }
    catch (error) {
      if (['turnstile', 'auth', 'redirect'].includes(error.code)) throw error;
      if (error.code === 'http' && error.status >= 400 && error.status < 500) throw new NewApiError('checkin', error.status);
      throw new NewApiError('ambiguous');
    }
    if (typeof result.success !== 'boolean' || result.message != null && typeof result.message !== 'string') throw new NewApiError('ambiguous');
    const message = (result.message ?? '').trim();
    if (VERIFICATION.test(message)) throw new NewApiError('turnstile');
    // sign_in has no calendar endpoint. An empty success or an explicit duplicate means done.
    if (result.success && !message || /已(?:经)?签到|(?:今日|今天).*签过|already.*(?:signed|checked)/iu.test(message)) {
      return { state: 'already', date: null, rewardQuota: null };
    }
    if (!result.success) throw new NewApiError('checkin', null, message);
    return { state: 'success', date: null, rewardQuota: signInReward(message, account) };
  }

  // AnyRouter PAT mode, matching the site's own page (captured 2026-12-06) and reference plugin:
  // Bearer only + operation-local edge cookies, GET month status, then one bodyless POST when unchecked.
  async function anyRouterPatCheckin(account) {
    const edgeJar = createEdgeCookieJar(account.siteUrl, now);
    try { await verifiedSelf(account, true, edgeJar); } catch (error) { throw patError(error); }
    const current = await checkinStatus(account, { anyRouter: true, edgeJar });
    if (current.state !== 'unchecked') return current;
    let result;
    try { result = await request(account, '/api/user/checkin', { method: 'POST', anyRouter: true, edgeJar, checkinRequest: true }); }
    catch (error) {
      if (['turnstile', 'redirect'].includes(error.code)) throw error;
      if (error.code === 'auth') throw patError(error);
      throw new NewApiError('ambiguous', error.status, error.siteMessage);
    }
    if (scopeDenied(result)) throw new NewApiError('pat_scope', null, result.message);
    if (result.success === true) return claimed('success', result.data);
    if (result.success === false) {
      const message = typeof result.message === 'string' ? result.message.trim() : '';
      if (VERIFICATION.test(message)) throw new NewApiError('turnstile');
      // Do not trust translated error text to mean already checked: confirm with GET.
      const confirmed = await checkinStatus(account, { anyRouter: true, edgeJar });
      if (confirmed.state === 'already') return confirmed;
      throw new NewApiError('checkin', null, message);
    }
    throw new NewApiError('ambiguous');
  }

  async function checkin(raw, { turnstileToken } = {}) {
    const account = normalizeAccountConfig(raw);
    if (!account.enabled || !account.checkinEnabled) throw new NewApiError('disabled');
    if (account.siteType === 'agentrouter') return agentRouterCheckin(account);
    // The official site's PAT calendar contract applies even to saved legacy protocol choices.
    if (officialAnyRouterOrigin(account)) {
      if (!hasSystemAccessToken(account)) throw new NewApiError('pat_required');
      return anyRouterPatCheckin(account);
    }
    if (usesAnyRouterSignIn(account)) {
      if (isAnyRouterPat(account)) return anyRouterPatCheckin(account);
      return anyRouterCheckin(account);
    }
    if (turnstileToken !== undefined && (typeof turnstileToken !== 'string' || CONTROL.test(turnstileToken) || turnstileToken.length > 4096)) throw new AccountValidationError('验证码参数无效。');
    await verifiedSelf(account);
    const site = await request(account, '/api/status');
    if (site.success !== true || !site.data || typeof site.data.turnstile_check !== 'boolean') throw new NewApiError('response');
    if (site.data.checkin_enabled === false) return { state: 'disabled', date: null, rewardQuota: null, checkedAt: null };
    const current = await checkinStatus(account);
    if (current.state !== 'unchecked') return current;
    if (site.data.turnstile_check && !turnstileToken) return { state: 'requires_verification', date: null, rewardQuota: null, checkedAt: null };
    const query = turnstileToken ? `?turnstile=${encodeURIComponent(turnstileToken)}` : '';
    let result;
    try { result = await request(account, `/api/user/checkin${query}`, { method: 'POST', body: {} }); }
    catch (error) {
      if (error.code === 'auth') throw new NewApiError(account.authMode === 'token' ? 'cookie_required' : 'auth');
      if (['redirect', 'turnstile'].includes(error.code)) throw error;
      // A transport/body/5xx failure can happen after the server committed the POST.
      throw new NewApiError('ambiguous');
    }
    if (result.success === true) return claimed('success', result.data);
    if (result.success === false) {
      // Do not trust translated error text to mean already checked: confirm with GET.
      const confirmed = await checkinStatus(account);
      if (confirmed.state === 'already') return confirmed;
      if (site.data.turnstile_check) return { state: 'requires_verification', date: null, rewardQuota: null, checkedAt: null };
      throw new NewApiError(account.authMode === 'token' ? 'cookie_required' : 'checkin', null, result.message);
    }
    throw new NewApiError('ambiguous');
  }

  function validDate(value) {
    return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
  }

  function claimed(state, data = {}) {
    const at = timestamp();
    return { state, date: validDate(data?.checkin_date) ? data.checkin_date : at.slice(0, 10),
      checkedAt: at, rewardQuota: Number.isSafeInteger(data?.quota_awarded) && data.quota_awarded >= 0 ? data.quota_awarded : null };
  }

  async function checkinStatus(account, { anyRouter = false, edgeJar = undefined } = {}) {
    const at = timestamp();
    async function monthStatus(month) {
      let result;
      try { result = await request(account, `/api/user/checkin?month=${month}`, { anyRouter, edgeJar, checkinRequest: anyRouter }); }
      catch (error) {
        if (anyRouter) throw patError(error);
        if (error.code === 'auth' && account.authMode === 'token') throw new NewApiError('cookie_required'); throw error;
      }
      if (anyRouter && result.success !== true) {
        // new-api v1 reports a switched-off feature as an error envelope, not as enabled=false.
        if (siteKey(result) === 'Check-in feature is not enabled') return { enabled: false };
        throw new NewApiError(scopeDenied(result) ? 'pat_scope' : 'response', null, result.message);
      }
      if (result.success !== true) throw new NewApiError(account.authMode === 'token' ? 'cookie_required' : 'checkin');
      if (typeof result.data?.enabled !== 'boolean') throw new NewApiError('response');
      if (result.data.enabled === false) return result.data;
      if (typeof result.data.stats?.checked_in_today !== 'boolean' || (!anyRouter && !Array.isArray(result.data.stats.records))) throw new NewApiError('response');
      return result.data;
    }
    const status = await monthStatus(at.slice(0, 7));
    if (!status.enabled) return { state: 'disabled', date: null, checkedAt: null, rewardQuota: null };
    if (!status.stats.checked_in_today) return { state: 'unchecked', date: null, checkedAt: null, rewardQuota: null };
    // Site-local days can differ from UTC by a day. Fetch the adjacent month only
    // at a UTC month boundary; the server's checked_in_today remains authoritative.
    const nearbyDates = [-1, 0, 1].map(offset => new Date(Date.parse(at) + offset * 86400000).toISOString().slice(0, 10));
    let records = Array.isArray(status.stats.records) ? status.stats.records : [];
    for (const month of new Set(nearbyDates.map(date => date.slice(0, 7)))) {
      if (month === at.slice(0, 7)) continue;
      const adjacent = await monthStatus(month);
      records = [...records, ...(Array.isArray(adjacent.stats?.records) ? adjacent.stats.records : [])];
    }
    const todayRecord = records.filter(record => validDate(record?.checkin_date) && nearbyDates.includes(record.checkin_date)).sort((a, b) => b.checkin_date.localeCompare(a.checkin_date))[0];
    // No returned calendar date: document UTC fallback, with unknown reward.
    return claimed('already', todayRecord);
  }

  // The manager must not short-circuit this client's authoritative day check.
  return { balance, checkin, authoritativeCheckinDay: true };
}
