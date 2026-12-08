import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createAccountManager } from '../src/accounts.mjs';
import { accountCheckin } from '../src/account-usage.mjs';
import { createNewApiClient, normalizeAccountConfig } from '../src/newapi.mjs';
import { createCheckinScheduler } from '../src/scheduler.mjs';
import { listenLoopback } from './loopback.mjs';
import { tempDir } from './scratch.mjs';

const instant = '2026-11-20T16:30:10Z';
const profile = { success: true, data: { id: 42, quota: 500000, used_quota: 0 } };
const config = { name: 'AnyRouter', siteType: 'newapi', siteUrl: 'https://anyrouter.top', userId: '42',
  authMode: 'cookie', cookie: 'session=test-only-session', accessToken: 'test-only-unused' };
// Compatible relays may keep the session-Cookie sign_in endpoint; the official site now needs a nap_ token.
const legacy = { ...config, siteUrl: 'https://site.example.invalid', checkinProtocol: 'sign_in' };
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

function fixture({ self = () => json(profile), post = () => json({ success: true, message: '签到成功，获得 $2.5 额度' }) } = {}) {
  const calls = [];
  const client = createNewApiClient({ now: () => new Date(instant), fetchImpl: async (url, init) => {
    calls.push({ url, ...init });
    const path = new URL(url).pathname;
    if (init.method === 'GET' && path.endsWith('/api/user/self')) return self();
    if (init.method === 'POST' && path.endsWith('/api/user/sign_in')) return post();
    return json({ success: false }, 404);
  } });
  return { client, calls };
}

test('New API protocol defaults to auto and accepts only the two fixed endpoint choices', () => {
  assert.equal(normalizeAccountConfig(config).checkinProtocol, 'auto');
  for (const value of ['auto', 'checkin', 'sign_in']) {
    assert.equal(normalizeAccountConfig({ ...config, checkinProtocol: value }).checkinProtocol, value);
  }
  assert.throws(() => normalizeAccountConfig({ ...config, checkinProtocol: '/arbitrary' }), e => Boolean(e.fields?.checkinProtocol));
  assert.throws(() => normalizeAccountConfig({ ...config, siteUrl: 'http://site.example.invalid', checkinProtocol: 'sign_in' }), e => Boolean(e.fields?.siteUrl));
});

test('legacy sign_in uses the configured Cookie on self and one bodyless same-site POST', async () => {
  for (const account of [legacy, { ...legacy, siteUrl: 'https://site.example.invalid/sub' }]) {
    const { client, calls } = fixture();
    const result = await client.checkin(account);
    assert.equal(result.state, 'success');
    assert.equal(result.rewardQuota, 1250000);
    assert.deepEqual(calls.map(c => [c.method, c.url]), [['GET', `${account.siteUrl}/api/user/self`], ['POST', `${account.siteUrl}/api/user/sign_in`]]);
    for (const call of calls) {
      const headers = new Headers(call.headers);
      assert.equal(headers.get('cookie'), account.cookie);
      assert.equal(headers.get('new-api-user'), '42');
      assert.equal(headers.get('authorization'), null);
      assert.equal(headers.get('content-type'), null);
      assert.equal(headers.get('referer'), `${account.siteUrl}/`);
      assert.equal(call.body, undefined);
      assert.equal(call.redirect, 'manual');
    }
  }
});

test('other origins keep the configured calendar protocol, even on a 404', async () => {
  for (const account of [{ ...config, siteUrl: 'https://site.example.invalid', checkinProtocol: 'checkin' },
    { ...config, siteUrl: 'https://anyrouter.top.example.invalid' }, { ...config, siteUrl: 'https://anyrouter.top:8443' }]) {
    const { client, calls } = fixture();
    await assert.rejects(client.checkin(account));
    assert.deepEqual(calls.map(c => [c.method, new URL(c.url).pathname]), [['GET', '/api/user/self'], ['GET', '/api/status']]);
  }
});

const standard = { ...config, siteUrl: 'https://site.example.invalid', checkinProtocol: 'checkin' };
const official = { ...config, checkinProtocol: 'checkin', authMode: 'token', accessToken: 'nap_test-only-pat', cookie: '' };
const standardBodies = {
  'GET /api/user/self': { success: true, data: { ...profile.data, request_count: 0 } },
  'GET /api/status': { success: true, data: { checkin_enabled: true, turnstile_check: false } },
  'GET /api/user/checkin': { success: true, data: { enabled: true, stats: { checked_in_today: false, records: [] } } },
  'POST /api/user/checkin': { success: true, data: { checkin_date: '2026-11-20', quota_awarded: 100 } },
};
const officialEndpoints = ['GET /api/user/self', 'GET /api/user/checkin', 'POST /api/user/checkin'];

function standardFixture(overrides = {}) {
  const calls = [];
  const client = createNewApiClient({ now: () => new Date(instant), fetchImpl: async (url, init) => {
    calls.push({ url, ...init });
    const path = new URL(url).pathname;
    const endpoint = path.slice(path.indexOf('/api/'));
    const key = `${init.method} ${endpoint}`;
    assert.ok(Object.hasOwn(standardBodies, key), `unexpected request: ${key}`);
    return overrides[key] ? overrides[key]() : json(standardBodies[key]);
  } });
  return { client, calls };
}

const verificationPages = [
  ['ESA HTML', '<!doctype html><html><script>var arg1="test-only-challenge";document.cookie="acw_sc__v2=test-only";location.reload()</script></html>', 'text/html', 200],
  ['ESA mislabeled JSON', '<html><script>var acw_sc__v2="test-only-challenge"</script></html>', 'application/json', 200],
  ['Cloudflare mislabeled JSON', '<!doctype html><html><script src="/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1"></script></html>', 'application/json', 403],
  ['Cloudflare script', '<html><script>window._cf_chl_opt={testOnly:true}</script></html>', 'text/plain', 503],
];

for (const [label, body, contentType, status] of verificationPages) {
  for (const [index, endpoint] of officialEndpoints.entries()) {
    test(`official PAT mode recognizes ${label} at ${endpoint} without replay`, async () => {
      const { client, calls } = standardFixture({
        [endpoint]: () => new Response(body, { status, headers: { 'content-type': contentType } }),
      });
      await assert.rejects(client.checkin(official), { code: 'turnstile', status });
      assert.deepEqual(calls.map(call => `${call.method} ${new URL(call.url).pathname}`), officialEndpoints.slice(0, index + 1));
    });
  }
  test(`official standard balance recognizes ${label} directly and through a proxy`, async () => {
    for (const proxyUrl of ['', 'http://127.0.0.1:7890']) {
      const { client, calls } = standardFixture({
        'GET /api/user/self': () => new Response(body, { status, headers: { 'content-type': contentType } }),
      });
      await assert.rejects(client.balance({ ...official, proxyUrl }), { code: 'turnstile', status });
      assert.equal(calls.length, 1);
    }
  });
}

test('official PAT POST preserves an explicit Cloudflare header challenge without another request', async () => {
  const { client, calls } = standardFixture({
    'POST /api/user/checkin': () => new Response(null, { status: 403, headers: { 'cf-mitigated': 'challenge' } }),
  });
  await assert.rejects(client.checkin({ ...official, proxyUrl: 'http://127.0.0.1:7890' }), { code: 'turnstile', status: 403 });
  assert.equal(calls.length, 3);
  assert.equal(calls.filter(call => call.method === 'POST').length, 1);
});

test('valid JSON mislabeled HTML keeps standard paths, authentication and one configured POST', async () => {
  const overrides = Object.fromEntries(Object.entries(standardBodies).map(([key, body]) => [key,
    () => new Response(JSON.stringify({ ...body, note: '<html>captcha</html>' }), { headers: { 'content-type': 'text/html' } }),
  ]));
  for (const account of [standard, { ...standard, siteUrl: 'https://site.example.invalid/sub', authMode: 'token', accessToken: 'nap_test-only-pat', proxyUrl: 'http://127.0.0.1:7890' }]) {
    const { client, calls } = standardFixture(overrides);
    assert.equal((await client.checkin(account)).state, 'success');
    const base = new URL(account.siteUrl).href.replace(/\/$/u, '');
    assert.deepEqual(calls.map(call => [call.method, call.url]), [
      ['GET', `${base}/api/user/self`], ['GET', `${base}/api/status`],
      ['GET', `${base}/api/user/checkin?month=2026-11`], ['POST', `${base}/api/user/checkin`],
    ]);
    for (const call of calls) {
      const headers = new Headers(call.headers);
      assert.equal(headers.get('new-api-user'), '42');
      assert.equal(headers.get('cookie'), account.authMode === 'cookie' ? account.cookie : null);
      assert.equal(headers.get('authorization'), account.authMode === 'token' ? `Bearer ${account.accessToken}` : null);
      assert.equal(headers.get('referer'), null);
      assert.equal(headers.get('content-type'), call.method === 'POST' ? 'application/json' : null);
      assert.equal(call.body, call.method === 'POST' ? '{}' : undefined);
      assert.equal(call.redirect, 'manual');
      assert.equal(call.credentials, 'omit');
      assert.equal(call.proxy, account.proxyUrl);
    }
  }
  const { client } = fixture({ self: () => new Response(JSON.stringify(profile), { headers: { 'content-type': 'text/html' } }) });
  assert.equal((await client.balance(legacy)).quota, profile.data.quota);
});

test('official PAT accepts JSON mislabeled HTML with Bearer-only browser headers and a bodyless POST', async () => {
  const overrides = Object.fromEntries(Object.entries(standardBodies).map(([key, body]) => [key,
    () => new Response(JSON.stringify({ ...body, note: '<html>captcha</html>' }), { headers: { 'content-type': 'text/html' } }),
  ]));
  for (const account of [official, { ...official, siteUrl: 'https://ANYROUTER.TOP:443/sub', proxyUrl: 'http://127.0.0.1:7890' }]) {
    const { client, calls } = standardFixture(overrides);
    assert.equal((await client.checkin(account)).state, 'success');
    const base = new URL(account.siteUrl).href.replace(/\/$/u, '');
    assert.deepEqual(calls.map(call => [call.method, call.url]), [
      ['GET', `${base}/api/user/self`], ['GET', `${base}/api/user/checkin?month=2026-11`], ['POST', `${base}/api/user/checkin`],
    ]);
    for (const call of calls) {
      const headers = new Headers(call.headers);
      assert.equal(headers.get('new-api-user'), null);
      assert.equal(headers.get('cookie'), null);
      assert.equal(headers.get('authorization'), `Bearer ${account.accessToken}`);
      assert.match(headers.get('user-agent') ?? '', /Chrome\//);
      assert.equal(headers.get('referer'), `${base}/`);
      assert.equal(headers.get('content-type'), null);
      assert.equal(call.body, undefined);
      assert.equal(call.redirect, 'manual');
      assert.equal(call.credentials, 'omit');
      assert.equal(call.proxy, account.proxyUrl);
    }
    assert.equal(new Headers(calls[2].headers).get('origin'), 'https://anyrouter.top');
    assert.equal(new Headers(calls[2].headers).get('x-requested-with'), 'XMLHttpRequest');
  }
});

test('nonofficial exact-origin boundaries retain generic status, turnstile and JSON POST contracts', async () => {
  for (const siteUrl of ['https://relay.example.invalid/sub', 'https://anyrouter.top.example.invalid', 'https://anyrouter.top:8443', 'http://anyrouter.top']) {
    for (const checkinProtocol of ['auto', 'checkin']) {
      const account = { ...standard, siteUrl, checkinProtocol };
      const { client, calls } = standardFixture({
        'GET /api/status': () => json({ success: true, data: { checkin_enabled: true, turnstile_check: true } }),
      });
      assert.equal((await client.checkin(account)).state, 'requires_verification');
      assert.equal(calls.some(call => call.method === 'POST'), false);
      calls.length = 0;
      assert.equal((await client.checkin(account, { turnstileToken: 'synthetic + token' })).state, 'success');
      assert.deepEqual(calls.map(call => [call.method, call.url]), [
        ['GET', `${siteUrl}/api/user/self`], ['GET', `${siteUrl}/api/status`],
        ['GET', `${siteUrl}/api/user/checkin?month=2026-11`], ['POST', `${siteUrl}/api/user/checkin?turnstile=synthetic%20%2B%20token`],
      ]);
      assert.equal(calls[3].body, '{}');
      assert.equal(new Headers(calls[3].headers).get('content-type'), 'application/json');
      assert.equal(new Headers(calls[3].headers).get('origin'), null);
      for (const call of calls) {
        const headers = new Headers(call.headers);
        assert.equal(headers.get('new-api-user'), account.userId);
        assert.equal(headers.get('cookie'), account.cookie);
        assert.equal(headers.get('authorization'), null);
        assert.equal(headers.get('referer'), null);
      }
    }
  }
});

for (const [body, headers] of [
  ['<!doctype html><html><title>Welcome</title></html>', { 'content-type': 'text/html' }],
  ['<html><script>var arg1="test-only-app-value"</script></html>', { 'content-type': 'application/json', server: 'ESA' }],
  ['<html><title>Cloudflare documentation</title></html>', { 'content-type': 'text/html', server: 'cloudflare', 'cf-ray': 'test-only-ray' }],
]) {
  test(`ordinary HTML does not imply verification on HTTP 200: ${body}`, async () => {
    for (const account of [standard, official]) {
      for (const endpoint of ['GET /api/user/self', 'POST /api/user/checkin']) {
        const { client, calls } = standardFixture({ [endpoint]: () => new Response(body, { headers }) });
        await assert.rejects(client.checkin(account), { code: endpoint.startsWith('GET') ? 'response' : 'ambiguous' });
        assert.equal(calls.length, endpoint.startsWith('GET') ? 1 : account === official ? 3 : 4);
      }
    }
  });
}

for (const status of [401, 403, 407, 502]) {
  for (const proxyUrl of ['', 'http://127.0.0.1:7890']) {
    test(`official standard mode keeps HTML ${status} ${proxyUrl ? 'proxy' : 'direct'} failures distinct from challenges`, async () => {
      const { client, calls } = standardFixture({
        'GET /api/user/self': () => new Response('<html><title>Upstream unavailable</title></html>', { status, headers: { 'content-type': 'text/html' } }),
      });
      const code = proxyUrl ? 'proxy' : status === 401 ? 'pat_auth' : status === 403 ? 'pat_scope' : 'http';
      await assert.rejects(client.balance({ ...official, proxyUrl }), { code, status });
      assert.equal(calls.length, 1);
    });
  }
}

test('official standard mode keeps JSON HTTP reasons distinct from challenges', async () => {
  for (const [status, code] of [[403, 'pat_scope'], [502, 'http']]) {
    const { client } = standardFixture({
      'GET /api/user/self': () => json({ success: false, message: 'test-only upstream reason' }, status),
    });
    await assert.rejects(client.balance({ ...official, proxyUrl: 'http://127.0.0.1:7890' }), { code, status, siteMessage: 'test-only upstream reason' });
  }
});

for (const [label, post] of [
  ['407 proxy', () => new Response('<html>Proxy authentication required</html>', { status: 407, headers: { 'content-type': 'text/html' } })],
  ['502 proxy', () => new Response('<html>Bad gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } })],
  ['invalid JSON', () => new Response('not JSON', { headers: { 'content-type': 'application/json' } })],
  ['network', () => { throw new Error('test-only transport failure'); }],
]) {
  test(`standard and official PAT POST ${label} remain ambiguous without replay`, async () => {
    for (const account of [standard, official]) {
      const { client, calls } = standardFixture({ 'POST /api/user/checkin': post });
      await assert.rejects(client.checkin({ ...account, proxyUrl: 'http://127.0.0.1:7890' }), { code: 'ambiguous' });
      assert.equal(calls.length, account === official ? 3 : 4);
      assert.equal(calls.filter(call => call.method === 'POST').length, 1);
    }
  });
}

test('official verification detection uses the exact origin, not lookalike domains or different ports', async () => {
  const [, body, contentType, status] = verificationPages[1];
  for (const siteUrl of ['https://relay.example.invalid', 'https://anyrouter.top.example.invalid', 'https://anyrouter.top:8443', 'http://anyrouter.top']) {
    const { client, calls } = standardFixture({
      'GET /api/user/self': () => new Response(body, { status, headers: { 'content-type': contentType, 'cf-mitigated': 'challenge' } }),
    });
    await assert.rejects(client.balance({ ...standard, siteUrl }), { code: 'response' });
    assert.equal(calls.length, 1);
    assert.equal(new URL(calls[0].url).origin, new URL(siteUrl).origin);
  }
});

test('a pasted Cookie request header is sent as its value, including the other site cookies', async () => {
  const { client, calls } = fixture();
  const cookie = `${config.cookie}; locale=zh`;
  await client.checkin({ ...legacy, cookie: `Cookie: ${cookie}` });
  assert.ok(calls.every(call => new Headers(call.headers).get('cookie') === cookie));
});

test('legacy sign_in requires selected Cookie auth and a nonempty session before contacting the site', async () => {
  for (const change of [{ authMode: 'token', accessToken: '' }, { authMode: 'token', accessToken: 'sk-model' }, { cookie: '' }, { cookie: 'theme=dark; session=' }, { cookie: 'not_session=abc' }]) {
    const { client, calls } = fixture();
    await assert.rejects(client.checkin({ ...legacy, ...change }), e => e.code === 'session_required' && /session/.test(e.message));
    assert.equal(calls.length, 0);
  }
});

test('an AnyRouter self balance without request_count keeps that counter unknown', async () => {
  const { client } = fixture();
  const balance = await client.balance(legacy);
  assert.equal(balance.quota, 500000);
  assert.equal(balance.usedQuota, 0);
  assert.equal(balance.requestCount, null);
  const invalid = fixture({ self: () => json({ success: true, data: { ...profile.data, request_count: '2' } }) });
  await assert.rejects(invalid.client.balance(legacy), { code: 'response' });
});

test('AnyRouter stops at preflight on wrong identity, expired login or verification', async () => {
  for (const [self, code] of [
    [() => json({ success: true, data: { id: 43 } }), 'identity'],
    [() => json({ success: false, message: 'private upstream text' }, 401), 'auth'],
    [() => json({ success: false, message: '请先完成验证码' }), 'turnstile'],
    [() => new Response('<html>captcha</html>', { status: 403, headers: { 'content-type': 'text/html' } }), 'turnstile'],
    [() => new Response(null, { status: 302, headers: { location: 'https://other.example.invalid/' } }), 'redirect'],
  ]) {
    const { client, calls } = fixture({ self });
    await assert.rejects(client.checkin(legacy), { code });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'GET');
  }
});

test('AnyRouter preserves the distinction between claimed, done and an unknown reward', async () => {
  for (const [success, message, state, quota] of [
    [true, '', 'already', null], [true, '今日已签到', 'already', null],
    [false, '今天已经签到', 'already', null], [false, 'Already checked in today', 'already', null],
    [true, '签到成功', 'success', null], [true, '奖励 ＄0.25', 'success', 250],
    [true, '奖励 ¥30', 'success', null], [true, '余额 $200', 'success', null],
    [true, 'earned $0', 'success', null],
  ]) {
    const { client, calls } = fixture({ post: () => json({ success, message }) });
    const result = await client.checkin({ ...legacy, quotaPerUnit: 1000 });
    assert.equal(result.state, state, message);
    assert.equal(result.rewardQuota, quota, message);
    assert.equal(calls.length, 2);
  }
  const { client } = fixture();
  assert.equal((await client.checkin({ ...legacy, unit: 'CNY' })).rewardQuota, null);
});

test('AnyRouter handles rejection, verification and unconfirmed POSTs without replay or raw errors', async () => {
  for (const [post, code] of [
    [() => json({ success: false, message: 'private upstream text' }), 'checkin'],
    [() => json({ success: false, message: '验证码 captcha，今日已签到' }), 'turnstile'],
    [() => new Response('<!doctype html><html><title>Just a moment...</title></html>', { headers: { 'Content-Type': 'text/html' } }), 'turnstile'],
    [() => new Response('<html>captcha</html>'), 'turnstile'],
    [() => new Response(null, { status: 503, headers: { 'cf-mitigated': 'challenge' } }), 'turnstile'],
    [() => json({ success: false }, 403), 'auth'],
    [() => json({ success: false }, 405), 'checkin'],
    [() => new Response('private upstream text', { status: 500 }), 'ambiguous'],
    [() => new Response('invalid'), 'ambiguous'], [() => json({ success: 'true' }), 'ambiguous'],
    [() => { throw new Error('private upstream text'); }, 'ambiguous'],
  ]) {
    const { client, calls } = fixture({ post });
    await assert.rejects(client.checkin(legacy), e => e.code === code && !/private|test-only/.test(e.message));
    assert.deepEqual(calls.map(c => c.method), ['GET', 'POST']);
  }
});

test('a scheduled sign_in persists the reward and a same-day manual check does not submit again after reload', async t => {
  const folder = tempDir(t, 'anyrouter-signin');
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    calls.push({ method: req.method, url: req.url, cookie: req.headers.cookie, body });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/sub/api/user/self') return res.end(JSON.stringify(profile));
    if (req.url === '/sub/api/user/sign_in' && req.method === 'POST') return res.end(JSON.stringify({ success: true, message: '签到成功，获得 $25 额度' }));
    res.writeHead(404).end('{}');
  });
  const { port } = await listenLoopback(server);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const now = () => new Date(instant);
  const options = { path: join(folder, 'accounts.json'), now };
  const manager = createAccountManager(options);
  const account = await manager.save({ ...config, siteUrl: `http://127.0.0.1:${port}/sub`, checkinProtocol: 'sign_in',
    schedule: { enabled: true, time: '00:30', timeZone: 'Asia/Shanghai' } });
  assert.equal(account.checkinProtocol, 'sign_in');
  assert.equal(calls.length, 0);
  const scheduler = createCheckinScheduler({ accountManager: manager, stateDirectory: join(folder, 'claims'), now: () => Date.parse(instant) });
  await scheduler.tick();
  const first = await manager.get(account.id);
  assert.equal(first.checkin.state, 'success');
  assert.equal(first.checkin.date, '2026-11-21');
  assert.equal(first.snapshot?.remaining, 1);
  assert.equal(first.snapshot.requestCount, null);
  assert.equal(first.snapshot.deltaRequests, null);
  assert.equal(accountCheckin(first).credit, 25);
  const reloaded = createAccountManager(options);
  const repeat = await reloaded.checkin(account.id);
  assert.equal(accountCheckin(repeat).outcome, 'done');
  assert.deepEqual((await reloaded.get(account.id)).checkin, first.checkin);
  assert.deepEqual(calls.map(c => [c.method, c.url, c.body]), [['GET', '/sub/api/user/self', ''], ['POST', '/sub/api/user/sign_in', ''], ['GET', '/sub/api/user/self', '']]);
  assert.ok(calls.every(c => c.cookie === config.cookie));
});
