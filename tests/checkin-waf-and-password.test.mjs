import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { createAccountManager } from '../src/accounts.mjs';
import { createNewApiClient, solveWafChallenge } from '../src/newapi.mjs';
import { createUAStore } from '../src/ua-store.mjs';
import { createUAPlugin } from '../src/ua-plugin.mjs';
import { tempDir } from './scratch.mjs';

const instant = '2026-12-07T02:30:10.000Z';
const PAT = 'nap_synthetic_waf_token_123456';
const ARG1 = '0123456789abcdef0123456789abcdef01234567';
const CHALLENGE_HTML = `<html><script>var arg1='${ARG1}';</script></html>`;

const anyrouterAccount = (extra = {}) => ({
  name: 'AnyRouter',
  siteUrl: 'https://anyrouter.top',
  userId: '41',
  authMode: 'token',
  accessToken: PAT,
  cookie: '',
  enabled: true,
  checkinEnabled: true,
  quotaPerUnit: 500000,
  unit: 'USD',
  ...extra,
});

const agentrouterAccount = (extra = {}) => ({
  name: 'AgentRouter',
  siteUrl: 'https://agentrouter.org',
  siteType: 'agentrouter',
  userId: '',
  username: 'alice',
  password: 'old-password',
  authMode: 'cookie',
  accessToken: '',
  cookie: 'session=old-session',
  enabled: true,
  checkinEnabled: true,
  quotaPerUnit: 500000,
  unit: 'USD',
  ...extra,
});

function jsonResponse(data, { status = 200, headers = {} } = {}) {
  const h = new Headers({ 'Content-Type': 'application/json', ...headers });
  return new Response(JSON.stringify(data), { status, headers: h });
}

test('solveWafChallenge computes acw_sc__v2 from pure data and rejects invalid or oversized inputs', () => {
  const pair = solveWafChallenge(CHALLENGE_HTML);
  assert.match(pair, /^acw_sc__v2=[0-9a-f]{40}$/);
  assert.equal(solveWafChallenge('<html><script>var arg1="not-40-hex";</script></html>'), '');
  assert.equal(solveWafChallenge(`${CHALLENGE_HTML}<script>var arg1='${ARG1}';</script>`), '');
  assert.equal(solveWafChallenge(`${'a'.repeat(257 * 1024)}${CHALLENGE_HTML}`), '');
  assert.equal(solveWafChallenge('<html>plain</html>'), '');
});

test('AnyRouter PAT checkin solves gzipped ESA WAF once, reuses operation-local edge cookies across self/GET/POST, and never persists them', async t => {
  const folder = tempDir(t, 'anyrouter-waf');
  const expectedPair = solveWafChallenge(CHALLENGE_HTML);
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    const headers = new Headers(init.headers);
    requests.push({
      method: init.method ?? 'GET',
      path: u.pathname,
      query: u.search,
      cookie: headers.get('cookie'),
      auth: headers.get('authorization'),
      ua: headers.get('user-agent'),
      referer: headers.get('referer'),
      origin: headers.get('origin'),
      xhr: headers.get('x-requested-with'),
    });
    if (u.pathname === '/api/user/self' && requests.length === 1) {
      const h = new Headers({ 'content-type': 'text/html; charset=utf-8', 'x-tengine-error': 'denied by http_custom' });
      h.append('set-cookie', 'acw_tc=synthetic-acw; Path=/; Secure');
      h.append('set-cookie', 'cdn_sec_tc=synthetic-cdn; Path=/; Secure');
      h.append('set-cookie', 'session=never-capture-session; Path=/; Secure');
      h.append('set-cookie', 'new_api_refresh=never-capture-refresh; Path=/; Secure');
      h.append('set-cookie', 'cdn_sec_tc=foreign-ignored; Domain=evil.invalid; Path=/; Secure');
      return new Response(gzipSync(CHALLENGE_HTML), { status: 200, headers: h });
    }
    if (u.pathname === '/api/user/self') {
      return jsonResponse({ success: true, data: { id: 41, quota: 500000, used_quota: 0, request_count: 0 } });
    }
    if (u.pathname === '/api/user/checkin' && (init.method ?? 'GET') === 'GET') {
      // Modern opencode-anyrouter-auth shape may omit stats.records.
      return jsonResponse({ success: true, data: { enabled: true, stats: { checked_in_today: false } } });
    }
    if (u.pathname === '/api/user/checkin' && init.method === 'POST') {
      return jsonResponse({ success: true, data: { checkin_date: '2026-12-07', quota_awarded: 12500000 } });
    }
    throw new Error(`unexpected ${init.method} ${u.pathname}`);
  };
  const manager = createAccountManager({ path: join(folder, 'accounts.json'), now: () => new Date(instant), fetchImpl });
  const saved = await manager.save(anyrouterAccount());
  const checked = await manager.checkin(saved.id);
  assert.equal(checked.checkin.state, 'success');
  assert.equal(checked.checkin.rewardQuota, 12500000);
  // 1st self (WAF), 2nd self (retry), 3rd GET checkin, 4th POST checkin, 5th post-checkin balance refresh (fresh jar -> passes here)
  const checkinFlow = requests.slice(0, 4);
  assert.deepEqual(checkinFlow.map(r => `${r.method} ${r.path}`), [
    'GET /api/user/self',
    'GET /api/user/self',
    'GET /api/user/checkin',
    'POST /api/user/checkin',
  ]);
  assert.equal(checkinFlow[0].cookie, null);
  for (const r of checkinFlow.slice(1)) {
    assert.match(r.cookie ?? '', /acw_tc=synthetic-acw/);
    assert.match(r.cookie ?? '', /cdn_sec_tc=synthetic-cdn/);
    assert.ok((r.cookie ?? '').includes(expectedPair));
    assert.doesNotMatch(r.cookie ?? '', /never-capture|foreign-ignored/);
    assert.equal(r.auth, `Bearer ${PAT}`);
    assert.match(r.ua ?? '', /Chrome\//);
    assert.equal(r.referer, 'https://anyrouter.top/');
  }
  assert.equal(checkinFlow[3].origin, 'https://anyrouter.top');
  assert.equal(checkinFlow[3].xhr, 'XMLHttpRequest');
  // Post-checkin balance refresh is a separate operation with a fresh edge jar (no carried cookies).
  assert.equal(requests[4].cookie, null);
  const disk = await readFile(join(folder, 'accounts.json'), 'utf8');
  assert.doesNotMatch(disk, /acw_tc|cdn_sec_tc|acw_sc__v2|never-capture/);
});

test('AnyRouter never replays WAF challenge on rate-limit, security-level deny, or POST', async () => {
  for (const tengine of ['denied by http_ratelimit', 'denied by http_security_level_rule']) {
    let calls = 0;
    const client = createNewApiClient({
      now: () => new Date(instant),
      fetchImpl: async () => {
        calls++;
        return new Response(CHALLENGE_HTML, {
          status: 200,
          headers: { 'content-type': 'text/html', 'x-tengine-error': tengine },
        });
      },
    });
    await assert.rejects(client.balance(anyrouterAccount()), { code: 'turnstile' });
    assert.equal(calls, 1, tengine);
  }
  let posts = 0;
  const client = createNewApiClient({
    now: () => new Date(instant),
    fetchImpl: async (url, init = {}) => {
      const path = new URL(String(url)).pathname;
      if (path === '/api/user/self') return jsonResponse({ success: true, data: { id: 41, quota: 1, used_quota: 0 } });
      if (path === '/api/user/checkin' && (init.method ?? 'GET') === 'GET') {
        return jsonResponse({ success: true, data: { enabled: true, stats: { checked_in_today: false, records: [] } } });
      }
      posts++;
      return new Response(CHALLENGE_HTML, { status: 200, headers: { 'content-type': 'text/html' } });
    },
  });
  await assert.rejects(client.checkin(anyrouterAccount()), { code: 'turnstile' });
  assert.equal(posts, 1);
});

test('AgentRouter site requests use Chrome browser headers, Referer, Origin, and classify captcha/password errors', async () => {
  const calls = [];
  const client = createNewApiClient({
    now: () => new Date(instant),
    fetchImpl: async (url, init = {}) => {
      calls.push({ url: String(url), headers: new Headers(init.headers), method: init.method });
      const body = init.body ? JSON.parse(init.body) : {};
      if (body.password === 'bad-pass') return jsonResponse({ success: false, message: '用户名或密码错误' });
      if (body.password === 'captcha-pass') return jsonResponse({ success: false, message: '请先完成人机验证' });
      return jsonResponse({ success: true, data: { id: '42', checked_in: true } }, { headers: { 'set-cookie': 'session=fresh; Path=/; HttpOnly' } });
    },
  });
  const ok = await client.checkin(agentrouterAccount({ password: 'good-password' }));
  assert.equal(ok.state, 'success');
  assert.equal(ok.userId, '42');
  assert.equal(ok.cookie, 'session=fresh');
  assert.match(calls[0].headers.get('user-agent') ?? '', /Chrome\//);
  assert.equal(calls[0].headers.get('referer'), 'https://agentrouter.org/');
  assert.equal(calls[0].headers.get('origin'), 'https://agentrouter.org');
  await assert.rejects(client.checkin(agentrouterAccount({ password: 'bad-pass' })), { code: 'auth', siteMessage: '用户名或密码错误' });
  await assert.rejects(client.checkin(agentrouterAccount({ password: 'captcha-pass' })), { code: 'turnstile' });
});

test('updating AgentRouter password clears stale same-day checkin state so manual and scheduled checkin immediately use the new password', async t => {
  const folder = tempDir(t, 'agentrouter-password-change');
  const seenPasswords = [];
  let activePassword = 'new-password';
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/user/login') {
      const body = JSON.parse(init.body);
      seenPasswords.push(body.password);
      if (body.password !== activePassword) return jsonResponse({ success: false, message: '用户名或密码错误' });
      return jsonResponse({ success: true, data: { id: 42, checked_in: true } }, { headers: { 'set-cookie': 'session=new-session; Path=/; HttpOnly' } });
    }
    if (path === '/api/user/self') {
      assert.equal(new Headers(init.headers).get('cookie'), 'session=new-session');
      return jsonResponse({ success: true, data: { id: 42, quota: 12500000, used_quota: 0 } });
    }
    throw new Error(`unexpected ${path}`);
  };
  const manager = createAccountManager({ path: join(folder, 'accounts.json'), now: () => new Date(instant), fetchImpl });
  const saved = await manager.save(agentrouterAccount({
    password: 'old-password',
    schedule: { enabled: true, time: '10:30', timeZone: 'Asia/Shanghai' },
  }));
  // 1. Fails with old password today
  const failed = await manager.checkin(saved.id);
  assert.equal(failed.checkin.state, 'error');
  assert.deepEqual(seenPasswords, ['old-password']);

  // 2. User updates password -> stale failure & attemptDay are cleared -> scheduled checkin runs immediately with new password
  const updated = await manager.save({ ...failed, password: 'new-password' });
  assert.equal(updated.checkin.state, 'unknown');
  assert.equal(updated.checkin.lastAttemptAt, null);
  const scheduled = await manager.checkin(updated.id, { expectedRevision: updated.revision });
  assert.equal(scheduled.checkin.state, 'success');
  assert.equal(scheduled.snapshot?.quota, 12500000);
  assert.deepEqual(seenPasswords, ['old-password', 'new-password']);

  // 3. Same day, user changes password again -> manual checkin actually tests the new password instead of short-circuiting
  activePassword = 'newer-password';
  const rotated = await manager.save({ ...scheduled, password: 'newer-password' });
  const rechecked = await manager.checkin(rotated.id);
  assert.equal(rechecked.checkin.state, 'success');
  assert.deepEqual(seenPasswords, ['old-password', 'new-password', 'newer-password']);

  // 4. Editing a non-credential field (name) preserves same-day checkin dedupe
  const renamed = await manager.save({ ...rechecked, name: 'Renamed AgentRouter' });
  const deduped = await manager.checkin(renamed.id);
  assert.equal(deduped.checkin.state, 'already');
  assert.equal(seenPasswords.length, 3);
});

test('saving a never-bound connection with blank newApiAccountId does not shadow single-site inference in Magpie checkin', async t => {
  const folder = tempDir(t, 'ua-binding-no-shadow');
  const store = createUAStore(join(folder, 'ua-pro.json'));
  await store.initialize();
  const auths = {};
  const account = {
    id: 'ar-1', name: 'AgentRouter', siteType: 'agentrouter', siteUrl: 'https://agentrouter.org',
    userId: '42', enabled: true, checkinEnabled: true, unit: 'USD',
    snapshot: { remaining: 25, used: 0 }, status: { stale: false }, checkin: { state: 'success', reward: 25 },
  };
  const manager = {
    list: async () => ({ accounts: [account] }),
    get: async id => { if (id !== account.id) throw new Error('missing'); return structuredClone(account); },
    refresh: async () => structuredClone(account),
    checkin: async () => structuredClone(account),
  };
  const plugin = await createUAPlugin({
    directory: folder,
    magpie: { option: () => null, options: () => ({}) },
    client: { auth: { set: async ({ path, body }) => { auths[path.id] = structuredClone(body); return { data: true }; } } },
  }, { uaFile: store.path, profileFile: join(folder, 'profile.json') }, {
    uaStore: store, accountManager: manager, readHostAuth: async () => auths, startScheduler: () => {},
  });
  let setup;
  const hooks = await createUAPlugin({
    directory: folder,
    magpie: { option: () => null, options: () => ({}) },
    client: { auth: { set: async ({ path, body }) => { auths[path.id] = structuredClone(body); return { data: true }; } } },
  }, { uaFile: store.path, profileFile: join(folder, 'profile.json') }, {
    uaStore: store, accountManager: manager, readHostAuth: async () => auths, startScheduler: () => {},
    startSetup: async options => { setup = options; return { url: 'http://127.0.0.1:12345/s/', finished: Promise.resolve({ status: 'cancelled' }), close: async () => {} }; },
  });
  await hooks.auth.methods[1].authorize();
  // Mimic ui/pro.js connectionDraft() sending newApiAccountId: '' when unselected
  const saved = await setup.uaService.execute('connections/save', {
    connection: {
      name: 'AgentRouter', baseURL: 'https://agentrouter.org/v1', enabled: true, independent: false,
      models: ['gpt-5'], auth: { source: 'stored', mode: 'api-key', key: 'sk-test-model' }, newApiAccountId: '',
    },
  });
  const slot = saved.host.account;
  assert.equal(Object.hasOwn(auths[slot].metadata, 'newApiAccountId'), false);
  const checkin = await plugin.auth.checkin(async () => auths[slot]);
  assert.equal(checkin.outcome, 'claimed');

  // Now explicitly bind then explicitly unbind -> metadata.newApiAccountId becomes '' and blocks inference
  const bound = await setup.uaService.execute('connections/save', {
    connection: { ...saved.connection, newApiAccountId: 'ar-1' },
    expectedRevision: saved.connection.revision,
  });
  assert.equal(auths[slot].metadata.newApiAccountId, 'ar-1');
  await setup.uaService.execute('connections/save', {
    connection: { ...bound.connection, newApiAccountId: '' },
    expectedRevision: bound.connection.revision,
  });
  assert.equal(auths[slot].metadata.newApiAccountId, '');
  assert.equal((await plugin.auth.checkin(async () => auths[slot])).outcome, 'inactive');
});

test('edge cookie jar honors Max-Age deletion and path scoping while replacing a failed PAT clears same-day failure', async t => {
  const folder = tempDir(t, 'pat-replace-edge-delete');
  const seenCookies = [];
  let tokenOk = false;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    const h = new Headers(init.headers);
    seenCookies.push({ path: u.pathname, method: init.method ?? 'GET', cookie: h.get('cookie'), auth: h.get('authorization') });
    if (u.pathname === '/api/user/self') {
      if (!tokenOk) return jsonResponse({ success: false, message: 'Access token expired' }, { status: 401 });
      const resHeaders = new Headers({ 'Content-Type': 'application/json' });
      resHeaders.append('set-cookie', 'cdn_sec_tc=scoped-val; Path=/api/user; Max-Age=60; Secure');
      resHeaders.append('set-cookie', 'acw_tc=expired-val; Path=/; Max-Age=0; Secure');
      resHeaders.append('set-cookie', 'cdn_sec_tc=other-path; Path=/private; Max-Age=60; Secure');
      return new Response(JSON.stringify({ success: true, data: { id: 41, quota: 500000, used_quota: 0 } }), { status: 200, headers: resHeaders });
    }
    if (u.pathname === '/api/user/checkin' && (init.method ?? 'GET') === 'GET') {
      const resHeaders = new Headers({ 'Content-Type': 'application/json' });
      resHeaders.append('set-cookie', 'cdn_sec_tc=; Path=/api/user; Max-Age=0');
      return new Response(JSON.stringify({ success: true, data: { enabled: true, stats: { checked_in_today: false, records: [] } } }), { status: 200, headers: resHeaders });
    }
    if (u.pathname === '/api/user/checkin' && init.method === 'POST') {
      return jsonResponse({ success: true, data: { checkin_date: '2026-12-07', quota_awarded: 500000 } });
    }
    throw new Error(`unexpected ${u.pathname}`);
  };
  const manager = createAccountManager({ path: join(folder, 'accounts.json'), now: () => new Date(instant), fetchImpl });
  const saved = await manager.save(anyrouterAccount({
    accessToken: 'nap_expired_token',
    schedule: { enabled: true, time: '10:30', timeZone: 'Asia/Shanghai' },
  }));
  const failed = await manager.checkin(saved.id);
  assert.equal(failed.checkin.state, 'error');

  // Replacing the expired PAT clears the stale failure so scheduled checkin can run immediately.
  tokenOk = true;
  const replaced = await manager.save({ ...failed, accessToken: 'nap_fresh_token' });
  assert.equal(replaced.checkin.state, 'unknown');
  assert.equal(replaced.checkin.lastAttemptAt, null);
  const ok = await manager.checkin(replaced.id, { expectedRevision: replaced.revision });
  assert.equal(ok.checkin.state, 'success');
  const postReq = seenCookies.find(c => c.path === '/api/user/checkin' && c.method === 'POST');
  assert.equal(postReq.cookie, null, 'Max-Age=0 deleted cdn_sec_tc before POST');
});

test('accounts UI script unchecks clear-secret checkboxes on input and clears password on dialog close', async () => {
  const source = await readFile(new URL('../ui/accounts.js', import.meta.url), 'utf8');
  assert.match(source, /'agent-password':\s*'clear-password'/);
  assert.match(source, /get\('agent-password'\)\.value\s*=\s*''/);
});
