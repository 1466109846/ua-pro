import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from './scratch-path.mjs';
import { join } from 'node:path';
import { createCheckinScheduler } from '../src/scheduler.mjs';

const instant = Date.parse('2026-11-07T01:30:10Z');
const account = (id, patch = {}) => ({
  id, siteUrl: `https://${id}.example.invalid`, userId: '1', enabled: true, checkinEnabled: true,
  revision: `revision-${id}`,
  schedule: { enabled: true, time: '09:30', timeZone: 'Asia/Shanghai' },
  ...patch,
});

async function fixture(t, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'magpie-scheduled-'));
  const calls = [];
  const accounts = [account('one'), account('two', { schedule: { enabled: true, time: '10:00', timeZone: 'Asia/Shanghai' } })];
  let now = instant;
  const manager = {
    list: async () => ({ accounts }),
    checkin: async (id, options) => { calls.push({ id, options }); return { ...accounts.find((entry) => entry.id === id), checkin: { state: 'success' } }; },
    ...overrides,
  };
  const scheduler = createCheckinScheduler({ accountManager: manager, stateDirectory: join(directory, 'schedule-claims'), now: () => now });
  t.after(async () => { scheduler.stop(); await rm(directory, { recursive: true, force: true }); });
  return { scheduler, manager, directory, accounts, calls, setNow: (value) => { now = Date.parse(value); } };
}

test('only the matching enabled account runs at its own local daily minute', async (t) => {
  const f = await fixture(t);
  await f.scheduler.tick();
  assert.deepEqual(f.calls.map((call) => call.id), ['one']);
  assert.equal(f.calls[0].options.expectedRevision, 'revision-one');
  f.setNow('2026-11-07T02:00:10Z');
  await f.scheduler.tick();
  assert.deepEqual(f.calls.map((call) => call.id), ['one', 'two']);
});

test('opening or creating a scheduler does not trigger a check-in and missed minutes are not replayed', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(f.calls, []);
  f.setNow('2026-11-07T01:31:00Z');
  await f.scheduler.tick();
  assert.deepEqual(f.calls, []);
});

test('disabled scheduling, disabled accounts and disabled checkin produce no request', async (t) => {
  const f = await fixture(t);
  f.accounts.splice(0, f.accounts.length,
    account('off', { enabled: false }),
    account('no-checkin', { checkinEnabled: false }),
    account('manual', { schedule: { enabled: false, time: '09:30', timeZone: 'Asia/Shanghai' } }),
    account('legacy', { schedule: undefined }),
  );
  await f.scheduler.tick();
  assert.deepEqual(f.calls, []);
});

test('a persisted claim blocks repeat attempts after a tick or process restart', async (t) => {
  const f = await fixture(t);
  await f.scheduler.tick();
  await f.scheduler.tick();
  const restarted = createCheckinScheduler({ accountManager: f.manager, stateDirectory: join(f.directory, 'schedule-claims'), now: () => instant });
  await restarted.tick();
  assert.equal(f.calls.length, 1);
  restarted.stop();
});

test('failed or ambiguous check-ins are not retried by timer ticks or renamed alias accounts', async (t) => {
  const called = [];
  const f = await fixture(t, { checkin: async (id) => { called.push(id); throw new Error('ambiguous network result'); } });
  f.accounts.splice(1, 1, account('alias', { siteUrl: f.accounts[0].siteUrl }));
  await f.scheduler.tick();
  await f.scheduler.tick();
  assert.equal(called.length, 1);
});

test('two scheduler instances atomically claim a single occurrence before network activity', async (t) => {
  const f = await fixture(t);
  const second = createCheckinScheduler({ accountManager: f.manager, stateDirectory: join(f.directory, 'schedule-claims'), now: () => instant });
  await Promise.all([f.scheduler.tick(), second.tick()]);
  assert.equal(f.calls.length, 1);
  const files = await readdir(join(f.directory, 'schedule-claims'));
  assert.ok(files.length > 0);
  assert.ok(files.every((name) => !name.includes('example') && !name.includes('revision')));
  second.stop();
});

test('parallel ticks do not overlap and failure in one account does not block another', async (t) => {
  const calls = [];
  let release;
  const wait = new Promise((resolve) => { release = resolve; });
  const f = await fixture(t, { checkin: async (id) => { calls.push(id); await wait; if (id === 'one') throw new Error(); } });
  f.accounts[1].schedule.time = '09:30';
  const pending = f.scheduler.tick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const concurrent = f.scheduler.tick();
  release();
  await Promise.all([pending, concurrent]);
  assert.deepEqual(calls.sort(), ['one', 'two']);
});

test('changing the time on the same local day does not authorize a second automatic attempt', async (t) => {
  const f = await fixture(t);
  await f.scheduler.tick();
  f.accounts[0].schedule.time = '10:00';
  f.setNow('2026-11-07T02:00:01Z');
  await f.scheduler.tick();
  assert.equal(f.calls.filter((call) => call.id === 'one').length, 1);
  f.setNow('2026-11-08T02:00:01Z');
  await f.scheduler.tick();
  assert.equal(f.calls.filter((call) => call.id === 'one').length, 2);
});

test('a timezone change cannot create another attempt within the same previous-zone day', async (t) => {
  const f = await fixture(t);
  f.accounts.splice(1);
  f.accounts[0].schedule = { enabled: true, time: '01:30', timeZone: 'UTC' };
  await f.scheduler.tick();
  f.accounts[0].schedule = { enabled: true, time: '17:30', timeZone: 'America/Los_Angeles' };
  await f.scheduler.tick();
  assert.equal(f.calls.length, 1);
});

test('persistence errors fail closed before any network action and remain safely retryable', async (t) => {
  const f = await fixture(t);
  const broken = createCheckinScheduler({ accountManager: f.manager, stateDirectory: join(f.directory, 'broken'), now: () => instant, io: { mkdir: async () => { throw new Error('disk refused'); } } });
  await broken.tick();
  assert.deepEqual(f.calls, []);
});

test('one slow account cannot consume the due minute for all other accounts', async (t) => {
  const started = [];
  let release, secondStarted;
  const wait = new Promise((resolve) => { release = resolve; });
  const second = new Promise((resolve) => { secondStarted = resolve; });
  const f = await fixture(t, { checkin: async (id) => {
    started.push(id);
    if (id === 'one') await wait;
    else if (id === 'two') secondStarted();
  } });
  f.accounts[1].schedule.time = '09:30';
  const pending = f.scheduler.tick();
  let timeout;
  try {
    await Promise.race([second, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('second account is blocked by the held first account')), 5000); })]);
    assert.ok(started.includes('two'));
  } finally { clearTimeout(timeout); release(); await pending; }
});

test('invalid state files block automatic execution instead of guessing an unclaimed day', async (t) => {
  const f = await fixture(t);
  await f.scheduler.tick();
  const directory = join(f.directory, 'schedule-claims');
  const last = (await readdir(directory)).find((name) => name.endsWith('.last.json'));
  const { writeFile } = await import('node:fs/promises');
  await writeFile(join(directory, last), '{');
  f.setNow('2026-11-08T01:30:10Z');
  const outcome = await f.scheduler.tick();
  assert.equal(f.calls.length, 1);
  assert.ok(outcome.error);
});

test('a partially written claim or leftover lock fails closed instead of sending a request', async (t) => {
  const f = await fixture(t);
  const { createHash } = await import('node:crypto');
  const { mkdir, writeFile } = await import('node:fs/promises');
  const directory = join(f.directory, 'schedule-claims');
  await mkdir(directory);
  const identity = `${new URL(f.accounts[0].siteUrl).origin}\n1`;
  const hash = createHash('sha256').update(identity).digest('hex');
  await writeFile(join(directory, `${hash}.lock`), '');
  await f.scheduler.tick();
  assert.equal(f.calls.length, 0);
});

test('background failures are reported without account URLs or secret exception details', async (t) => {
  const f = await fixture(t);
  let callback;
  const reports = [];
  const scheduler = createCheckinScheduler({ accountManager: { list: async () => { throw new Error('private-key private-url'); } }, stateDirectory: join(f.directory, 'errors'),
    setIntervalImpl: (fn) => { callback = fn; return { unref() {} }; }, clearIntervalImpl: () => {},
    onError: (message) => reports.push(message),
  });
  scheduler.start();
  await callback();
  assert.equal(reports.length, 1);
  assert.ok(!reports[0].includes('private-'));
  scheduler.stop();
});

test('a manual attempt earlier today is not automatically retried, even when its result was uncertain', async (t) => {
  const f = await fixture(t);
  f.accounts[0].checkin = { state: 'error', checkedAt: '2026-11-07T01:20:00Z' };
  await f.scheduler.tick();
  assert.equal(f.calls.length, 0);
});

test('timer registration is explicit, bounded and stoppable, with no immediate request', async (t) => {
  const f = await fixture(t);
  let callback, cleared, unref = 0;
  const handle = { unref() { unref++; } };
  const scheduler = createCheckinScheduler({
    accountManager: f.manager, stateDirectory: join(f.directory, 'timer-claims'), now: () => instant,
    setIntervalImpl(fn, delay) { callback = fn; assert.equal(delay, 15000); return handle; },
    clearIntervalImpl(value) { cleared = value; },
  });
  scheduler.start(); scheduler.start();
  assert.equal(unref, 1);
  assert.equal(f.calls.length, 0);
  await callback();
  assert.equal(f.calls.length, 1);
  scheduler.stop();
  assert.equal(cleared, handle);
});
