import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createAccountManager } from '../src/accounts.mjs';
import { startSetupServer } from '../src/setup-server.mjs';
import { tempDir } from './scratch.mjs';

const instant = '2026-12-07T02:30:10.000Z';
const account = (extra = {}) => ({
  name: 'Password backend fixture', siteType: 'agentrouter', siteUrl: 'https://password-backend.example.invalid',
  userId: '42', username: 'fixture-user', password: 'fixture-old-password', authMode: 'cookie', cookie: 'session=fixture-old',
  ...extra,
});
const json = (data, cookie) => Response.json(data, cookie ? { headers: { 'set-cookie': `${cookie}; Path=/; HttpOnly` } } : {});
const balance = () => json({ success: true, data: { id: 42, quota: 500000, used_quota: 0, request_count: 0 } });
const managerFor = (t, fetchImpl) => createAccountManager({
  path: join(tempDir(t, 'password-backend'), 'accounts.json'), fetchImpl, now: () => new Date(instant),
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('a changed password cannot join an older in-flight login and an ambiguous POST is never replayed', async t => {
  const started = deferred();
  const release = deferred();
  t.after(() => release.resolve());
  const passwords = [];
  const manager = managerFor(t, async (url, init) => {
    if (new URL(url).pathname !== '/api/user/login') return balance();
    const { password } = JSON.parse(init.body);
    passwords.push(password);
    if (password === 'fixture-old-password') {
      started.resolve();
      await release.promise;
      throw new Error('synthetic disconnect after POST');
    }
    return json({ success: true, data: { id: 42, checked_in: true } }, 'session=fixture-new');
  });
  const saved = await manager.save(account());
  const first = manager.checkin(saved.id);
  await started.promise;
  const updated = await manager.save({ ...saved, password: 'fixture-new-password' });
  const second = manager.checkin(saved.id).then(() => null, error => error);
  await manager.get(saved.id); // The second selection has passed through the transaction queue.
  release.resolve();
  await first;
  const conflict = await second;
  assert.equal(conflict?.status, 409);
  assert.match(conflict.message, /手动/);
  assert.deepEqual(passwords, ['fixture-old-password']);
  assert.equal((await manager.get(saved.id)).revision, updated.revision);
  assert.equal((await manager.get(saved.id)).checkin.state, 'unknown');
  assert.equal((await manager.checkin(saved.id)).checkin.state, 'success');
  assert.deepEqual(passwords, ['fixture-old-password', 'fixture-new-password']);
});

test('a failed old-password alias cannot write failure or block the new-password alias scheduled attempt', async t => {
  const passwords = [];
  const manager = managerFor(t, async (url, init) => {
    if (new URL(url).pathname !== '/api/user/login') return balance();
    const { password } = JSON.parse(init.body);
    passwords.push(password);
    return password === 'fixture-old-password'
      ? json({ success: false, message: '用户名或密码错误' })
      : json({ success: true, data: { id: 42, checked_in: true } }, 'session=fixture-new');
  });
  const oldAlias = await manager.save(account());
  const newAlias = await manager.save(account({ password: 'fixture-new-password',
    schedule: { enabled: true, time: '10:30', timeZone: 'Asia/Shanghai' } }));
  assert.equal((await manager.checkin(oldAlias.id)).checkin.state, 'error');
  const untouched = await manager.get(newAlias.id);
  assert.equal(untouched.checkin.state, 'unknown');
  assert.equal(untouched.checkin.lastAttemptAt, null);
  const checked = await manager.checkin(newAlias.id, { expectedRevision: newAlias.revision });
  assert.equal(checked.checkin.state, 'success');
  assert.deepEqual(passwords, ['fixture-old-password', 'fixture-new-password']);
});

test('a successful alias cannot replace another password session or short-circuit its sign-in', async t => {
  const passwords = [];
  const balanceCookies = [];
  const manager = managerFor(t, async (url, init) => {
    if (new URL(url).pathname !== '/api/user/login') {
      balanceCookies.push(new Headers(init.headers).get('cookie'));
      return balance();
    }
    const { password } = JSON.parse(init.body);
    passwords.push(password);
    return json({ success: true, data: { id: 42, checked_in: true } }, `session=from-${password}`);
  });
  const oldAlias = await manager.save(account());
  const newAlias = await manager.save(account({ password: 'fixture-new-password', cookie: 'session=fixture-other' }));
  await manager.checkin(oldAlias.id);
  assert.equal((await manager.get(newAlias.id)).checkin.state, 'unknown');
  await manager.refresh(newAlias.id);
  assert.equal(balanceCookies.at(-1), 'session=fixture-other');
  assert.equal((await manager.checkin(newAlias.id)).checkin.state, 'success');
  assert.deepEqual(passwords, ['fixture-old-password', 'fixture-new-password']);
});

test('aliases with the same actual password still join one POST despite different balance credentials', async t => {
  const started = deferred();
  const release = deferred();
  t.after(() => release.resolve());
  let posts = 0;
  const manager = managerFor(t, async (url) => {
    if (new URL(url).pathname !== '/api/user/login') return balance();
    posts++;
    started.resolve();
    await release.promise;
    return json({ success: true, data: { id: 42, checked_in: true } }, 'session=fixture-shared');
  });
  const first = await manager.save(account());
  const alias = await manager.save(account({ authMode: 'token', accessToken: 'fixture-panel-token', cookie: '' }));
  const one = manager.checkin(first.id);
  await started.promise;
  const two = manager.checkin(alias.id);
  await manager.get(alias.id);
  release.resolve();
  const results = await Promise.all([one, two]);
  assert.equal(posts, 1);
  assert.deepEqual(results.map(result => result.checkin.state), ['success', 'success']);
  assert.equal((await manager.get(alias.id)).authMode, 'token');
});

test('batch sign-in skips every conflicting-credential alias and still processes another identity', async t => {
  const loginSites = [];
  const manager = managerFor(t, async (url) => {
    if (new URL(url).pathname !== '/api/user/login') return balance();
    loginSites.push(new URL(url).hostname);
    return json({ success: true, data: { id: 42, checked_in: true } }, 'session=fixture-new');
  });
  const oldAlias = await manager.save(account());
  const newAlias = await manager.save(account({ password: 'fixture-new-password' }));
  const other = await manager.save(account({ siteUrl: 'https://separate-password.example.invalid' }));
  const result = await manager.checkinAll();
  assert.deepEqual(result.errors?.map(error => error.id).sort(), [oldAlias.id, newAlias.id].sort());
  for (const error of result.errors) assert.match(error.message, /单独选择账号签到或统一凭据/);
  assert.deepEqual(loginSites, ['separate-password.example.invalid']);
  assert.equal((await manager.get(oldAlias.id)).checkin.state, 'unknown');
  assert.equal((await manager.get(newAlias.id)).checkin.state, 'unknown');
  assert.equal((await manager.get(other.id)).checkin.state, 'success');
});

test('a batch rechecks alias credentials after waiting for another identity', async t => {
  const started = deferred();
  const release = deferred();
  t.after(() => release.resolve());
  const loginSites = [];
  const manager = managerFor(t, async (url) => {
    const site = new URL(url);
    if (site.pathname !== '/api/user/login') return balance();
    loginSites.push(site.hostname);
    if (site.hostname === 'first-password.example.invalid') {
      started.resolve();
      await release.promise;
    }
    return json({ success: true, data: { id: 42, checked_in: true } }, 'session=fixture-new');
  });
  await manager.save(account({ siteUrl: 'https://first-password.example.invalid' }));
  const oldAlias = await manager.save(account());
  const editedAlias = await manager.save(account());
  const batch = manager.checkinAll();
  await started.promise;
  await manager.save({ ...editedAlias, password: 'fixture-new-password' });
  release.resolve();
  const result = await batch;
  assert.deepEqual(loginSites, ['first-password.example.invalid']);
  assert.deepEqual(result.errors?.map(error => error.id).sort(), [oldAlias.id, editedAlias.id].sort());
  assert.equal((await manager.get(editedAlias.id)).checkin.state, 'unknown');
});

test('revision checks serialize competing edits while callers without a revision remain compatible', async t => {
  const passwords = [];
  const manager = managerFor(t, async (url, init) => {
    if (new URL(url).pathname !== '/api/user/login') return balance();
    passwords.push(JSON.parse(init.body).password);
    return json({ success: true, data: { id: 42, checked_in: true } }, 'session=fixture-new');
  });
  const saved = await manager.save(account());
  const results = await Promise.allSettled([
    manager.save({ ...saved, name: 'first', password: 'fixture-first-password' }),
    manager.save({ ...saved, name: 'second', password: 'fixture-second-password' }),
  ]);
  const accepted = results.filter(result => result.status === 'fulfilled');
  const rejected = results.filter(result => result.status === 'rejected');
  assert.equal(accepted.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.status, 409);
  const { revision, ...legacy } = accepted[0].value;
  await manager.save({ ...legacy, name: 'legacy caller' });
  assert.equal((await manager.checkin(saved.id)).checkin.state, 'success');
  assert.deepEqual(passwords, [accepted[0].value.name === 'first' ? 'fixture-first-password' : 'fixture-second-password']);
});

test('clearing a password resets a recorded sign-in attempt', async t => {
  const manager = managerFor(t, async () => json({ success: false, message: '用户名或密码错误' }));
  const saved = await manager.save(account());
  const failed = await manager.checkin(saved.id);
  assert.equal(failed.checkin.state, 'error');
  const cleared = await manager.save({ ...failed, password: '' }, ['password']);
  assert.equal(cleared.secrets.password, false);
  assert.equal(cleared.checkin.state, 'unknown');
  assert.equal(cleared.checkin.lastAttemptAt, null);
});

test('discovering a login user ID invalidates the old editor without losing the refreshed balance', async t => {
  const manager = managerFor(t, async (url) => new URL(url).pathname === '/api/user/login'
    ? json({ success: true, data: { id: 42, checked_in: true } }, 'session=fixture-new') : balance());
  const editor = await manager.save(account({ userId: '' }));
  const checked = await manager.checkin(editor.id);
  assert.equal(checked.userId, '42');
  assert.notEqual(checked.revision, editor.revision);
  assert.equal(checked.snapshot?.quota, 500000);
  await assert.rejects(manager.save({ ...editor, name: 'stale editor' }), { status: 409 });
  assert.equal((await manager.get(editor.id)).secrets.password, true);
});

test('HTTP save checks a top-level expected revision and returns only effective secret changes', async t => {
  const manager = managerFor(t, async () => balance());
  const saved = await manager.save(account());
  const current = await manager.save({ ...saved, password: 'fixture-new-password' });
  const server = await startSetupServer({ store: {}, accountManager: manager, finishOnSave: false });
  t.after(() => server.close());
  const post = body => fetch(new URL('api/accounts/save', server.url), {
    method: 'POST', headers: { Origin: server.origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const contradictory = await post({ account: { ...current, password: 'fixture-rejected-password' }, expectedRevision: saved.revision });
  assert.equal(contradictory.status, 409);
  const { revision, ...withoutRevision } = current;
  const stale = await post({ account: { ...withoutRevision, password: 'fixture-rejected-password' }, expectedRevision: saved.revision });
  assert.equal(stale.status, 409);
  const response = await post({ account: { ...withoutRevision, password: ' fixture-last-password ', accessToken: ' fixture-token ', cookie: 'cookie: ' },
    expectedRevision: revision, clearSecrets: ['password', 'cookie'] });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data.secretChanges, { password: 'replaced', accessToken: 'replaced', cookie: 'cleared' });
  assert.equal(data.account.password, '');
  assert.equal(data.account.secrets.password, true);
  assert.equal(data.account.secrets.cookie, false);
  assert.ok(!JSON.stringify(data).includes('fixture-last-password'));
  assert.ok(!JSON.stringify(data).includes('fixture-token'));
});
