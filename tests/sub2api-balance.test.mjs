import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccountValidationError } from '../src/account-errors.mjs';
import { createSub2ApiClient, normalizeSub2ApiConfig, Sub2ApiError } from '../src/sub2api.mjs';

const at = '2026-12-08T12:00:00.000Z';
const account = extra => ({
  siteType: 'sub2api', name: 'Wallet', siteUrl: 'https://wallet.example.test/root',
  username: 'member@example.test', accessToken: 'web.access.original', ...extra,
});
const paths = ['/api/v1/user/profile', '/api/v1/auth/me', '/api/v1/users/profile'];
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const ok = data => json({ code: 0, data });
const errorCode = code => error => error instanceof Sub2ApiError && error.code === code;

function scripted(steps) {
  const calls = [];
  const pending = [...steps];
  const client = createSub2ApiClient({
    now: () => new Date(at),
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      assert.ok(pending.length, `Unexpected request: ${init.method} ${url}`);
      const next = pending.shift();
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? next(url, init) : next;
    },
  });
  return { client, calls, pending };
}

function assertSnapshot(result, quota) {
  assert.deepEqual(result, { at, quota, usedQuota: null, requestCount: null });
}

test('balance config defaults to auto and preserves explicit profile paths', () => {
  assert.equal(normalizeSub2ApiConfig(account()).sub2apiBalancePath, 'auto');
  for (const path of paths) assert.equal(normalizeSub2ApiConfig(account({ sub2apiBalancePath: path })).sub2apiBalancePath, path);
  for (const value of ['', '/api/user/self', 'https://other.example.test/profile', '/api/v1/auth/me?token=x', null, 3]) {
    assert.throws(() => normalizeSub2ApiConfig(account({ sub2apiBalancePath: value })), error => (
      error instanceof AccountValidationError && Boolean(error.fields.sub2apiBalancePath)
    ));
  }
});

for (const [balance, quota] of [[12.345678, 12345678], ['0.000001', 1], ['1.2e-3', 1200], [0, 0], ['-0.25', -250000], ['9007199254.740991', Number.MAX_SAFE_INTEGER], ['1.2300000', 1230000]]) {
  test(`wallet balance ${balance} keeps six-place precision and unknown usage`, async () => {
    const { client, calls } = scripted([ok({ balance, dedicated_balance: 99, frozen_balance: 5, used_quota: 999, request_count: 100 })]);
    assertSnapshot(await client.balance(account({ proxyUrl: 'http://127.0.0.1:10001', checkinEnabled: false })), quota);
    assert.equal(client.supportsBalance, true);
    assert.equal(calls[0].url, `https://wallet.example.test/root${paths[0]}`);
    const { init } = calls[0];
    const headers = new Headers(init.headers);
    assert.equal(init.method, 'GET');
    assert.equal(headers.get('authorization'), 'Bearer web.access.original');
    assert.equal(headers.get('user-agent'), 'opencode/1.19.6');
    assert.equal(headers.has('cookie'), false);
    assert.equal(headers.has('new-api-user'), false);
    assert.equal(Object.hasOwn(init, 'body'), false);
    assert.equal(init.redirect, 'manual');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.referrerPolicy, 'no-referrer');
    assert.equal(init.proxy, 'http://127.0.0.1:10001');
  });
}

for (const [balance, quota] of [
  ['9007199254.740989', 9007199254740989], ['9007199254.740991', Number.MAX_SAFE_INTEGER],
  ['-9007199254.740991', -Number.MAX_SAFE_INTEGER], ['9007199254740989e-6', 9007199254740989],
  ['1.0000000000000001', null], ['0.10000000000000001', null], ['1.00000000000000001e-6', null],
  ['9007199254.7409901', null], ['9007199254.740992', null],
]) {
  test(`raw JSON balance ${balance} is scaled before floating-point rounding`, async () => {
    const response = new Response(`{"code":0,"data":{"balance":${balance}}}`, { headers: { 'Content-Type': 'application/json' } });
    const { client } = scripted([response]);
    if (quota === null) await assert.rejects(client.balance(account()), errorCode('response'));
    else assertSnapshot(await client.balance(account()), quota);
  });
}

for (const payload of [{ code: 0, balance: '2' }, { success: true, balance: 2 }, { code: 0, data: null, balance: '2' }]) {
  test(`wallet response requires data.balance: ${JSON.stringify(payload)}`, async () => {
    const { client, calls } = scripted([json(payload)]);
    await assert.rejects(client.balance(account()), errorCode('response'));
    assert.equal(calls.length, 1);
  });
}

for (const path of paths) {
  test(`explicit balance endpoint ${path} never probes other routes`, async () => {
    const { client, calls } = scripted([ok({ balance: '2' })]);
    assertSnapshot(await client.balance(account({ sub2apiBalancePath: path })), 2000000);
    assert.deepEqual(calls.map(call => new URL(call.url).pathname), [`/root${path}`]);
    const missing = scripted([json({ message: 'missing' }, 404)]);
    await assert.rejects(missing.client.balance(account({ sub2apiBalancePath: path })), errorCode('http'));
    assert.equal(missing.calls.length, 1);
  });
}

test('auto balance probes reference then upstream only on 404 and 405', async () => {
  const { client, calls } = scripted([json({}, 404), json({}, 405), ok({ balance: 3 })]);
  assertSnapshot(await client.balance(account()), 3000000);
  assert.deepEqual(calls.map(call => new URL(call.url).pathname), paths.map(path => `/root${path}`));
  assert.ok(calls.every(call => call.init.method === 'GET'));
});

test('auto balance exhausts the known endpoints without querying newapi or usage', async () => {
  const { client, calls } = scripted(paths.map(() => json({}, 404)));
  await assert.rejects(client.balance(account()), errorCode('http'));
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => !/\/api\/user\/self|\/v1\/usage|checkin/u.test(call.url)));
});

for (const balance of [undefined, null, '', ' ', true, [], {}, 'NaN', 'Infinity', '1x', '0.0000001', '1000000000.0000001', '9007199254.7409901', '9007199254.740992', '100000000000000000000', '1e999']) {
  test(`invalid or unrepresentable wallet value ${JSON.stringify(balance)} is rejected`, async () => {
    const { client, calls } = scripted([ok({ balance, dedicated_balance: 10, frozen_balance: 1 })]);
    await assert.rejects(client.balance(account()), errorCode('response'));
    assert.equal(calls.length, 1);
  });
}

for (const [label, response, code] of [
  ['forbidden', json({}, 403), 'auth'],
  ['rate limited', json({}, 429), 'http'],
  ['server failure', json({}, 503), 'http'],
  ['business rejection', json({ code: 500, data: { balance: 8 } }), 'balance'],
  ['business false', json({ success: false, data: { balance: 8 } }), 'balance'],
  ['array profile', ok([{ balance: 8 }]), 'response'],
  ['invalid JSON', new Response('<html>unexpected</html>'), 'response'],
  ['redirect', new Response(null, { status: 302, headers: { Location: 'https://other.example.test' } }), 'redirect'],
  ['network error', new Error('secret echoed by upstream'), 'network'],
]) {
  test(`${label} does not fall back to a different balance endpoint`, async () => {
    const { client, calls } = scripted([response]);
    await assert.rejects(client.balance(account({ refreshToken: 'web.refresh.original' })), error => (
      errorCode(code)(error) && !error.message.includes('secret echoed')
    ));
    assert.equal(calls.length, 1);
  });
}

for (const unauthorized of [() => json({}, 401), () => json({ code: 401, data: null })]) {
  test('balance refreshes an expired Web Token once and returns rotated credentials', async () => {
    const credentials = { accessToken: 'web.access.rotated', refreshToken: 'web.refresh.rotated' };
    const { client, calls } = scripted([unauthorized(), ok({ access_token: credentials.accessToken, refresh_token: credentials.refreshToken }), ok({ balance: 4 })]);
    assert.deepEqual(await client.balance(account({ refreshToken: 'web.refresh.original' })), {
      at, quota: 4000000, usedQuota: null, requestCount: null, credentials,
    });
    assert.equal(calls[1].url, 'https://wallet.example.test/root/api/v1/auth/refresh');
    assert.equal(calls[1].init.method, 'POST');
    assert.equal(new Headers(calls[1].init.headers).has('authorization'), false);
    assert.deepEqual(JSON.parse(calls[1].init.body), { refresh_token: 'web.refresh.original' });
    assert.equal(calls[2].url, calls[0].url);
    assert.equal(new Headers(calls[2].init.headers).get('authorization'), 'Bearer web.access.rotated');
  });
}

test('fallback and token renewal keep the chosen profile path and new token', async () => {
  const { client, calls } = scripted([json({}, 404), json({}, 401), ok({ access_token: 'web.access.rotated' }), json({}, 405), ok({ balance: 5 })]);
  const result = await client.balance(account({ refreshToken: 'web.refresh.original' }));
  assert.equal(result.quota, 5000000);
  assert.deepEqual(result.credentials, { accessToken: 'web.access.rotated', refreshToken: 'web.refresh.original' });
  assert.equal(new Headers(calls[4].init.headers).get('authorization'), 'Bearer web.access.rotated');
  assert.deepEqual(calls.map(call => new URL(call.url).pathname), [
    '/root/api/v1/user/profile', '/root/api/v1/auth/me', '/root/api/v1/auth/refresh', '/root/api/v1/auth/me', '/root/api/v1/users/profile',
  ]);
});

test('a rejected renewed token is not refreshed twice and rotations survive the failure', async () => {
  const credentials = { accessToken: 'web.access.rotated', refreshToken: 'web.refresh.rotated' };
  const { client, calls } = scripted([json({}, 401), ok({ access_token: credentials.accessToken, refresh_token: credentials.refreshToken }), json({}, 401)]);
  await assert.rejects(client.balance(account({ refreshToken: 'web.refresh.original' })), error => (
    errorCode('auth')(error) && assert.deepEqual(error.credentials, credentials) === undefined
  ));
  assert.equal(calls.length, 3);
});

test('a malformed profile after renewal retains credentials for persistence', async () => {
  const { client, calls } = scripted([json({}, 401), ok({ access_token: 'web.access.rotated' }), ok({ frozen_balance: 8 })]);
  await assert.rejects(client.balance(account({ refreshToken: 'web.refresh.original' })), error => (
    errorCode('response')(error) && error.credentials?.accessToken === 'web.access.rotated'
  ));
  assert.equal(calls.length, 3);
});

test('missing credentials, disabled accounts, and missing refresh tokens stop cleanly', async () => {
  for (const [extra, code] of [[{ accessToken: '' }, 'credentials'], [{ enabled: false }, 'disabled']]) {
    const { client, calls } = scripted([]);
    await assert.rejects(client.balance(account(extra)), errorCode(code));
    assert.equal(calls.length, 0);
  }
  const { client, calls } = scripted([json({}, 401)]);
  await assert.rejects(client.balance(account()), errorCode('auth'));
  assert.equal(calls.length, 1);
});
