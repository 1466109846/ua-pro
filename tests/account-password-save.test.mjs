import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createAccountManager } from '../src/accounts.mjs';
import { startSetupServer } from '../src/setup-server.mjs';
import { accountValues, accountPayload, secretIntent, requestAccountAction } from '../ui/accounts.js';
import { tempDir } from './scratch.mjs';

const instant = '2026-12-07T02:30:10.000Z';
const original = { name: 'Password fixture', siteType: 'agentrouter', siteUrl: 'https://password.example.invalid', userId: '42',
  username: 'fixture-user', password: 'fixture-old-password', authMode: 'cookie', cookie: 'session=fixture-old' };

async function fixture(t) {
  const path = join(tempDir(t, 'password-save'), 'accounts.json');
  const requests = [];
  const fetchImpl = async (url, init) => {
    if (new URL(url).pathname === '/api/user/login') {
      requests.push(JSON.parse(init.body));
      return Response.json({ success: true, data: { id: 42, checked_in: true } }, { headers: { 'set-cookie': 'session=fixture-new; Path=/; HttpOnly' } });
    }
    return Response.json({ success: true, data: { id: 42, quota: 500000, used_quota: 0 } });
  };
  const options = { path, fetchImpl, now: () => new Date(instant) };
  const manager = createAccountManager(options);
  const saved = await manager.save(original);
  const server = await startSetupServer({ store: { load: async () => null, publicInfo: async () => ({ profile: null }) }, accountManager: manager, shutdownDelayMs: 0, saveRecoveryGraceMs: 0 });
  t.after(() => server.close());
  const post = body => fetch(new URL('api/accounts/save', server.url), { method: 'POST', headers: { Origin: server.origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const disk = async () => JSON.parse(await readFile(path, 'utf8')).accounts[0];
  return { manager, saved, post, disk, requests, reload: () => createAccountManager(options) };
}

test('a nonempty replacement password survives a stale clear checkbox and keeps its exact bytes', () => {
  const password = ' fixture-new + & 中文 ';
  const payload = accountPayload({ ...accountValues(), siteType: 'agentrouter', password, clearPassword: true });
  assert.equal(payload.account.password, password);
  assert.ok(!payload.clearSecrets.includes('password'));
  assert.equal(secretIntent({ password, clearPassword: true }, 'password', 'clearPassword', true), 'replace');
  assert.ok(accountPayload({ ...accountValues(), clearPassword: true }).clearSecrets.includes('password'));
});

test('editing an account carries the revision shown when the editor was opened', () => {
  const values = accountValues({ ...original, id: 'one', revision: 'opened-revision' });
  const payload = accountPayload({ ...values, password: 'fixture-new-password' });
  assert.equal(payload.account.revision, 'opened-revision');
});

test('a password save without a matching server receipt stays unknown and retains the submitted form', async () => {
  for (const response of [null, [], { account: { secrets: { password: true } } }, { account: { secrets: { password: false } }, secretChanges: { password: 'replaced' } }]) {
    const result = await requestAccountAction(async () => Response.json(response), 'save', { account: { password: 'fixture-new-password' } });
    assert.equal(result.ok, false);
    assert.equal(result.unknown, true);
  }
  const ok = await requestAccountAction(async () => Response.json({ account: { secrets: { password: true } }, secretChanges: { password: 'replaced' } }), 'save', { account: { password: 'fixture-new-password' } });
  assert.equal(ok.ok, true);
});

test('empty field errors cannot hide an HTTP save conflict message', async () => {
  const result = await requestAccountAction(async () => Response.json({ error: '账号状态已变更，请刷新后重试', fields: {} }, { status: 409 }), 'save', { account: {} });
  assert.equal(result.ok, false);
  assert.equal(result.fields, undefined);
  assert.match(result.error, /已变更/);
});

test('real account save HTTP persists the submitted password, acknowledges replacement, and reloaded sign-in uses it', async t => {
  const f = await fixture(t);
  const password = ' fixture-new + & 中文 ';
  const response = await f.post(accountPayload({ ...accountValues(f.saved), password, clearPassword: true }));
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.account.secrets.password, true);
  assert.equal(data.secretChanges.password, 'replaced');
  assert.equal(data.account.password, '');
  assert.equal((await f.disk()).password, password);
  assert.ok(!JSON.stringify(data).includes(password));
  await f.reload().checkin(f.saved.id);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].password, password);
  assert.equal((await f.disk()).cookie, 'session=fixture-new');
});

test('a stale account revision cannot overwrite a newly saved password through the HTTP API', async t => {
  const f = await fixture(t);
  const before = { ...f.saved };
  const first = await f.post({ account: { ...before, password: 'fixture-new-password' } });
  assert.equal(first.status, 200);
  const old = await f.post({ account: { ...before, password: 'fixture-old-password' } });
  assert.equal(old.status, 409);
  assert.equal((await f.disk()).password, 'fixture-new-password');
  assert.equal(f.requests.length, 0, 'saving never logs in');
});

test('clearing a password clears its old failure and explicitly acknowledges removal', async t => {
  const f = await fixture(t);
  await f.manager.checkin(f.saved.id);
  const before = await f.manager.get(f.saved.id);
  const response = await f.post(accountPayload({ ...accountValues(before), clearPassword: true }));
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.secretChanges.password, 'cleared');
  assert.equal(data.account.secrets.password, false);
  assert.equal(data.account.checkin.state, 'unknown');
  assert.equal(data.account.checkin.lastAttemptAt, null);
  assert.equal((await f.disk()).password, '');
});
