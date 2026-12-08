import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createAccountManager } from '../src/accounts.mjs';
import { accountCheckin } from '../src/account-usage.mjs';
import { startSetupServer } from '../src/setup-server.mjs';
import { tempDir } from './scratch.mjs';

const instant = '2026-12-07T01:00:00.000Z';
const json = (value) => Response.json(value);
const challenge = '<html><script>var arg1="0000000000000000000000000000000000000000";</script></html>';
const edgeCookie = 'acw_sc__v2=3000176000856006061501533003690027800375';

test('management checkin replaces an old verification result with the official calendar result without a claim POST', async t => {
  const path = join(tempDir(t, 'anyrouter-checkin-recovery'), 'accounts.json');
  const calls = [];
  let blocked = true;
  const manager = createAccountManager({ path, now: () => new Date(instant), fetchImpl: async (url, init) => {
    calls.push({ path: new URL(url).pathname, query: new URL(url).search, method: init.method });
    assert.equal(new URL(url).origin, 'https://anyrouter.top');
    assert.equal(init.method, 'GET', 'the site already confirmed checkin; no claim may be sent');
    if (blocked) return new Response('<html><script>window._cf_chl_opt={};</script></html>', { status: 403, headers: { 'content-type': 'text/html' } });
    const headers = new Headers(init.headers);
    assert.equal(headers.get('authorization'), 'Bearer nap_checkin_recovery_fixture');
    assert.equal(headers.get('new-api-user'), null);
    if (!headers.get('cookie')) return new Response(challenge, { headers: { 'content-type': 'text/html' } });
    assert.equal(headers.get('cookie'), edgeCookie);
    if (new URL(url).pathname === '/api/user/self') return json({ success: true, data: { id: 41, quota: 12500000, used_quota: 500000 } });
    assert.equal(new URL(url).pathname, '/api/user/checkin');
    assert.equal(new URL(url).search, '?month=2026-12');
    return json({ success: true, data: { enabled: true, stats: { checked_in_today: true, records: [{ checkin_date: '2026-12-07', quota_awarded: 12500000 }] } } });
  } });
  const saved = await manager.save({ name: 'AnyRouter fixture', siteUrl: 'https://anyrouter.top', userId: '41',
    checkinProtocol: 'checkin', authMode: 'token', accessToken: 'nap_checkin_recovery_fixture', schedule: { enabled: false } });
  const failed = await manager.checkin(saved.id);
  assert.equal(failed.checkin.state, 'requires_verification');
  blocked = false;
  const server = await startSetupServer({ store: { load: async () => null, publicInfo: async () => ({ profile: null }) }, accountManager: manager });
  t.after(() => server.close());
  const response = await fetch(new URL('api/accounts/checkin', server.url), { method: 'POST', headers: { origin: server.origin, 'content-type': 'application/json' }, body: JSON.stringify({ id: saved.id }) });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.account.checkin.state, 'already');
  assert.equal(result.account.checkin.message, '今日已签到。');
  assert.equal(result.account.checkinProtocol, 'checkin', 'the saved compatibility choice remains unchanged');
  assert.equal(result.account.snapshot.remaining, 25);
  assert.equal(result.account.snapshot.used, 1);
  assert.equal(result.account.status.stale, false);
  assert.equal(accountCheckin(result.account).outcome, 'done');
  assert.ok(calls.every(call => call.method === 'GET'));
  assert.equal(calls.filter(call => call.path === '/api/user/checkin').length, 1);
  assert.ok(!JSON.stringify(result).includes('nap_checkin_recovery_fixture'));
  const reloaded = await createAccountManager({ path }).get(saved.id);
  assert.equal(reloaded.checkin.state, 'already');
});
