import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from './scratch-path.mjs';
import { join } from 'node:path';
import { createAccountManager } from '../src/accounts.mjs';
import { createCheckinScheduler } from '../src/scheduler.mjs';
import { startSetupServer } from '../src/setup-server.mjs';

const at = Date.parse('2026-11-07T01:30:10Z');
const config = (name, time) => ({ name, siteUrl: `https://${name}.example.invalid`, userId: '1', authMode: 'token', accessToken: `dummy-${name}`, schedule: { enabled: true, time, timeZone: 'Asia/Shanghai' } });

async function fixture(t) {
  const folder = await mkdtemp(join(tmpdir(), 'magpie-schedule-integration-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  let clock = at;
  const calls = [];
  const client = {
    authoritativeCheckinDay: true,
    checkin: async (account) => { calls.push(account.name); return { state: 'success', date: '2026-11-07', checkedAt: new Date(clock).toISOString(), rewardQuota: 100000 }; },
    balance: async () => ({ at: new Date(clock).toISOString(), quota: 1000000, usedQuota: 0, requestCount: 0 }),
  };
  const options = { path: join(folder, 'accounts.json'), now: () => new Date(clock), client };
  const manager = createAccountManager(options);
  const schedulerOptions = { accountManager: manager, stateDirectory: join(folder, 'schedule-claims'), now: () => clock };
  return { manager, options, calls, schedulerOptions, setNow: (time) => { clock = Date.parse(time); } };
}

test('saved per-account times drive the real account manager and remain deduplicated after reload', async (t) => {
  const f = await fixture(t);
  const first = await f.manager.save(config('first', '09:30'));
  await f.manager.save(config('second', '10:00'));
  assert.deepEqual(f.calls, []);
  const scheduler = createCheckinScheduler(f.schedulerOptions);
  await scheduler.tick();
  assert.deepEqual(f.calls, ['first']);
  assert.equal((await f.manager.get(first.id)).checkin.state, 'success');
  const reloaded = createAccountManager(f.options);
  await createCheckinScheduler({ ...f.schedulerOptions, accountManager: reloaded }).tick();
  assert.deepEqual(f.calls, ['first']);
  f.setNow('2026-11-07T02:00:10Z');
  await scheduler.tick();
  assert.deepEqual(f.calls, ['first', 'second']);
});

test('account management HTTP saves and reloads schedules without performing a check-in', async (t) => {
  const f = await fixture(t);
  const server = await startSetupServer({ store: {}, accountManager: f.manager });
  t.after(() => server.close());
  const response = await fetch(new URL('api/accounts/save', server.url), { method: 'POST', headers: { Origin: server.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ account: config('http', '18:45') }) });
  assert.equal(response.status, 200);
  const { account } = await response.json();
  assert.deepEqual(account.schedule, { enabled: true, time: '18:45', timeZone: 'Asia/Shanghai' });
  assert.equal(account.accessToken, '');
  const listed = await (await fetch(new URL('api/accounts', server.url))).json();
  assert.deepEqual(listed.accounts[0].schedule, account.schedule);
  assert.deepEqual(f.calls, []);
});

test('an edit between listing and dispatch cannot schedule the replacement credentials', async (t) => {
  const f = await fixture(t);
  const saved = await f.manager.save(config('changing', '09:30'));
  let edited = false;
  const manager = {
    list: async () => {
      const snapshot = await f.manager.list();
      if (!edited) {
        edited = true;
        await f.manager.save({ ...config('changing', '10:30'), id: saved.id, accessToken: 'rotated-dummy-token' });
      }
      return snapshot;
    },
    checkin: (...args) => f.manager.checkin(...args),
  };
  await createCheckinScheduler({ ...f.schedulerOptions, accountManager: manager }).tick();
  assert.deepEqual(f.calls, []);
});
