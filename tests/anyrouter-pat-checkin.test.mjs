import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createAccountManager } from '../src/accounts.mjs';
import { createNewApiClient, isAnyRouterPat, NewApiError, normalizeAccountConfig } from '../src/newapi.mjs';
import { tempDir } from './scratch.mjs';

const instant = '2026-11-12T01:30:10.000Z';
const PAT = 'nap_testtoken123';
const account = (extra = {}) => ({
  name: 'AnyRouter', siteUrl: 'https://anyrouter.top', userId: '7', authMode: 'token', accessToken: PAT, cookie: '',
  enabled: true, checkinEnabled: true, quotaPerUnit: 500000, unit: 'USD', ...extra,
});
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const self = json => json({ success: true, data: { id: 7, username: 'a', quota: 1, used_quota: 0, request_count: 0 } });
// Month status shape captured from anyrouter.top (new-api v1.0.0-rc.52) on 2026-12-06; records are newest first.
const status = (checked, records = []) => () => json({ success: true, data: { enabled: true, min_quota: 12500000, max_quota: 12500000,
  stats: { checked_in_today: checked, checkin_count: records.length, total_checkins: records.length, total_quota: 0, records } } });
const denied = () => json({ success: false, code: 'ACCESS_TOKEN_SCOPE_DENIED', message: 'The access token lacks the required permission: wallet:write' }, 403);
const expired = () => json({ success: false, code: 'ACCESS_TOKEN_EXPIRED', message: 'Access token expired' }, 401);

function client(routes) {
  const calls = [];
  const c = createNewApiClient({ now: () => new Date(instant), fetchImpl: async (url, init) => {
    const u = new URL(String(url));
    calls.push({ path: u.pathname, query: u.search, method: init.method ?? 'GET', headers: new Headers(init.headers), body: init.body });
    const handler = routes[`${init.method ?? 'GET'} ${u.pathname}`];
    if (handler) return handler();
    if (u.pathname === '/api/user/self') return self(json);
    throw new Error(`unexpected ${init.method} ${u.pathname}`);
  } });
  return { c, calls };
}

test('显式 checkin 官方 PAT 遇 ESA 后仅重试 self，按网页月历返回 already，edge Cookie 不跨操作', async () => {
  const calls = [];
  let selfCalls = 0;
  const raw = account({ checkinProtocol: 'checkin', userId: '10168', cookie: 'session=unused-synthetic-session', proxyUrl: 'http://127.0.0.1:7890' });
  const c = createNewApiClient({ now: () => new Date('2026-12-07T02:30:10.000Z'), fetchImpl: async (url, init) => {
    const u = new URL(url);
    calls.push({ url, ...init, headers: new Headers(init.headers) });
    if (u.pathname === '/api/user/self') {
      if (++selfCalls % 2 === 1) {
        const headers = new Headers({ 'content-type': 'text/html', 'x-tengine-error': 'denied by http_custom' });
        headers.append('set-cookie', 'acw_tc=synthetic-checkin-edge; Path=/; Secure');
        headers.append('set-cookie', 'cdn_sec_tc=synthetic-checkin-cdn; Path=/; Secure');
        headers.append('set-cookie', 'session=must-not-capture; Path=/; Secure');
        return new Response('<html><script>var arg1="0000000000000000000000000000000000000000";</script></html>', { headers });
      }
      return json({ success: true, data: { id: 10168, quota: 1, used_quota: 0 } });
    }
    if (u.pathname === '/api/user/checkin' && init.method === 'GET') {
      return json({ success: true, data: { enabled: true, stats: { checked_in_today: true,
        records: ['2026-12-07', '2026-12-06', '2026-12-05', '2026-12-04', '2026-12-03', '2026-12-02']
          .map(checkin_date => ({ checkin_date, quota_awarded: 12500000 })) } } });
    }
    throw new Error(`unexpected ${init.method} ${u.pathname}`);
  } });
  for (let operation = 0; operation < 2; operation++) {
    const result = await c.checkin(raw);
    assert.equal(result.state, 'already');
    assert.equal(result.date, '2026-12-07');
    assert.equal(result.rewardQuota, 12500000);
    const flow = calls.slice(operation * 3);
    assert.deepEqual(flow.map(x => [x.method, x.url]), [
      ['GET', 'https://anyrouter.top/api/user/self'],
      ['GET', 'https://anyrouter.top/api/user/self'],
      ['GET', 'https://anyrouter.top/api/user/checkin?month=2026-12'],
    ]);
    assert.equal(flow[0].headers.get('cookie'), null);
    for (const call of flow.slice(1)) {
      const cookie = call.headers.get('cookie') ?? '';
      assert.match(cookie, /acw_tc=synthetic-checkin-edge/);
      assert.match(cookie, /cdn_sec_tc=synthetic-checkin-cdn/);
      assert.ok(cookie.includes('acw_sc__v2=3000176000856006061501533003690027800375'));
      assert.doesNotMatch(cookie, /session=/);
    }
    assert.equal(flow[2].headers.get('x-requested-with'), 'XMLHttpRequest');
  }
  for (const call of calls) {
    assert.equal(call.headers.get('authorization'), `Bearer ${PAT}`);
    assert.equal(call.headers.get('new-api-user'), null);
    assert.match(call.headers.get('user-agent') ?? '', /Chrome\//);
    assert.equal(call.headers.get('referer'), 'https://anyrouter.top/');
    assert.equal(call.proxy, raw.proxyUrl);
    assert.equal(call.body, undefined);
  }
  assert.equal(raw.cookie, 'session=unused-synthetic-session');
  assert.equal(raw.checkinProtocol, 'checkin');
});

test('anyrouter 站点上的系统令牌（非 sk-）走令牌签到', () => {
  const pat = extra => isAnyRouterPat(normalizeAccountConfig(account(extra)));
  assert.equal(pat(), true);
  assert.equal(pat({ accessToken: 'sk-x' }), false);
  assert.equal(pat({ authMode: 'cookie', cookie: 'session=abc' }), false);
  assert.equal(pat({ siteUrl: 'https://other.example.invalid' }), false);
  assert.equal(pat({ checkinProtocol: 'checkin' }), false);
  assert.equal(pat({ siteUrl: 'https://other.example.invalid', checkinProtocol: 'sign_in' }), true);
});

test('官方三种协议未签到时与网页一致：GET 当月月历，再提交一次无正文 POST，只带 Bearer', async () => {
  for (const checkinProtocol of ['auto', 'checkin', 'sign_in']) {
    const { c, calls } = client({
      'GET /api/user/checkin': status(false),
      'POST /api/user/checkin': () => json({ success: true, message: 'Check-in successful', message_key: 'Check-in successful',
        data: { checkin_date: '2026-11-12', quota_awarded: 12500000 } }),
    });
    const result = await c.checkin(account({ checkinProtocol }));
    assert.equal(result.state, 'success');
    assert.equal(result.rewardQuota, 12500000);
    assert.equal(result.date, '2026-11-12');
    assert.deepEqual(calls.map(x => [x.method, x.path, x.query]), [
      ['GET', '/api/user/self', ''], ['GET', '/api/user/checkin', '?month=2026-11'], ['POST', '/api/user/checkin', ''],
    ]);
    const post = calls[2];
    assert.equal(post.body, undefined);
    assert.equal(post.headers.get('content-type'), null);
    assert.equal(post.headers.get('origin'), 'https://anyrouter.top');
    assert.equal(post.headers.get('x-requested-with'), 'XMLHttpRequest');
    for (const x of calls) {
      assert.equal(x.headers.get('authorization'), `Bearer ${PAT}`);
      assert.equal(x.headers.get('new-api-user'), null);
      assert.equal(x.headers.get('cookie'), null);
    }
  }
});

test('今日已签到时不提交 POST，并沿用站点记录的日期与奖励', async () => {
  const { c, calls } = client({
    'GET /api/user/checkin': status(true, [{ checkin_date: '2026-11-12', quota_awarded: 12500000 }, { checkin_date: '2026-11-11', quota_awarded: 12500000 }]),
  });
  const result = await c.checkin(account());
  assert.equal(result.state, 'already');
  assert.equal(result.date, '2026-11-12');
  assert.equal(result.rewardQuota, 12500000);
  assert.equal(calls.some(x => x.method === 'POST'), false);
});

test('站点未开放签到返回 disabled，包括 new-api v1 的错误 envelope', async () => {
  for (const reply of [
    () => json({ success: true, data: { enabled: false } }),
    () => json({ success: false, message: '签到功能未启用', message_key: 'Check-in feature is not enabled' }),
    () => json({ success: false, message: 'Check-in feature is not enabled' }),
  ]) {
    const { c, calls } = client({ 'GET /api/user/checkin': reply });
    assert.equal((await c.checkin(account())).state, 'disabled');
    assert.equal(calls.some(x => x.method === 'POST'), false);
  }
  const { c } = client({ 'GET /api/user/checkin': () => json({ success: false, message: 'private upstream text' }) });
  await assert.rejects(c.checkin(account()), { code: 'response' });
});

test('官方三种协议各阶段令牌失效与权限不足分开提示：401 为 pat_auth，403 为 pat_scope', async () => {
  for (const checkinProtocol of ['auto', 'checkin', 'sign_in']) {
    for (const [routes, code, posts] of [
      [{ 'GET /api/user/self': denied }, 'pat_scope', 0],
      [{ 'GET /api/user/self': expired }, 'pat_auth', 0],
      [{ 'GET /api/user/checkin': denied }, 'pat_scope', 0],
      [{ 'GET /api/user/checkin': expired }, 'pat_auth', 0],
      [{ 'GET /api/user/checkin': status(false), 'POST /api/user/checkin': denied }, 'pat_scope', 1],
      [{ 'GET /api/user/checkin': status(false), 'POST /api/user/checkin': expired }, 'pat_auth', 1],
    ]) {
      const { c, calls } = client(routes);
      await assert.rejects(c.checkin(account({ checkinProtocol })), e => e instanceof NewApiError && e.code === code);
      assert.equal(calls.filter(x => x.method === 'POST').length, posts);
    }
  }
  const { c } = client({ 'GET /api/user/self': denied });
  await assert.rejects(c.balance(account()), e => e.code === 'pat_scope' && /profile:read/.test(e.message) && /wallet:read/.test(e.message) && /wallet:write/.test(e.message));
});

test('POST 被拒后用月历确认：已签到按 already 处理，其余带出站点原话，均不重试', async () => {
  let checked = false;
  const { c, calls } = client({
    'GET /api/user/checkin': () => status(checked, checked ? [{ checkin_date: '2026-11-12', quota_awarded: 12500000 }] : [])(),
    'POST /api/user/checkin': () => { checked = true; return json({ success: false, message: 'Already checked in today' }); },
  });
  const result = await c.checkin(account());
  assert.equal(result.state, 'already');
  assert.equal(result.date, '2026-11-12');
  assert.deepEqual(calls.filter(x => x.path === '/api/user/checkin').map(x => x.method), ['GET', 'POST', 'GET']);

  const failed = client({ 'GET /api/user/checkin': status(false), 'POST /api/user/checkin': () => json({ success: false, message: '账户余额异常' }) });
  await assert.rejects(failed.c.checkin(account()), e => e.code === 'checkin' && e.siteMessage === '账户余额异常');
  assert.equal(failed.calls.filter(x => x.method === 'POST').length, 1);
});

test('POST 结果未确认（5xx、连接中断或无效 envelope）记为 ambiguous，不重试', async () => {
  for (const post of [
    () => new Response('private upstream text', { status: 502 }),
    () => { throw new Error('private upstream text'); },
    () => json({ success: 'true' }),
  ]) {
    const { c, calls } = client({ 'GET /api/user/checkin': status(false), 'POST /api/user/checkin': post });
    await assert.rejects(c.checkin(account()), e => e.code === 'ambiguous' && !/private/.test(e.message));
    assert.equal(calls.filter(x => x.method === 'POST').length, 1);
  }
});

test('官方三种协议的 Cookie、sk- 模型 key 和空令牌直接提示改用 nap_ 访问令牌，不联网', async () => {
  for (const checkinProtocol of ['auto', 'checkin', 'sign_in']) {
    for (const extra of [
      { authMode: 'cookie', accessToken: '', cookie: 'session=test-only-session' },
      { accessToken: 'sk-legacy' },
      { accessToken: '' },
    ]) {
      const { c, calls } = client({});
      await assert.rejects(c.checkin(account({ checkinProtocol, ...extra })), e => e.code === 'pat_required' && /nap_/.test(e.message) && /wallet:write/.test(e.message));
      await assert.rejects(c.balance(account({ checkinProtocol, ...extra })), { code: 'pat_required' });
      assert.equal(calls.length, 0);
    }
  }
});

test('官方三种协议各阶段遇验证码或重定向立即停止且不重放 POST', async () => {
  for (const checkinProtocol of ['auto', 'checkin', 'sign_in']) {
    for (const [failure, code] of [
      [() => new Response('<html>captcha</html>', { status: 403, headers: { 'content-type': 'text/html' } }), 'turnstile'],
      [() => new Response(null, { status: 302, headers: { location: 'https://other.example.invalid/' } }), 'redirect'],
    ]) {
      for (const [endpoint, expectedCalls] of [['GET /api/user/self', 1], ['GET /api/user/checkin', 2], ['POST /api/user/checkin', 3]]) {
        const { c, calls } = client({ 'GET /api/user/checkin': status(false), [endpoint]: failure });
        await assert.rejects(c.checkin(account({ checkinProtocol })), { code });
        assert.equal(calls.length, expectedCalls);
        assert.equal(calls.filter(x => x.method === 'POST').length, endpoint.startsWith('POST') ? 1 : 0);
      }
    }
  }
});

test('普通系统访问令牌在 anyrouter 走令牌签到，并带 New-Api-User', async () => {
  const { c, calls } = client({
    'GET /api/user/checkin': status(false),
    'POST /api/user/checkin': () => json({ success: true, data: { quota_awarded: 500000 } }),
  });
  const r = await c.checkin(account({ accessToken: 'Abc123SystemToken' }));
  assert.equal(r.state, 'success');
  const post = calls.find(x => x.method === 'POST');
  assert.equal(post.headers.get('new-api-user'), '7');
  assert.equal(post.headers.get('authorization'), 'Bearer Abc123SystemToken');
  assert.equal(post.headers.get('cookie'), null);
});

test('令牌账号以站点月历为准：同一本地日内站点换日后可再次领取', async t => {
  const folder = tempDir(t, 'anyrouter-pat');
  // The site keeps check-in days in its own (UTC) clock, not the account schedule zone.
  let at = '2026-11-20T23:00:00.000Z';
  const days = new Set();
  const posts = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    const today = at.slice(0, 10);
    if (u.pathname === '/api/user/self') return self(json);
    if (u.pathname === '/api/user/checkin' && init.method === 'POST') {
      posts.push(today); days.add(today);
      return json({ success: true, data: { checkin_date: today, quota_awarded: 12500000 } });
    }
    if (u.pathname === '/api/user/checkin') return status(days.has(today), [...days].sort().reverse().map(d => ({ checkin_date: d, quota_awarded: 12500000 })))();
    throw new Error(`unexpected ${init.method} ${u.pathname}`);
  };
  const manager = createAccountManager({ path: join(folder, 'accounts.json'), now: () => new Date(at), fetchImpl });
  const saved = await manager.save({ ...account(), schedule: { enabled: false, time: '07:00', timeZone: 'Asia/Shanghai' } });
  assert.equal((await manager.checkin(saved.id)).checkin.date, '2026-11-20');
  at = '2026-11-21T01:00:00.000Z'; // Still 11-21 in Asia/Shanghai, but a new site day.
  const second = await manager.checkin(saved.id);
  assert.equal(second.checkin.state, 'success');
  assert.equal(second.checkin.date, '2026-11-21');
  assert.equal((await manager.checkin(saved.id)).checkin.state, 'already');
  assert.deepEqual(posts, ['2026-11-20', '2026-11-21']);
});
