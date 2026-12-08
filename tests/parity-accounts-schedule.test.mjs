import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from './scratch-path.mjs';
import { join } from 'node:path';
import { createAccountManager } from '../src/accounts.mjs';
import { AccountValidationError, normalizeAccountConfig } from '../src/newapi.mjs';

const defaults = { enabled: false, time: '09:00', timeZone: 'UTC' };
const due = { enabled: true, time: '09:00', timeZone: 'Asia/Shanghai' };
const at = Date.parse('2026-11-07T01:00:30Z');
const raw = (extra = {}) => ({ name: '账号', siteUrl: 'https://site.example.invalid/base/', userId: '123',
  accessToken: 'test-only-secret', enabled: true, checkinEnabled: true, ...extra });
const conflict = (error) => error instanceof AccountValidationError && error.status === 409
  && !JSON.stringify(error).includes('test-only-secret') && /[\u4e00-\u9fff]/u.test(error.message);
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
async function fixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'magpie-account-schedule-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'accounts.json');
  const calls = [];
  const client = { authoritativeCheckinDay: true, checkin: async (...args) => { calls.push(args); return { state: 'unknown' }; },
    balance: async () => ({ quota: 100, usedQuota: 0, requestCount: 0 }) };
  const manager = createAccountManager({ path, now: () => at, client, ...options });
  return { manager, path, client, calls };
}

test('normalizer adds independent defaults and canonicalizes each account schedule', () => {
  const one = normalizeAccountConfig(raw());
  const two = normalizeAccountConfig(raw({ userId: '456' }));
  assert.deepEqual(one.schedule, defaults);
  assert.notStrictEqual(one.schedule, two.schedule);
  one.schedule.time = '23:59';
  assert.deepEqual(two.schedule, defaults);
  const input = raw({ schedule: Object.freeze({ ...due, timeZone: 'asia/shanghai' }) });
  assert.deepEqual(normalizeAccountConfig(input).schedule, due);
  assert.equal(input.schedule.timeZone, 'asia/shanghai');
});

test('schedule validation maps errors to fixed novice-friendly Chinese fields without input values', () => {
  for (const [schedule, field, hint] of [
    [{ enabled: 'test-only-secret' }, 'schedule.enabled', /开关/u],
    [{ time: 'test-only-secret' }, 'schedule.time', /HH:mm/u],
    [{ timeZone: 'test-only-secret' }, 'schedule.timeZone', /时区/u],
    [{ token: 'test-only-secret' }, 'schedule', /自动签到/u],
    [null, 'schedule', /自动签到/u],
  ]) {
    assert.throws(() => normalizeAccountConfig(raw({ schedule })), error => {
      assert.ok(error instanceof AccountValidationError);
      assert.equal(error.status, 400);
      assert.match(error.fields[field], hint);
      assert.doesNotMatch(JSON.stringify(error), /test-only-secret|Invalid value/u);
      return true;
    });
  }
});

test('two schedules persist independently, public revisions change on save, and legacy files load defaults', async t => {
  const { manager, path, client } = await fixture(t);
  let one = await manager.save(raw({ schedule: due }));
  const two = await manager.save(raw({ userId: '456', schedule: { enabled: true, time: '23:59', timeZone: 'Europe/Berlin' } }));
  assert.equal(typeof one.revision, 'string');
  assert.ok(one.revision.length > 0);
  const revision = one.revision;
  one = await manager.save({ ...one, schedule: { ...one.schedule, time: '08:30' } });
  assert.notEqual(one.revision, revision);
  assert.deepEqual((await manager.get(two.id)).schedule, two.schedule);
  one.schedule.time = '17:00';
  assert.equal((await manager.get(one.id)).schedule.time, '08:30');
  let disk = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(disk.accounts[0].schedule.time, '08:30');
  const reloaded = createAccountManager({ path, client });
  assert.deepEqual((await reloaded.get(two.id)).schedule, two.schedule);
  delete disk.accounts[0].schedule;
  await writeFile(path, JSON.stringify(disk));
  assert.deepEqual((await reloaded.get(one.id)).schedule, defaults);
  await reloaded.save(await reloaded.get(two.id));
  disk = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(disk.accounts[0].schedule, defaults);
});

test('creating, saving and loading schedules never starts network or timers', async t => {
  const timeout = t.mock.method(globalThis, 'setTimeout', () => { throw new Error('unexpected timeout'); });
  const interval = t.mock.method(globalThis, 'setInterval', () => { throw new Error('unexpected interval'); });
  let requests = 0;
  const { manager } = await fixture(t, { client: undefined, fetchImpl: async () => { requests++; throw new Error('no network'); } });
  const saved = await manager.save(raw({ schedule: due }));
  await manager.get(saved.id);
  await manager.list();
  assert.equal(requests, 0);
  assert.equal(timeout.mock.callCount(), 0);
  assert.equal(interval.mock.callCount(), 0);
});

test('aliases cannot save two enabled schedules even when either account is disabled', async t => {
  const { manager, path, client } = await fixture(t);
  const first = await manager.save(raw({ enabled: false, schedule: due }));
  const alias = await manager.save(raw({ name: '别名', enabled: false }));
  const otherManager = createAccountManager({ path, client });
  await assert.rejects(otherManager.save({ ...alias, schedule: due }), error => {
    assert.ok(error instanceof AccountValidationError);
    assert.deepEqual(error.fields, { 'schedule.enabled': '同一站点账号的别名只能设置一份自动签到，请先关闭另一份' });
    return true;
  });
  await manager.save({ ...first, schedule: defaults });
  assert.deepEqual((await otherManager.save({ ...alias, schedule: due })).schedule, due);
});

test('concurrent alias saves serialize conflict checks across managers', async t => {
  const { manager, path, client } = await fixture(t);
  const second = createAccountManager({ path, client });
  const results = await Promise.allSettled([manager.save(raw({ schedule: due })), second.save(raw({ schedule: due }))]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  assert.equal((await manager.list()).accounts.length, 1);
});

test('stale revision after edits never reaches the client, including before disabled shortcut', async t => {
  const { manager, calls } = await fixture(t);
  for (const edit of [{ name: '修改' }, { enabled: false }, { checkinEnabled: false }, { userId: '456' }]) {
    const saved = await manager.save(raw({ schedule: due }));
    await manager.save({ ...saved, ...edit });
    await assert.rejects(manager.checkin(saved.id, { expectedRevision: saved.revision }), conflict);
    await manager.remove(saved.id);
  }
  assert.equal(calls.length, 0);
});

test('scheduled attempts require an enabled schedule and the still-current local minute', async t => {
  let current = at;
  const { manager, calls } = await fixture(t, { now: () => current });
  const saved = await manager.save(raw({ schedule: due }));
  current += 60_000;
  await assert.rejects(manager.checkin(saved.id, { expectedRevision: saved.revision }), conflict);
  current = at;
  const disabled = await manager.save({ ...saved, schedule: defaults });
  await assert.rejects(manager.checkin(saved.id, { expectedRevision: disabled.revision }), conflict);
  assert.equal(calls.length, 0);
  await manager.checkin(saved.id);
  assert.equal(calls.length, 1);
});

test('due scheduled calls pass only Turnstile options and remain gated by account flags', async t => {
  const { manager, calls } = await fixture(t);
  let saved = await manager.save(raw({ schedule: due }));
  await manager.checkin(saved.id, { expectedRevision: saved.revision, turnstileToken: 'test-only-verification' });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][1], { turnstileToken: 'test-only-verification' });
  for (const flags of [{ enabled: false }, { enabled: true, checkinEnabled: false }]) {
    saved = await manager.save({ ...saved, ...flags });
    await manager.checkin(saved.id, { expectedRevision: saved.revision });
  }
  assert.equal(calls.length, 1);
});

test('inflight joins validate current revision and minute while preserving identity-wide deduplication', async t => {
  const entered = deferred(); const release = deferred();
  let attempts = 0; let current = at;
  const client = { authoritativeCheckinDay: true, checkin: async () => { attempts++; entered.resolve(); return release.promise; } };
  const { manager } = await fixture(t, { client, now: () => current });
  const scheduled = await manager.save(raw({ schedule: due }));
  const alias = await manager.save(raw({ name: '别名' }));
  const first = manager.checkin(alias.id);
  await entered.promise;
  try {
    const updated = await manager.save({ ...scheduled, name: '新名称' });
    const outcome = promise => promise.then(value => ({ value }), error => ({ error }));
    const stale = outcome(manager.checkin(scheduled.id, { expectedRevision: scheduled.revision }));
    await manager.list();
    current += 60_000;
    const late = outcome(manager.checkin(updated.id, { expectedRevision: updated.revision }));
    await manager.list();
    current = at;
    const joined = outcome(manager.checkin(updated.id, { expectedRevision: updated.revision }));
    await manager.list(); // Queue barrier ensures the join passed its locked selection.
    assert.equal(attempts, 1);
    await manager.remove(updated.id);
    await assert.rejects(manager.checkin(updated.id, { expectedRevision: updated.revision }), { status: 404 });
    release.resolve({ state: 'unknown' });
    assert.equal((await joined).error?.status, 404);
    await first;
    assert.ok(conflict((await stale).error));
    assert.ok(conflict((await late).error));
    assert.equal(attempts, 1);
  } finally {
    release.resolve({ state: 'unknown' });
    await first.catch(() => {});
  }
});
