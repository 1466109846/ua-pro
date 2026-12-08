import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createAccountManager } from '../src/accounts.mjs';
import { accountCapabilities } from '../src/account-client.mjs';
import { accountCheckin, accountUsage } from '../src/account-usage.mjs';
import { createCheckinScheduler } from '../src/scheduler.mjs';
import { startSetupServer } from '../src/setup-server.mjs';
import { createUAStore } from '../src/ua-store.mjs';
import { createUAService } from '../src/ua-service.mjs';
import { tempDir } from './scratch.mjs';

const instant = '2026-12-08T01:00:10.000Z';
const config = (extra = {}) => ({ name: 'Sub2API account', siteType: 'sub2api', siteUrl: 'https://sub.example.invalid/base',
  sub2apiTemplate: 'panel', username: 'alice@example.invalid', accessToken: 'fixture-web-access', refreshToken: 'fixture-refresh', ...extra });
const json = (data, status = 200) => Response.json(data, { status });
const due = { enabled: true, time: '09:00', timeZone: 'Asia/Shanghai' };
function fixture(t, fetchImpl, client) {
  const root = tempDir(t, 'sub2api-accounts');
  const path = join(root, 'accounts.json');
  const options = { path, fetchImpl, client, now: () => new Date(instant) };
  return { root, path, manager: createAccountManager(options), reload: () => createAccountManager(options) };
}
const diskAccount = async (path, id) => JSON.parse(await readFile(path, 'utf8')).accounts.find(account => account.id === id);
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

function assertMasked(value, secrets = ['fixture-web-access', 'fixture-refresh', 'fixture-rotated-access', 'fixture-rotated-refresh']) {
  for (const secret of secrets) assert.ok(!JSON.stringify(value).includes(secret), `must mask ${secret}`);
}

test('Sub2API credentials persist across blank edits, clear explicitly, and never reach public responses', async t => {
  let calls = 0;
  const f = fixture(t, async () => { calls++; throw new Error('unexpected network'); });
  const first = await f.manager.save(config());
  assert.equal(first.siteType, 'sub2api');
  assert.equal(first.accessToken, '');
  assert.equal(first.refreshToken, '');
  assert.deepEqual(first.secrets, { accessToken: true, cookie: false, refreshToken: true });
  const edited = await f.manager.save({ ...first, name: 'Renamed' });
  assert.equal((await diskAccount(f.path, first.id)).refreshToken, 'fixture-refresh');
  assert.equal((await diskAccount(f.path, first.id)).accessToken, 'fixture-web-access');
  assertMasked(await f.reload().list());
  const cleared = await f.manager.save(edited, ['refreshToken']);
  assert.equal(cleared.secrets.refreshToken, false);
  assert.equal(cleared.secrets.accessToken, true);
  assert.equal((await diskAccount(f.path, first.id)).refreshToken, '');
  const noAccess = await f.manager.save(cleared, ['accessToken']);
  assert.equal(noAccess.secrets.accessToken, false);
  const result = await f.manager.checkin(first.id);
  assert.equal(result.checkin.state, 'error');
  assert.match(result.checkin.message, /Web Token/);
  assert.equal(calls, 0);
});

test('changing Sub2API site or account identifier never retains another identity credentials', async t => {
  const f = fixture(t, async () => { throw new Error('unexpected network'); });
  for (const change of [{ username: 'bob@example.invalid' }, { siteUrl: 'https://other.example.invalid' },
    { siteType: 'newapi', userId: '7', authMode: 'token' }]) {
    const first = await f.manager.save(config());
    const updated = await f.manager.save({ ...first, ...change });
    assert.equal(updated.secrets.accessToken, false);
    if (updated.siteType === 'sub2api') assert.equal(updated.secrets.refreshToken, false);
    else assert.equal('refreshToken' in updated, false);
  }
});

test('changing only the Sub2API variant keeps site credentials and clears the old template result', async t => {
  const f = fixture(t, undefined, { checkin: async () => ({ state: 'success' }) });
  const first = await f.manager.save(config());
  const checked = await f.manager.checkin(first.id);
  const updated = await f.manager.save({ ...checked, sub2apiTemplate: 'custom' });
  assert.equal(updated.checkin.state, 'unknown');
  assert.equal(updated.secrets.accessToken, true);
  assert.equal(updated.secrets.refreshToken, true);
  assert.equal((await diskAccount(f.path, first.id)).accessToken, 'fixture-web-access');
});

for (const [template, statusPath, claimPath, status, reward] of [
  ['panel', '/api/v1/user/checkin', '/api/v1/user/checkin', { enabled: true, claimed_today: false }, { amount: 0.25 }],
  ['custom', '/api/checkin/status', '/api/checkin', { enabled: true, checked_in: false, can_checkin: true }, { amount: 0.125 }],
  ['redeem', '/api/v1/redeem/checkin?month=2026-12&page=1&page_size=1', '/api/v1/redeem/checkin', { enabled: true, checked_in: false }, { reward: 1.234567 }],
]) {
  test(`Sub2API ${template} keeps its fractional reward and refreshes the independent balance endpoint`, async t => {
    const calls = [];
    const f = fixture(t, async (url, init) => {
      calls.push({ url, ...init });
      if (url.endsWith('/api/v1/user/profile')) return json({ data: { balance: '-1.250001' } });
      return json({ code: 0, data: init.method === 'GET' ? status : reward });
    });
    const saved = await f.manager.save(config({ sub2apiTemplate: template }));
    assert.equal(calls.length, 0);
    const result = await f.manager.checkin(saved.id);
    assert.equal(result.checkin.state, 'success');
    assert.equal(result.checkin.reward, reward.amount ?? reward.reward);
    assert.deepEqual(accountCapabilities(result), { balance: true, calendar: false });
    assert.equal(result.snapshot.remaining, -1.250001);
    assert.equal(result.snapshot.quota, -1250001);
    assert.equal(result.snapshot.usedQuota, null);
    assert.equal(result.snapshot.requestCount, null);
    assert.equal(result.status.error, null);
    assert.equal(accountCheckin(result).outcome, 'claimed');
    assert.equal(accountCheckin(result).credit, reward.amount ?? reward.reward);
    assert.equal(accountUsage(result).plan, 'Sub2API');
    assert.deepEqual(calls.map(c => [c.method, c.url]), [
      ['GET', `${saved.siteUrl}${statusPath}`], ['POST', `${saved.siteUrl}${claimPath}`],
      ['GET', `${saved.siteUrl}/api/v1/user/profile`],
    ]);
    for (const call of calls) {
      const headers = new Headers(call.headers);
      assert.equal(headers.get('new-api-user'), null);
      assert.equal(headers.get('cookie'), null);
      assert.equal(headers.get('authorization'), 'Bearer fixture-web-access');
    }
    await f.manager.refresh(saved.id);
    await f.manager.refreshAll();
    assert.deepEqual(calls.slice(3).map(c => [c.method, c.url]), Array(2).fill(['GET', `${saved.siteUrl}/api/v1/user/profile`]));
    assertMasked(result);
  });
}

test('Sub2API totals count a wallet once across templates and paths, and sum only known usage', async t => {
  let quota = -200000; let usedQuota = 0;
  const f = fixture(t, undefined, { balance: async account => account.siteType === 'sub2api'
    ? { quota, usedQuota: null, requestCount: null } : { quota: 1000000, usedQuota, requestCount: 2 } });
  const sub = await f.manager.save(config({ unit: 'USD' }));
  await f.manager.save(config({ unit: 'USD', sub2apiTemplate: 'custom', sub2apiBalancePath: '/api/v1/auth/me' }));
  let group = (await f.manager.list()).totals.USD;
  assert.equal(group.remaining, null);
  assert.equal(group.used, null);
  await f.manager.refresh(sub.id);
  quota = 0;
  const zero = await f.manager.refresh(sub.id);
  assert.equal(zero.snapshot.remaining, 0);
  assert.equal(zero.snapshot.deltaBalance, 0.2);
  for (const row of zero.history) {
    for (const key of ['used', 'usedQuota', 'requestCount', 'deltaUsed', 'deltaRequests']) assert.equal(row[key], null);
    assert.equal(row.reset, false);
  }
  group = (await f.reload().list()).totals.USD;
  assert.deepEqual(group, { remaining: 0, used: null, deltaBalance: 0.2, deltaUsed: null, accountCount: 1, configuredCount: 2, availableCount: 1, staleCount: 0 });
  const legacy = await f.manager.save({ name: 'Balance account', siteUrl: config().siteUrl, userId: '7', accessToken: 'fixture-newapi' });
  await f.manager.refresh(legacy.id);
  assert.equal((await f.manager.list()).totals.USD.used, 0);
  usedQuota = 500000;
  await f.manager.refresh(legacy.id);
  group = (await f.manager.list()).totals.USD;
  assert.equal(group.accountCount, 2);
  assert.equal(group.remaining, 2);
  assert.equal(group.used, 1);
  assert.equal(group.deltaUsed, 1);
});

test('changing the balance endpoint clears only its old snapshots, not the login or check-in', async t => {
  const paths = [];
  const f = fixture(t, undefined, { checkin: async () => ({ state: 'success' }), balance: async account => {
    paths.push(account.sub2apiBalancePath); return { quota: 4, usedQuota: null, requestCount: null };
  } });
  const saved = await f.manager.save(config());
  const checked = await f.manager.checkin(saved.id);
  assert.equal(checked.snapshot?.quota, 4);
  const changed = await f.manager.save({ ...checked, sub2apiBalancePath: '/api/v1/users/profile' });
  assert.equal(changed.snapshot, null);
  assert.deepEqual(changed.history, []);
  assert.equal(changed.checkin.state, 'success');
  assert.equal(changed.secrets.refreshToken, true);
  await f.reload().refresh(changed.id);
  assert.deepEqual(paths, ['auto', '/api/v1/users/profile']);
});

const rotated = { accessToken: 'fixture-rotated-access', refreshToken: 'fixture-rotated-refresh' };
for (const fails of [false, true]) {
  test(`balance renewal preserves rotated tokens for matching logins after ${fails ? 'a failed read' : 'success'}`, async t => {
    let expired = false;
    const f = fixture(t, async (url, init) => {
      if (url.endsWith('/api/v1/auth/refresh')) return json({ data: { access_token: rotated.accessToken, refresh_token: rotated.refreshToken } });
      if (!expired) return json({ data: { balance: 3 } });
      if (new Headers(init.headers).get('authorization') === 'Bearer fixture-web-access') return json({}, 401);
      return fails ? json({}, 503) : json({ data: { balance: 7 } });
    });
    const first = await f.manager.save(config());
    const alias = await f.manager.save(config({ name: 'Alias', sub2apiTemplate: 'redeem', checkinEnabled: false }));
    const other = await f.manager.save(config({ refreshToken: 'fixture-different-refresh' }));
    await f.manager.refresh(first.id);
    expired = true;
    const result = await f.reload().refresh(first.id);
    assert.equal(result.snapshot?.remaining, fails ? 3 : 7);
    assert.equal(result.history.length, fails ? 1 : 2);
    assert.equal(result.status.stale, fails);
    assertMasked(result);
    for (const account of [first, alias]) {
      const disk = await diskAccount(f.path, account.id);
      assert.equal(disk.accessToken, rotated.accessToken);
      assert.equal(disk.refreshToken, rotated.refreshToken);
      await assert.rejects(f.manager.save({ ...account, name: 'stale editor' }), { status: 409 });
    }
    assert.equal((await diskAccount(f.path, other.id)).refreshToken, 'fixture-different-refresh');
    assert.equal((await f.manager.get(alias.id)).snapshot, null);
    assertMasked(await f.manager.list());
  });
}

for (const firstOp of ['refresh', 'checkin']) {
  test(`${firstOp} and a concurrent operation on a template alias use the rotating token only once`, async t => {
    const started = deferred(); const release = deferred();
    const calls = [];
    const reply = async (account, operation, result) => {
      calls.push([operation, account.refreshToken]);
      if (calls.length === 1) { started.resolve(); await release.promise; return { ...result, credentials: rotated }; }
      return result;
    };
    const f = fixture(t, undefined, {
      balance: account => reply(account, 'refresh', { quota: 1, usedQuota: null, requestCount: null }),
      checkin: account => reply(account, 'checkin', { state: 'success' }),
    });
    const first = await f.manager.save(config());
    const alias = await f.manager.save(config({ sub2apiTemplate: 'redeem' }));
    const nextOp = firstOp === 'refresh' ? 'checkin' : 'refresh';
    const a = f.manager[firstOp](first.id);
    try {
      await Promise.race([started.promise, a.then(() => { throw new Error('the first operation never used the client'); })]);
      const otherManager = f.reload();
      const b = otherManager[nextOp](alias.id);
      await otherManager.get(alias.id);
      release.resolve();
      const [, result] = await Promise.all([a, b]);
      assert.equal(result.snapshot?.quota, 1);
      assert.equal(calls.filter(([, token]) => token === 'fixture-refresh').length, 1);
      assert.ok(calls.some(([operation, token]) => operation === nextOp && token === rotated.refreshToken));
    } finally { release.resolve(); }
  });
}

test('an edit during a balance refresh cannot undo the edit or replace the new identity credentials', async t => {
  const started = deferred(); const release = deferred();
  const f = fixture(t, undefined, { balance: async () => {
    started.resolve(); await release.promise;
    return { quota: 1, usedQuota: null, requestCount: null, credentials: rotated };
  } });
  const first = await f.manager.save(config());
  const pending = f.manager.refresh(first.id);
  try {
    await Promise.race([started.promise, pending.then(() => { throw new Error('balance client not invoked'); })]);
    const edited = await f.reload().save({ ...first, username: 'replacement@example.invalid', accessToken: 'fixture-new-access' });
    release.resolve();
    const result = await pending;
    assert.equal(result.revision, edited.revision);
    assert.equal(result.snapshot, null);
    assert.equal(result.status.lastAttemptAt, null);
    assert.equal((await diskAccount(f.path, first.id)).accessToken, 'fixture-new-access');
    assert.equal((await diskAccount(f.path, first.id)).refreshToken, '');
  } finally { release.resolve(); }
});

test('Sub2API repeats use the recorded check-in day and a replacement token clears the attempt', async t => {
  let claimed = false; let posts = 0; let gets = 0;
  const f = fixture(t, async (url, init) => {
    if (url.endsWith('/api/v1/user/profile')) return json({ data: { balance: 0 } });
    if (init.method === 'GET') { gets++; return json({ data: { claimed_today: claimed } }); }
    posts++; claimed = true;
    return json({ data: { amount: 0.5 } });
  });
  const saved = await f.manager.save(config());
  await f.manager.checkin(saved.id);
  const result = await f.reload().checkin(saved.id);
  assert.equal(result.checkin.state, 'already');
  assert.equal(posts, 1);
  assert.equal(gets, 1);
  const edited = await f.manager.save({ ...result, accessToken: 'fixture-new-access' });
  assert.equal(edited.checkin.state, 'unknown');
  assert.equal(edited.checkin.lastAttemptAt, null);
});

for (const failedClaim of [false, true]) {
  test(`rotated Sub2API tokens persist for matching aliases after ${failedClaim ? 'an uncertain claim' : 'success'}`, async t => {
    const calls = [];
    const f = fixture(t, async (url, init) => {
      calls.push({ url, ...init });
      if (url.endsWith('/api/v1/auth/refresh')) return json({ data: { access_token: 'fixture-rotated-access', refresh_token: 'fixture-rotated-refresh' } });
      const headers = new Headers(init.headers);
      if (init.method === 'GET') return headers.get('authorization') === 'Bearer fixture-web-access'
        ? json({ message: 'expired' }, 401) : json({ data: { claimed_today: false } });
      if (failedClaim) throw new Error('fixture disconnect after submission');
      return json({ data: { amount: 0.5 } });
    });
    const first = await f.manager.save(config({ schedule: due }));
    const alias = await f.manager.save(config({ name: 'Alias' }));
    const result = await f.manager.checkin(first.id);
    assert.equal(result.checkin.state, failedClaim ? 'unknown' : 'success');
    assert.notEqual(result.revision, first.revision);
    for (const id of [first.id, alias.id]) {
      const disk = await diskAccount(f.path, id);
      assert.equal(disk.accessToken, 'fixture-rotated-access');
      assert.equal(disk.refreshToken, 'fixture-rotated-refresh');
    }
    assertMasked(await f.manager.list());
    await assert.rejects(f.manager.save({ ...first, name: 'stale editor' }), { status: 409 });
    const before = calls.length;
    await f.manager.checkin(first.id, { expectedRevision: result.revision });
    assert.equal(calls.length, before, 'automatic task does not retry a same-day manual attempt');
    assert.equal(calls.filter(call => call.method === 'POST' && !call.url.endsWith('/refresh')).length, 1);
  });
}

test('Sub2API same-identity aliases join one in-flight check-in while another username remains isolated', async t => {
  const started = deferred(); const release = deferred();
  t.after(() => release.resolve());
  let posts = 0;
  const f = fixture(t, async (url, init) => {
    if (init.method === 'GET') { started.resolve(); await release.promise; return json({ data: { claimed_today: false } }); }
    posts++; return json({ data: { amount: 1 } });
  });
  const first = await f.manager.save(config());
  const alias = await f.manager.save(config({ name: 'Alias' }));
  const other = await f.manager.save(config({ username: 'bob@example.invalid', accessToken: 'fixture-bob' }));
  const a = f.manager.checkin(first.id);
  await started.promise;
  const b = f.manager.checkin(alias.id);
  await f.manager.get(alias.id);
  release.resolve();
  const results = await Promise.all([a, b]);
  assert.deepEqual(results.map(result => result.checkin.state), ['success', 'success']);
  assert.equal(posts, 1);
  assert.equal((await f.manager.get(other.id)).checkin.state, 'unknown');
  await f.manager.checkin(other.id);
  assert.equal(posts, 2);
});

test('a concurrent account edit prevents a stale Sub2API response from replacing credentials or status', async t => {
  const started = deferred(); const release = deferred();
  t.after(() => release.resolve());
  const f = fixture(t, undefined, { checkin: async () => {
    started.resolve(); await release.promise;
    return { state: 'success', credentials: { accessToken: 'fixture-rotated-access', refreshToken: 'fixture-rotated-refresh' } };
  } });
  const saved = await f.manager.save(config());
  const pending = f.manager.checkin(saved.id);
  await started.promise;
  const edited = await f.manager.save({ ...saved, accessToken: 'fixture-new-access' });
  release.resolve();
  const result = await pending;
  assert.equal(result.revision, edited.revision);
  assert.equal(result.checkin.state, 'unknown');
  assert.equal((await diskAccount(f.path, saved.id)).accessToken, 'fixture-new-access');
});

test('Sub2API and AgentRouter scheduled claims at one site stay independent after restart', async t => {
  const checked = [];
  const f = fixture(t, undefined, {
    checkin: async account => { checked.push(account.siteType); return { state: 'success' }; },
    balance: async () => ({ quota: 1, usedQuota: 0, requestCount: 0 }),
  });
  await f.manager.save(config({ schedule: due }));
  await f.manager.save({ name: 'Other template', siteType: 'agentrouter', siteUrl: config().siteUrl,
    username: config().username, password: 'fixture-login', schedule: due });
  const options = { accountManager: f.manager, stateDirectory: join(f.root, 'claims'), now: () => Date.parse(instant) };
  const scheduler = createCheckinScheduler(options);
  assert.equal((await scheduler.tick()).attempted.length, 2);
  assert.deepEqual(checked.sort(), ['agentrouter', 'sub2api']);
  assert.equal((await createCheckinScheduler({ ...options, accountManager: f.reload() }).tick()).attempted.length, 0);
});

test('HTTP Sub2API saves confirm refresh-token replacement and clearing without echoing it', async t => {
  const f = fixture(t, async () => { throw new Error('unexpected network'); });
  const server = await startSetupServer({ store: {}, accountManager: f.manager, finishOnSave: false });
  t.after(() => server.close());
  const post = body => fetch(new URL('api/accounts/save', server.url), {
    method: 'POST', headers: { Origin: server.origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const saved = await post({ account: config() });
  assert.equal(saved.status, 200);
  const result = await saved.json();
  assert.equal(result.secretChanges.refreshToken, 'replaced');
  assert.equal(result.account.secrets.refreshToken, true);
  assertMasked(result);
  const cleared = await post({ account: result.account, clearSecrets: ['refreshToken'] });
  assert.equal(cleared.status, 200);
  const data = await cleared.json();
  assert.equal(data.secretChanges.refreshToken, 'cleared');
  assert.equal(data.account.secrets.refreshToken, false);
  assert.equal(data.account.secrets.accessToken, true);
});

test('inline Sub2API creation preserves the independent template and never touches model credentials', async t => {
  const f = fixture(t, async () => { throw new Error('unexpected network'); });
  const store = createUAStore(join(f.root, 'ua-pro.json'));
  await store.initialize();
  const service = createUAService({ store, accountManager: f.manager });
  const before = await store.snapshot({ secrets: true });
  const baseURL = `${config().siteUrl}/v1`;
  const result = await service.execute('connection-accounts/save', { baseURL,
    account: config({ sub2apiTemplate: 'redeem', sub2apiBalancePath: '/api/v1/auth/me', sub2apiLoginUrl: 'https://login.example.invalid/login' }) });
  assert.equal(result.account.siteType, 'sub2api');
  assert.equal(result.account.sub2apiTemplate, 'redeem');
  assert.equal(result.account.sub2apiBalancePath, '/api/v1/auth/me');
  assert.equal(result.account.userId, '');
  assert.equal(result.account.secrets.refreshToken, true);
  assertMasked(result);
  assert.deepEqual(await store.snapshot({ secrets: true }), before);
  await assert.rejects(service.execute('connection-accounts/save', { baseURL, account: config({ accessToken: '' }) }),
    error => Boolean(error.fields?.accessToken));
  await assert.rejects(service.execute('connection-accounts/save', { baseURL, account: config({ siteUrl: 'https://other.example.invalid' }) }),
    error => Boolean(error.fields?.siteUrl));
});
