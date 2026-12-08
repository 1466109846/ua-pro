import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDir } from './scratch.mjs';
import { createAccountManager } from '../src/accounts.mjs';
import { createNewApiClient, normalizeAccountConfig } from '../src/newapi.mjs';

const instant = '2026-11-12T01:30:10.000Z';
const PASSWORD = 'login-only-secret';
const agent = (extra = {}) => ({
  name: 'AgentRouter', siteUrl: 'https://agent.example.invalid/base', siteType: 'agentrouter',
  userId: '', username: 'alice', password: PASSWORD, authMode: 'token', accessToken: 'pat-only-token', cookie: '',
  enabled: true, checkinEnabled: true, quotaPerUnit: 500000, unit: 'USD', ...extra,
});

function jsonResponse(data, { status = 200, cookies = [] } = {}) {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
  return new Response(JSON.stringify(data), { status, headers });
}

function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

async function fixture(t, { fetchImpl, now = () => new Date(instant), client } = {}) {
  const dir = tempDir(t, 'agentrouter');
  const path = join(dir, 'accounts.json');
  const manager = createAccountManager({ path, now, client: client ?? createNewApiClient({ fetchImpl, now }) });
  return { dir, path, manager };
}

test('agentrouter config accepts blank id, masks password and leaves newapi numeric id required', async t => {
  const config = normalizeAccountConfig(agent());
  assert.equal(config.siteType, 'agentrouter');
  assert.equal(config.username, 'alice');
  assert.equal(config.password, PASSWORD);
  assert.equal(normalizeAccountConfig({ siteUrl: 'https://newapi.example.invalid', userId: '7' }).siteType, 'newapi');
  assert.throws(() => normalizeAccountConfig({ siteUrl: 'https://newapi.example.invalid', userId: '' }),
    error => Boolean(error.fields?.userId));
  assert.throws(() => normalizeAccountConfig(agent({ siteType: 'other' })), error => Boolean(error.fields?.siteType));
  assert.throws(() => normalizeAccountConfig(agent({ siteUrl: 'http://agent.example.invalid' })), error => Boolean(error.fields?.siteUrl));
  assert.equal(normalizeAccountConfig(agent({ siteUrl: 'http://127.0.0.1:2140' })).siteUrl, 'http://127.0.0.1:2140');
  assert.equal(normalizeAccountConfig(agent({ siteUrl: 'http://[::1]:2140' })).siteUrl, 'http://[::1]:2140');
  assert.equal(normalizeAccountConfig({ siteUrl: 'http://newapi.example.invalid', userId: '7' }).siteUrl, 'http://newapi.example.invalid');

  const { manager, path } = await fixture(t, { fetchImpl: async () => { throw new Error('must not reach network'); } });
  const saved = await manager.save(agent());
  assert.equal(saved.password, '');
  assert.equal(saved.username, 'alice');
  assert.equal(saved.secrets.password, true);
  assert.equal(JSON.stringify(saved).includes(PASSWORD), false);
  const disk = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(disk.accounts[0].password, PASSWORD);
});

test('agentrouter checkin posts login without auth headers and parses checked_in plus session cookie', async () => {
  const calls = [];
  const client = createNewApiClient({ now: () => new Date(instant), fetchImpl: async (url, init) => {
    calls.push({ url: String(url), init });
    return jsonResponse({ success: true, data: { id: 42, checked_in: true } },
      { cookies: ['session=abc%2Fdef; Path=/; HttpOnly', 'csrf=ignored; Path=/'] });
  } });
  const result = await client.checkin(agent());
  assert.equal(result.state, 'success');
  assert.equal(result.rewardQuota, null);
  assert.equal(result.date, null);
  assert.equal(result.userId, '42');
  assert.equal(result.cookie, 'session=abc%2Fdef');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(new URL(calls[0].url).pathname, '/base/api/user/login');
  const headers = new Headers(calls[0].init.headers);
  assert.equal(headers.get('authorization'), null);
  assert.equal(headers.get('cookie'), null);
  assert.equal(headers.get('new-api-user'), null);
  assert.match(headers.get('user-agent') ?? '', /Chrome\//);
  assert.equal(headers.get('referer'), 'https://agent.example.invalid/base/');
  assert.equal(headers.get('origin'), 'https://agent.example.invalid');
  assert.equal(headers.get('content-type'), 'application/json');
  assert.deepEqual(JSON.parse(calls[0].init.body), { username: 'alice', password: PASSWORD });
});

test('agentrouter checked_in false or missing is already without a fabricated reward', async () => {
  for (const data of [{ id: 42, checked_in: false }, { id: 42 }]) {
    const client = createNewApiClient({ now: () => new Date(instant), fetchImpl: async () => jsonResponse({ success: true, data }) });
    const result = await client.checkin(agent());
    assert.equal(result.state, 'already');
    assert.equal(result.rewardQuota, null);
    assert.equal(result.date, null);
  }
});

test('successful login discovers id and session for initiator and same-identity aliases atomically', async t => {
  let loginCalls = 0;
  const { manager, path } = await fixture(t, { fetchImpl: async url => {
    if (String(url).endsWith('/api/user/login')) loginCalls++;
    return jsonResponse({ success: true, data: { id: 42, checked_in: true } }, { cookies: ['session=shared-session; Path=/'] });
  } });
  const first = await manager.save(agent());
  const alias = await manager.save(agent({ name: 'Alias' }));
  const result = await manager.checkin(first.id);
  assert.equal(result.userId, '42');
  assert.equal(result.checkin.state, 'success');
  assert.equal(result.cookie, '');
  assert.equal(result.secrets.cookie, true);
  assert.equal(result.secrets.password, true);
  const updatedAlias = await manager.get(alias.id);
  assert.equal(updatedAlias.userId, '42');
  assert.equal(updatedAlias.secrets.cookie, true);
  const disk = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(disk.accounts.length, 2);
  for (const account of disk.accounts) {
    assert.equal(account.userId, '42');
    assert.equal(account.cookie, 'session=shared-session');
    assert.equal(account.password, PASSWORD);
  }
  assert.equal(loginCalls, 1);
});

test('configured id mismatch is an identity failure and never stores the session', async t => {
  const { manager, path } = await fixture(t, { fetchImpl: async () =>
    jsonResponse({ success: true, data: { id: 43, checked_in: true } }, { cookies: ['session=wrong-user; Path=/'] }) });
  const saved = await manager.save(agent({ userId: '42' }));
  const result = await manager.checkin(saved.id);
  assert.equal(result.checkin.state, 'error');
  assert.equal(result.checkin.lastAttemptAt, instant);
  assert.equal(result.secrets.cookie, false);
  const disk = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(disk.accounts[0].cookie, '');
});

test('login failures stay safe and post-login uncertainty becomes unknown without retry', async t => {
  const cases = [
    ['401', async () => jsonResponse({ success: false }, { status: 401 }), 'error'],
    ['explicit false', async () => jsonResponse({ success: false, data: {} }), 'error'],
    ['missing success', async () => jsonResponse({ data: { id: 42, checked_in: true } }), 'unknown'],
    ['invalid checked_in', async () => jsonResponse({ success: true, data: { id: 42, checked_in: 'yes' } }), 'unknown'],
    ['500', async () => jsonResponse({ success: false }, { status: 500 }), 'unknown'],
    ['html', async () => new Response('<html>blocked</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }), 'unknown'],
    ['network', async () => { throw new TypeError('offline'); }, 'unknown'],
    ['redirect', async () => new Response(null, { status: 302, headers: { Location: 'https://evil.example.invalid/' } }), 'error'],
  ];
  for (const [name, failure, expected] of cases) {
    const due = { enabled: true, time: '09:30', timeZone: 'Asia/Shanghai' };
    let current = Date.parse(instant);
    let calls = 0;
    const { manager } = await fixture(t, {
      now: () => new Date(current),
      fetchImpl: async (...args) => { calls++; return failure(...args); },
    });
    const saved = await manager.save(agent({ schedule: due }));
    const result = await manager.checkin(saved.id);
    assert.equal(result.checkin.state, expected, name);
    assert.equal(result.checkin.lastAttemptAt, instant, name);
    assert.equal(JSON.stringify(result).includes(PASSWORD), false, name);
    const before = calls;
    const automatic = await manager.checkin(saved.id, { expectedRevision: saved.revision });
    assert.equal(calls, before, `${name} automatic same-day retry`);
    assert.equal(automatic.checkin.state, expected, name);
    current += 60_000;
  }
});

test('missing username or password fails login credentials before any network access', async t => {
  let calls = 0;
  const client = createNewApiClient({ fetchImpl: async () => { calls++; return jsonResponse({ success: true, data: { id: 42 } }); } });
  for (const account of [agent({ username: '' }), agent({ password: '' })]) {
    await assert.rejects(client.checkin(account), error => error.code === 'login_credentials');
  }
  const { manager } = await fixture(t, { fetchImpl: async () => { calls++; return jsonResponse({ success: true, data: { id: 42 } }); } });
  const saved = await manager.save(agent({ password: '' }));
  const result = await manager.checkin(saved.id);
  assert.equal(result.checkin.state, 'error');
  assert.equal(result.checkin.message.includes(PASSWORD), false);
  assert.equal(result.checkin.message, '请填写 AgentRouter 用户名和密码。');
  assert.equal(calls, 0);
});

test('agentrouter balance never logs in and requires id plus the configured credential', async () => {
  let calls = 0;
  const client = createNewApiClient({ now: () => new Date(instant), fetchImpl: async () => { calls++; return jsonResponse({ success: true, data: { id: 42, quota: 0, used_quota: 0 } }); } });
  await assert.rejects(client.balance(agent()), error => error.code === 'identity');
  await assert.rejects(client.balance(agent({ userId: '42', accessToken: '' })), error => error.code === 'credentials');
  await assert.rejects(client.balance(agent({ userId: '42', authMode: 'cookie', cookie: '' })), error => error.code === 'credentials');
  assert.equal(calls, 0);
});

test('agentrouter self uses configured auth only, verifies id and defaults missing request_count to zero', async () => {
  for (const authMode of ['token', 'cookie']) {
    let request;
    const client = createNewApiClient({ now: () => new Date(instant), fetchImpl: async (url, init) => {
      request = { url: String(url), init };
      return jsonResponse({ success: true, data: { id: 42, quota: 0, used_quota: 0 } });
    } });
    const account = authMode === 'token'
      ? agent({ userId: '42', authMode: 'token', accessToken: 'pat-only-token' })
      : agent({ userId: '42', authMode: 'cookie', cookie: 'session=cookie-only' });
    const result = await client.balance(account);
    assert.deepEqual(result, { at: instant, quota: 0, usedQuota: 0, requestCount: 0 });
    assert.equal(request.url, 'https://agent.example.invalid/base/api/user/self');
    assert.equal(request.init.method, 'GET');
    assert.equal(request.init.body, undefined);
    const headers = new Headers(request.init.headers);
    assert.equal(headers.get('new-api-user'), '42');
    if (authMode === 'token') {
      assert.equal(headers.get('authorization'), 'pat-only-token');
      assert.equal(headers.get('cookie'), null);
    } else {
      assert.equal(headers.get('authorization'), null);
      assert.equal(headers.get('cookie'), 'session=cookie-only');
    }
  }
  const mismatch = createNewApiClient({ fetchImpl: async () => jsonResponse({ success: true, data: { id: 43, quota: 0, used_quota: 0 } }) });
  await assert.rejects(mismatch.balance(agent({ userId: '42' })), error => error.code === 'identity');
  const malformed = createNewApiClient({ fetchImpl: async () => jsonResponse({ success: true, data: { id: 42, quota: 0, used_quota: 0, request_count: '1' } }) });
  await assert.rejects(malformed.balance(agent({ userId: '42' })), error => error.code === 'response');
});

test('agentrouter secrets survive blank edits but clear on identity changes and explicit clear', async t => {
  const { manager, path } = await fixture(t, { fetchImpl: async () => jsonResponse({ success: true, data: { id: 42 } }) });
  let saved = await manager.save(agent({ cookie: 'session=existing' }));
  assert.deepEqual(saved.secrets, { accessToken: true, cookie: true, password: true });
  saved = await manager.save({ ...saved, password: '' });
  assert.equal(saved.secrets.password, true);
  let disk = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(disk.accounts[0].password, PASSWORD);

  saved = await manager.save({ ...saved, password: '' }, ['password']);
  assert.equal(saved.secrets.password, false);
  disk = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(disk.accounts[0].password, '');
  assert.equal(disk.accounts[0].cookie, 'session=existing');

  saved = await manager.save({ ...saved, username: 'bob' });
  assert.deepEqual(saved.secrets, { accessToken: false, cookie: false, password: false });
  disk = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(disk.accounts[0].password, '');
  assert.equal(disk.accounts[0].cookie, '');
  assert.equal(disk.accounts[0].accessToken, '');
});

test('agentrouter repeated manual checkin reports already without rewriting the first success', async t => {
  let loginCalls = 0;
  const { manager } = await fixture(t, { fetchImpl: async url => {
    if (String(url).endsWith('/api/user/login')) loginCalls++;
    return jsonResponse({ success: true, data: { id: 42, checked_in: true } }, { cookies: ['session=first'] });
  } });
  const saved = await manager.save(agent());
  const first = await manager.checkin(saved.id);
  assert.equal(first.checkin.state, 'success');
  const repeated = await manager.checkin(saved.id);
  assert.equal(repeated.checkin.state, 'already');
  assert.equal(loginCalls, 1);
  const stored = await manager.get(saved.id);
  assert.equal(stored.checkin.state, 'success');
  assert.equal(stored.secrets.cookie, true);
});

test('newapi automatic checkin after a manual success returns already without another client call', async t => {
  let checkins = 0;
  const { manager } = await fixture(t, { client: {
    authoritativeCheckinDay: true,
    balance: async () => ({ at: instant, quota: 100, usedQuota: 0, requestCount: 0 }),
    checkin: async () => { checkins++; return { state: 'success', date: '2026-11-12', rewardQuota: 10 }; },
  } });
  const saved = await manager.save({ name: 'New API', siteUrl: 'https://newapi.example.invalid', userId: '7',
    accessToken: 'pat-only-token', authMode: 'token', quotaPerUnit: 1, unit: 'USD', enabled: true, checkinEnabled: true,
    schedule: { enabled: true, time: '09:30', timeZone: 'Asia/Shanghai' } });
  const first = await manager.checkin(saved.id);
  assert.equal(first.checkin.state, 'success');
  const automatic = await manager.checkin(saved.id, { expectedRevision: saved.revision });
  assert.equal(automatic.checkin.state, 'already');
  assert.equal(automatic.checkin.rewardQuota, 10);
  assert.equal(checkins, 1);
  assert.equal((await manager.get(saved.id)).checkin.state, 'success');
});

test('agentrouter login session upgrades a password-only token account to cookie and refreshes once', async t => {
  let loginCalls = 0; let selfCalls = 0;
  const { manager } = await fixture(t, { fetchImpl: async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/api/user/login')) {
      loginCalls++;
      return jsonResponse({ success: true, data: { id: 42, checked_in: true } }, { cookies: ['session=auto-cookie'] });
    }
    selfCalls++;
    const headers = new Headers(init.headers);
    assert.equal(headers.get('authorization'), null);
    assert.equal(headers.get('cookie'), 'session=auto-cookie');
    assert.equal(headers.get('new-api-user'), '42');
    return jsonResponse({ success: true, data: { id: 42, quota: 500000, used_quota: 100000 } });
  } });
  const saved = await manager.save(agent({ authMode: 'token', accessToken: '', cookie: '' }));
  const result = await manager.checkin(saved.id);
  assert.equal(loginCalls, 1);
  assert.equal(selfCalls, 1);
  assert.equal(result.authMode, 'cookie');
  assert.equal(result.secrets.cookie, true);
  assert.equal(result.secrets.accessToken, false);
  assert.equal(result.snapshot.quota, 500000);
  assert.equal(result.snapshot.usedQuota, 100000);
});

test('agentrouter login keeps an existing PAT instead of downgrading to cookie', async t => {
  let loginCalls = 0;
  const { manager } = await fixture(t, { fetchImpl: async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/api/user/login')) {
      loginCalls++;
      return jsonResponse({ success: true, data: { id: 42, checked_in: true } }, { cookies: ['session=stored-only'] });
    }
    const headers = new Headers(init.headers);
    assert.equal(headers.get('authorization'), 'pat-only-token');
    assert.equal(headers.get('cookie'), null);
    return jsonResponse({ success: true, data: { id: 42, quota: 1, used_quota: 0 } });
  } });
  const saved = await manager.save(agent({ authMode: 'token', accessToken: 'pat-only-token' }));
  const result = await manager.checkin(saved.id);
  assert.equal(loginCalls, 1);
  assert.equal(result.authMode, 'token');
  assert.equal(result.secrets.accessToken, true);
  assert.equal(result.secrets.cookie, true);
});

test('agentrouter login response is discarded after a concurrent revision change', async t => {
  const started = deferred(); const release = deferred();
  const { manager, path } = await fixture(t, { fetchImpl: async url => {
    if (!new URL(url).pathname.endsWith('/api/user/login')) return jsonResponse({ success: true, data: { id: 42, quota: 1, used_quota: 0 } });
    started.resolve();
    await release.promise;
    return jsonResponse({ success: true, data: { id: 42, checked_in: true } }, { cookies: ['session=stale-login'] });
  } });
  const saved = await manager.save(agent());
  const pending = manager.checkin(saved.id);
  await started.promise;
  await manager.save({ ...saved, name: 'renamed' });
  release.resolve();
  const result = await pending;
  assert.equal(result.name, 'renamed');
  assert.equal(result.userId, '');
  assert.equal(result.checkin.state, 'unknown');
  assert.equal(result.secrets.cookie, false);
  const disk = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(disk.accounts[0].userId, '');
  assert.equal(disk.accounts[0].cookie, '');
});

test('blank-id agentrouter accounts on the same site are isolated by username', async t => {
  let loginCalls = 0;
  const { manager } = await fixture(t, { fetchImpl: async url => {
    const path = new URL(url).pathname;
    if (path.endsWith('/api/user/login')) {
      loginCalls++;
      return jsonResponse({ success: true, data: { id: 42, checked_in: true } }, { cookies: ['session=alice'] });
    }
    return jsonResponse({ success: true, data: { id: 42, quota: 1, used_quota: 0 } });
  } });
  const alice = await manager.save(agent({ name: 'Alice' }));
  const bob = await manager.save(agent({ name: 'Bob', username: 'bob', password: 'bob-password' }));
  const result = await manager.checkin(alice.id);
  assert.equal(result.userId, '42');
  assert.equal(loginCalls, 1);
  const untouched = await manager.get(bob.id);
  assert.equal(untouched.userId, '');
  assert.equal(untouched.secrets.cookie, false);
  assert.equal(untouched.secrets.password, true);
  assert.equal(untouched.checkin.state, 'unknown');
});

test('agentrouter automatic checkin skips same local schedule day across UTC day changes', async t => {
  let current = Date.parse('2026-11-12T16:30:10Z');
  let loginCalls = 0;
  const { manager } = await fixture(t, {
    now: () => new Date(current),
    fetchImpl: async url => {
      if (String(url).endsWith('/api/user/login')) loginCalls++;
      return jsonResponse({ success: true, data: { id: 42, checked_in: true } }, { cookies: ['session=auto'] });
    },
  });
  const saved = await manager.save(agent({ schedule: { enabled: true, time: '09:30', timeZone: 'Asia/Shanghai' } }));
  const manual = await manager.checkin(saved.id);
  assert.equal(manual.checkin.state, 'success');
  assert.equal(manual.checkin.lastAttemptAt, '2026-11-12T16:30:10.000Z');
  assert.equal(loginCalls, 1);

  // Same Asia/Shanghai day (2026-11-13 09:30) but a different UTC day: automatic retry must be skipped.
  current = Date.parse('2026-11-13T01:30:10Z');
  const automatic = await manager.checkin(saved.id, { expectedRevision: manual.revision });
  assert.equal(automatic.checkin.state, 'already');
  assert.equal(loginCalls, 1);

  // The next Asia/Shanghai day is a new local date, so the authorized automatic attempt may run.
  current = Date.parse('2026-11-14T01:30:10Z');
  const next = await manager.checkin(saved.id, { expectedRevision: manual.revision });
  assert.equal(next.checkin.state, 'success');
  assert.equal(loginCalls, 2);
});