import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, readdir, stat, mkdir } from 'node:fs/promises';
import { tmpdir } from './scratch-path.mjs';
import { join } from 'node:path';
import { createAccountManager } from '../src/accounts.mjs';

const instant = '2026-11-06T12:00:00.000Z';
const raw = (overrides = {}) => ({ name: '测试账号', enabled: true, siteUrl: 'https://site.example.invalid/base/', userId: '123', authMode: 'token', accessToken: 'test-only-token', cookie: '', quotaPerUnit: 100, unit: 'credits', checkinEnabled: true, ...overrides });
const reading = (quota = 100, usedQuota = 20, requestCount = 2) => ({ at: instant, quota, usedQuota, requestCount });
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
async function fixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'magpie-accounts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let n = 0;
  const path = join(dir, 'accounts.json');
  const manager = createAccountManager({ path, now: () => new Date(instant), uuid: () => `account-${++n}`, ...options });
  return { dir, path, manager };
}

test('independent account store persists masked config; blank preserves and clear deletes secrets', async t => {
  const { manager, path, dir } = await fixture(t);
  assert.deepEqual(await manager.list(), { accounts: [], totals: {} });
  let account = await manager.save(raw({ cookie: 'session=test-only-cookie' }));
  assert.equal(account.siteUrl, 'https://site.example.invalid/base');
  assert.equal(account.accessToken, '');
  assert.equal(account.cookie, '');
  assert.deepEqual(account.secrets, { accessToken: true, cookie: true });
  assert.equal(account.snapshot, null);
  assert.equal(account.checkin.state, 'unknown');
  account = await manager.save({ ...account, accessToken: '  ', cookie: '' });
  let disk = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(disk.accounts[0].accessToken, 'test-only-token');
  account = await manager.save({ ...account, accessToken: 'rotated-test-token' }, ['accessToken', 'cookie']);
  assert.deepEqual(account.secrets, { accessToken: true, cookie: false });
  disk = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(disk.accounts[0].accessToken, 'rotated-test-token');
  assert.equal(disk.accounts[0].cookie, '');
  const reloaded = createAccountManager({ path });
  assert.equal((await reloaded.get(account.id)).name, '测试账号');
  assert.deepEqual(await readdir(dir), ['accounts.json']);
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(JSON.stringify(await manager.list()).includes('rotated-test-token'), false);
});

test('validation rejects unsafe config and unknown clear keys without leaking values', async t => {
  const { manager } = await fixture(t);
  for (const bad of [
    { siteUrl: '' }, { siteUrl: 'https://user:password@site.invalid' }, { siteUrl: 'ftp://site.invalid' },
    { siteUrl: 'https://site.invalid/?secret=unsafe' }, { siteUrl: 'https://site.invalid/#hash' },
    { siteUrl: 'https://site.invalid/\n' }, { userId: '0' }, { userId: '1.5' },
    { quotaPerUnit: 0 }, { quotaPerUnit: Infinity }, { unit: '' }, { authMode: 'codex' },
    { accessToken: 'SECRET\r\nInjected: true' }, { cookie: 'SECRET\u0000bad' }, { enabled: 'false' },
  ]) {
    await assert.rejects(manager.save(raw(bad)), e => e.name === 'AccountValidationError' && e.status === 400 && !e.message.includes('SECRET') && typeof e.fields === 'object');
  }
  await assert.rejects(manager.save(raw(), ['profileKey']), { status: 400 });
  await assert.rejects(manager.get('missing'), { status: 404 });
  await assert.rejects(manager.save(raw({ id: 'missing' })), { status: 404 });
  await assert.rejects(manager.remove('missing'), { status: 404 });
  await assert.rejects(manager.refresh('missing'), { status: 404 });
  await assert.rejects(manager.checkin('missing'), { status: 404 });
});

test('zero values are valid; first deltas null; counter decreases reset only their deltas', async t => {
  const queue = [reading(0, 0, 0), reading(200, 30, 4), reading(150, 10, 2)];
  const { manager } = await fixture(t, { client: { balance: async () => queue.shift() } });
  const account = await manager.save(raw());
  let fresh = await manager.refresh(account.id);
  assert.equal(fresh.snapshot.remaining, 0);
  assert.equal(fresh.snapshot.deltaBalance, null);
  assert.equal(fresh.snapshot.deltaUsed, null);
  fresh = await manager.refresh(account.id);
  assert.equal(fresh.snapshot.deltaBalance, 2);
  assert.equal(fresh.snapshot.deltaUsed, 0.3);
  assert.equal(fresh.snapshot.deltaRequests, 4);
  fresh = await manager.refresh(account.id);
  assert.equal(fresh.snapshot.deltaBalance, -0.5);
  assert.equal(fresh.snapshot.deltaUsed, null);
  assert.equal(fresh.snapshot.deltaRequests, null);
  assert.equal(fresh.snapshot.reset, true);
  assert.equal(fresh.history.length, 3);
});

test('refresh failures retain snapshot/history and use fixed safe errors', async t => {
  let fail = false;
  const { manager } = await fixture(t, { client: { balance: async () => { if (fail) throw new Error('secret upstream test-token'); return reading(); } } });
  const account = await manager.save(raw());
  const before = await manager.refresh(account.id);
  fail = true;
  const after = await manager.refresh(account.id);
  assert.deepEqual(after.snapshot, before.snapshot);
  assert.deepEqual(after.history, before.history);
  assert.equal(after.status.stale, true);
  assert.equal(after.status.lastAttemptAt, instant);
  assert.ok(after.status.error);
  assert.equal(after.status.error.includes('test-token'), false);
});

test('identity change resets baseline; divisor edit reprojects raw quota and history', async t => {
  const { manager } = await fixture(t, { client: { balance: async () => reading() } });
  let account = await manager.save(raw());
  account = await manager.refresh(account.id);
  account = await manager.save({ ...account, quotaPerUnit: 10, unit: 'points' });
  assert.equal(account.snapshot.quota, 100);
  assert.equal(account.snapshot.remaining, 10);
  assert.equal(account.history[0].remaining, 10);
  account = await manager.save({ ...account, userId: '456' });
  assert.equal(account.snapshot, null);
  assert.deepEqual(account.history, []);
  assert.equal(account.checkin.date, null);
});

test('in-flight old responses cannot overwrite changed identity, rotated credentials, or deletion', async t => {
  for (const action of ['identity', 'rotate', 'delete']) {
    const started = deferred(); const release = deferred();
    const { manager } = await fixture(t, { client: { balance: async () => { started.resolve(); return release.promise; } } });
    const account = await manager.save(raw());
    const pending = manager.refresh(account.id);
    await started.promise;
    if (action === 'delete') await manager.remove(account.id);
    else await manager.save({ ...account, ...(action === 'identity' ? { siteUrl: 'https://other.example.invalid' } : { accessToken: 'new-test-token' }) });
    release.resolve(reading());
    if (action === 'delete') await assert.rejects(pending, { status: 404 });
    else assert.equal((await pending).snapshot, null);
    if (action === 'delete') assert.equal((await manager.list()).accounts.length, 0);
    else assert.equal((await manager.get(account.id)).snapshot, null);
  }
});

test('separate manager instances serialize same-path read/modify/write', async t => {
  const { manager, path } = await fixture(t);
  const second = createAccountManager({ path, uuid: () => 'second-account' });
  await Promise.all([manager.save(raw()), second.save(raw({ userId: '456' }))]);
  assert.equal((await manager.list()).accounts.length, 2);
  const ids = (await second.list()).accounts.map(a => a.id);
  await Promise.all(ids.map(id => manager.remove(id)));
  assert.equal((await second.list()).accounts.length, 0);
});

test('history capped at 90, account count capped at 100', async t => {
  const { manager } = await fixture(t, { client: { balance: async () => reading() } });
  const first = await manager.save(raw());
  for (let n = 0; n < 93; n++) await manager.refresh(first.id);
  assert.equal((await manager.get(first.id)).history.length, 90);
  for (let n = 1; n < 100; n++) await manager.save(raw({ userId: String(n + 123) }));
  await assert.rejects(manager.save(raw()), { status: 409 });
});

test('totals group units and preserve unknown deltas; stale and available counts explicit', async t => {
  const { manager } = await fixture(t, { client: { balance: async account => { if (account.userId === '456') throw new Error('offline'); return reading(); } } });
  await manager.save(raw());
  await manager.save(raw({ userId: '456' }));
  await manager.save(raw({ userId: '789', unit: 'other' }));
  const result = await manager.refreshAll();
  assert.equal(result.accounts.length, 3);
  assert.equal(result.totals.credits.accountCount, 2);
  assert.equal(result.totals.credits.availableCount, 1);
  assert.equal(result.totals.credits.staleCount, 1);
  assert.equal(result.totals.credits.remaining, 1);
  assert.equal(result.totals.credits.deltaBalance, null);
  assert.equal(result.totals.credits.deltaUsed, null);
  assert.equal(result.totals.other.remaining, 1);
});

test('prototype-looking unit labels remain ordinary own grouped keys', async t => {
  const { manager } = await fixture(t);
  await manager.save(raw({ unit: '__proto__' }));
  const { totals } = await manager.list();
  assert.equal(Object.hasOwn(totals, '__proto__'), true);
  assert.equal(totals.__proto__.accountCount, 1);
});

test('checkin deduplicates in-flight and same-day aliases and survives reload', async t => {
  const entered = deferred(); const release = deferred(); let calls = 0;
  const client = { balance: async () => reading(), checkin: async () => { calls++; entered.resolve(); await release.promise; return { date: '2026-11-06', checkedAt: instant, rewardQuota: 0, state: 'success' }; } };
  const { manager, path } = await fixture(t, { client });
  const first = await manager.save(raw()); const alias = await manager.save(raw({ name: 'alias' }));
  const one = manager.checkin(first.id); await entered.promise;
  const two = manager.checkin(alias.id);
  release.resolve();
  const results = await Promise.all([one, two]);
  assert.equal(calls, 1);
  for (const account of results) { assert.equal(account.checkin.state, 'success'); assert.equal(account.checkin.rewardQuota, 0); assert.equal(account.checkin.reward, 0); }
  await manager.checkin(first.id);
  const reloaded = createAccountManager({ path, client, now: () => new Date(instant) });
  await reloaded.checkin(alias.id);
  assert.equal(calls, 1);
});

test('checkin success remains successful when subsequent balance refresh fails', async t => {
  const { manager } = await fixture(t, { client: { checkin: async () => ({ state: 'success', date: '2026-11-06', rewardQuota: 25 }), balance: async () => { throw new Error('offline'); } } });
  const account = await manager.save(raw());
  const result = await manager.checkin(account.id);
  assert.equal(result.checkin.state, 'success');
  assert.equal(result.checkin.reward, 0.25);
  assert.equal(result.status.stale, true);
});

test('disabled accounts never perform refresh/checkin; bulk isolates individual failure', async t => {
  let balances = 0; let checkins = 0;
  const { manager } = await fixture(t, { client: { balance: async () => { balances++; return reading(); }, checkin: async () => { checkins++; throw new Error('secret-error'); } } });
  const disabled = await manager.save(raw({ enabled: false }));
  const noCheckin = await manager.save(raw({ userId: '456', checkinEnabled: false }));
  await manager.save(raw({ userId: '789' }));
  await manager.refresh(disabled.id); await manager.checkin(disabled.id); await manager.checkin(noCheckin.id);
  assert.equal(balances, 0); assert.equal(checkins, 0);
  await manager.refreshAll(); const result = await manager.checkinAll();
  assert.equal(balances, 2); assert.equal(checkins, 1);
  assert.equal(result.accounts[2].checkin.state, 'error');
  assert.equal(JSON.stringify(result).includes('secret-error'), false);
});

test('checkin response is discarded after credential rotation', async t => {
  const entered = deferred(); const release = deferred();
  const { manager } = await fixture(t, { client: { balance: async () => reading(), checkin: async () => { entered.resolve(); return release.promise; } } });
  const account = await manager.save(raw());
  const pending = manager.checkin(account.id); await entered.promise;
  await manager.save({ ...account, cookie: 'session=new-test-cookie' });
  release.resolve({ state: 'success', date: '2026-11-06', rewardQuota: 25 });
  assert.equal((await pending).checkin.state, 'unknown');
});

test('corrupt JSON and write failures yield safe errors; no leaked temporary file', async t => {
  const { manager, path, dir } = await fixture(t);
  await writeFile(path, '{"secret":"SENSITIVE-CONTENT"');
  await assert.rejects(manager.list(), e => e.message === '账号文件无法读取。' && !e.message.includes('SENSITIVE'));
  await rm(path); await mkdir(path);
  await assert.rejects(manager.save(raw()), e => !e.message.includes('test-only-token'));
  assert.deepEqual(await readdir(dir), ['accounts.json']);
});

test('manager requires an absolute independent path', () => {
  assert.throws(() => createAccountManager({ path: 'accounts.json' }), { status: 400 });
});

test('identity edits never reuse blank credentials across sites or users', async t => {
  let calls = 0;
  const { manager, path } = await fixture(t, { fetchImpl: async () => { calls++; throw new Error('must not reach network'); } });
  const original = await manager.save(raw({ cookie: 'session=test-only-cookie' }));
  const changed = await manager.save({ ...original, siteUrl: 'https://changed.example.invalid' });
  assert.deepEqual(changed.secrets, { accessToken: false, cookie: false });
  const after = await manager.refresh(changed.id);
  assert.equal(after.status.stale, true);
  assert.equal(calls, 0);
  const disk = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(disk.accounts[0].accessToken, '');
  const supplied = await manager.save({ ...changed, userId: '456', accessToken: 'new-site-test-token' });
  assert.equal(supplied.secrets.accessToken, true);
});

test('aliases do not multiply totals for the same identity and unit', async t => {
  const { manager } = await fixture(t, { client: { balance: async () => reading() } });
  await manager.save(raw()); await manager.save(raw({ name: 'alias' }));
  const result = await manager.refreshAll();
  assert.equal(result.accounts.length, 2);
  assert.equal(result.totals.credits.remaining, 1);
  assert.equal(result.totals.credits.accountCount, 1);
  assert.equal(result.totals.credits.configuredCount, 2);
});

test('bulk aliases never retry an ambiguous POST within the same manual batch', async t => {
  let attempts = 0;
  const { manager } = await fixture(t, { client: { authoritativeCheckinDay: true, balance: async () => reading(), checkin: async () => { attempts++; return { state: 'unknown' }; } } });
  await manager.save(raw()); await manager.save(raw({ name: 'alias' }));
  const result = await manager.checkinAll();
  assert.equal(attempts, 1);
  assert.ok(result.accounts.every(account => account.checkin.state === 'unknown'));
});

test('real client checks site day across local UTC date and avoids duplicate POST', async t => {
  let checked = false; let posts = 0; let siteDate = '2026-11-06';
  const { manager } = await fixture(t, { fetchImpl: async (url, init) => {
    let data;
    if (url.endsWith('/self')) data = { id: 123, quota: 100, used_quota: 20, request_count: 2 };
    else if (url.endsWith('/status')) data = { checkin_enabled: true, turnstile_check: false };
    else if (init.method === 'POST') { posts++; checked = true; data = { quota_awarded: 10, checkin_date: siteDate }; }
    else data = { enabled: true, stats: { checked_in_today: checked, records: checked ? [{ checkin_date: siteDate, quota_awarded: 10 }] : [] } };
    return new Response(JSON.stringify({ success: true, data }));
  } });
  const account = await manager.save(raw());
  assert.equal((await manager.checkin(account.id)).checkin.state, 'success');
  assert.equal((await manager.checkin(account.id)).checkin.state, 'already');
  assert.equal(posts, 1);
  checked = false; siteDate = '2026-11-07';
  assert.equal((await manager.checkin(account.id)).checkin.date, '2026-11-07');
  assert.equal(posts, 2);
});
