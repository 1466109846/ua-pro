import test from 'node:test';
import assert from 'node:assert/strict';
import { createNewApiClient } from '../src/newapi.mjs';
import { createAccountManager } from '../src/accounts.mjs';
import { startSetupServer } from '../src/setup-server.mjs';
import { join } from 'node:path';
import { tempDir } from './scratch.mjs';
import { accountSummary, checkinProtocolHint } from '../ui/accounts.js';

const instant = '2026-12-07T02:30:10.000Z';
const account = (extra = {}) => ({
  name: 'AnyRouter', siteUrl: 'https://anyrouter.top', userId: '41',
  checkinProtocol: 'checkin', authMode: 'token', accessToken: 'nap_synthetic_balance_token',
  proxyUrl: 'http://127.0.0.1:7890', ...extra,
});
const challenge = '<html><script>var arg1="0000000000000000000000000000000000000000";</script></html>';
const solvedCookie = 'acw_sc__v2=3000176000856006061501533003690027800375';
const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json' },
});

test('failed first balance query does not claim a cached reading or change the checkin label', () => {
  const raw = { enabled: true, snapshot: null, status: { stale: true, error: '余额读取失败' }, checkin: { state: 'requires_verification' } };
  const failed = accountSummary(raw);
  assert.equal(failed.state, '查询失败');
  assert.equal(failed.remaining, '—');
  assert.equal(failed.used, '—');
  assert.equal(failed.checkin, '需要验证');
  const cached = accountSummary({ ...raw, snapshot: { remaining: 0, used: 1 }, unit: 'USD' });
  assert.equal(cached.state, '缓存读数');
  assert.equal(cached.remaining, '0.00 USD');
});

test('official balance token hints remain visible with either explicit checkin protocol', () => {
  for (const checkinProtocol of ['checkin', 'sign_in']) {
    const hint = checkinProtocolHint(account({ checkinProtocol }));
    assert.match(hint, /余额.*nap_/);
    assert.match(hint, /profile:read/);
  }
});

test('balance verification errors ask to retry the operation', async () => {
  const client = createNewApiClient({ fetchImpl: async () => new Response('<html><script>window._cf_chl_opt={};</script></html>', {
    status: 403, headers: { 'content-type': 'text/html' },
  }) });
  await assert.rejects(client.balance(account()), error => error.code === 'turnstile'
    && error.message.includes('完成验证后重试') && !error.message.includes('签到'));
});

test('AnyRouter balance handles the ESA data challenge when standard checkin is selected', async () => {
  const calls = [];
  const client = createNewApiClient({
    now: () => new Date(instant),
    fetchImpl: async (url, init) => {
      calls.push({ url, ...init });
      if (calls.length === 1) {
        return new Response(challenge, { headers: {
          'content-type': 'text/html; charset=utf-8',
          'x-tengine-error': 'denied by http_custom',
          'set-cookie': 'acw_tc=synthetic-balance-edge; Path=/; Secure',
        } });
      }
      assert.equal(calls.length, 2);
      const cookie = new Headers(init.headers).get('cookie') ?? '';
      assert.ok(cookie.includes(solvedCookie));
      assert.match(cookie, /acw_tc=synthetic-balance-edge/);
      return json({ success: true, data: { id: 41, quota: 12500000, used_quota: 500000 } });
    },
  });
  const raw = account();
  const result = await client.balance(raw);
  assert.deepEqual(result, { at: instant, quota: 12500000, usedQuota: 500000, requestCount: null });
  assert.deepEqual(calls.map(c => [c.method, c.url, c.proxy]), [
    ['GET', 'https://anyrouter.top/api/user/self', raw.proxyUrl],
    ['GET', 'https://anyrouter.top/api/user/self', raw.proxyUrl],
  ]);
  assert.equal(new Headers(calls[0].headers).get('cookie'), null);
  assert.equal(raw.checkinProtocol, 'checkin');
});

test('official AnyRouter balance rejects Cookie and model keys before sending requests in every checkin mode', async () => {
  for (const checkinProtocol of ['checkin', 'sign_in', 'auto']) {
    let calls = 0;
    const client = createNewApiClient({ fetchImpl: async () => { calls++; throw new Error('must not send invalid credentials'); } });
    for (const credentials of [{ authMode: 'cookie', cookie: 'session=synthetic' }, { accessToken: 'sk-synthetic_model_key' }]) {
      await assert.rejects(client.balance(account({ checkinProtocol, ...credentials })), { code: 'pat_required' });
    }
    assert.equal(calls, 0);
  }
});

test('AnyRouter balance authenticates nap_ tokens and reports PAT errors independently of checkin protocol', async () => {
  for (const checkinProtocol of ['checkin', 'sign_in', 'auto']) {
    for (const [status, code] of [[401, 'pat_auth'], [403, 'pat_scope']]) {
      const calls = [];
      const client = createNewApiClient({ fetchImpl: async (url, init) => {
        calls.push({ url, ...init });
        return json({ success: false, message: 'synthetic authentication failure' }, status);
      } });
      await assert.rejects(client.balance(account({ checkinProtocol })), { code, status });
      assert.equal(calls.length, 1);
      const headers = new Headers(calls[0].headers);
      assert.equal(headers.get('authorization'), 'Bearer nap_synthetic_balance_token');
      assert.equal(headers.get('new-api-user'), null);
      assert.equal(headers.get('cookie'), null);
      assert.equal(headers.get('referer'), 'https://anyrouter.top/');
      assert.ok(headers.get('user-agent'));
    }
  }
});

test('a persistent balance challenge stops after two GETs and never submits a login or checkin', async () => {
  const calls = [];
  const client = createNewApiClient({ fetchImpl: async (url, init) => {
    calls.push({ url, ...init });
    return new Response(challenge, { headers: { 'content-type': 'text/html' } });
  } });
  await assert.rejects(client.balance(account()), { code: 'turnstile' });
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.method === 'GET' && call.url === 'https://anyrouter.top/api/user/self'));
});

test('account refresh HTTP recovers a standard-mode AnyRouter balance without changing a previous checkin verification result', async t => {
  const path = join(tempDir(t, 'anyrouter-balance'), 'accounts.json');
  const requests = [];
  let blocked = true;
  const manager = createAccountManager({ path, now: () => new Date(instant), fetchImpl: async (url, init) => {
    requests.push({ url, method: init.method });
    assert.equal(url, 'https://anyrouter.top/api/user/self');
    assert.equal(init.method, 'GET');
    if (blocked) return new Response('<html><script>window._cf_chl_opt={};</script></html>', { status: 403, headers: { 'content-type': 'text/html' } });
    if (!new Headers(init.headers).get('cookie')) return new Response(challenge, { headers: { 'content-type': 'text/html' } });
    assert.equal(new Headers(init.headers).get('cookie'), solvedCookie);
    return json({ success: true, data: { id: 41, quota: 12500000, used_quota: 500000 } });
  } });
  const saved = await manager.save(account());
  const attempted = await manager.checkin(saved.id);
  assert.equal(attempted.checkin.state, 'requires_verification');
  const failed = await manager.refresh(saved.id);
  assert.equal(failed.snapshot, null);
  assert.equal(failed.status.stale, true);
  assert.equal(accountSummary(failed).state, '查询失败');
  blocked = false;
  const server = await startSetupServer({ store: { load: async () => null, publicInfo: async () => ({ profile: null }) }, accountManager: manager });
  t.after(() => server.close());
  const before = requests.length;
  const response = await fetch(new URL('api/accounts/refresh', server.url), { method: 'POST', headers: { 'content-type': 'application/json', origin: server.origin }, body: JSON.stringify({ id: saved.id }) });
  assert.equal(response.status, 200);
  const refreshed = (await response.json()).account;
  assert.equal(requests.length - before, 2);
  assert.equal(refreshed.snapshot.remaining, 25);
  assert.equal(refreshed.snapshot.used, 1);
  assert.equal(refreshed.status.stale, false);
  assert.equal(refreshed.status.error, null);
  assert.equal(refreshed.checkinProtocol, 'checkin');
  assert.deepEqual(refreshed.checkin, attempted.checkin);
  assert.equal(accountSummary(refreshed).state, '已更新');
  assert.equal(accountSummary(refreshed).checkin, '需要验证');
  assert.equal(refreshed.accessToken, '');
  const reread = await createAccountManager({ path }).get(saved.id);
  assert.equal(reread.snapshot.remaining, 25);
  assert.deepEqual(reread.checkin, attempted.checkin);
});
