import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createNewApiClient, normalizeAccountConfig } from '../src/newapi.mjs';

const instant = '2026-11-06T12:00:00.000Z';
const account = (extra = {}) => ({ id: 'account-1', name: '测试', siteUrl: 'https://site.example.invalid/base', userId: '123', authMode: 'token', accessToken: 'test-only-token', cookie: 'session=test-only-cookie', enabled: true, checkinEnabled: true, quotaPerUnit: 100, unit: 'credits', ...extra });
const json = (data, init) => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' }, ...init });
const self = (extra = {}) => ({ success: true, data: { id: 123, quota: 0, used_quota: 200, request_count: 5, ...extra } });

test('config normalization keeps base paths, accepts configurable scale and never copies profile headers', () => {
  const config = normalizeAccountConfig(account({ siteUrl: 'https://site.example.invalid/base///', headers: { Authorization: 'codex-private' }, quotaPerUnit: 1000 }));
  assert.equal(config.siteUrl, 'https://site.example.invalid/base');
  assert.equal(config.quotaPerUnit, 1000);
  assert.equal(config.headers, undefined);
  assert.equal(normalizeAccountConfig({ siteUrl: 'http://127.0.0.1:1234', userId: '123' }).quotaPerUnit, 500000);
});

test('self uses site system bearer + New-Api-User, preserves path and zero quota', async () => {
  let request;
  const client = createNewApiClient({ now: () => new Date(instant), fetchImpl: async (url, options) => { request = { url: String(url), options }; return json(self()); } });
  const result = await client.balance(account({ headers: { 'X-Codex': 'never-forward' } }));
  assert.equal(request.url, 'https://site.example.invalid/base/api/user/self');
  const headers = new Headers(request.options.headers);
  assert.equal(headers.get('Authorization'), 'Bearer test-only-token');
  assert.equal(headers.get('New-Api-User'), '123');
  assert.equal(headers.get('Cookie'), null);
  assert.equal(headers.get('X-Codex'), null);
  assert.equal(request.options.redirect, 'manual');
  assert.equal(request.options.method, 'GET');
  assert.ok(request.options.signal instanceof AbortSignal);
  assert.deepEqual(result, { at: instant, quota: 0, usedQuota: 200, requestCount: 5 });
});

test('cookie authentication sends only explicitly configured cookie, never bearer', async () => {
  const client = createNewApiClient({ fetchImpl: async (_url, init) => {
    const headers = new Headers(init.headers);
    assert.equal(headers.get('cookie'), 'session=test-only-cookie');
    assert.equal(headers.get('authorization'), null);
    return json(self());
  } });
  await client.balance(account({ authMode: 'cookie' }));
});

test('strict self identity verification and numeric validation reject wrong account and missing counters', async () => {
  for (const data of [{ id: 124 }, { id: '123junk' }, { quota: null }, { used_quota: '20' }, { request_count: -1 }, { quota: Number.MAX_SAFE_INTEGER + 1 }]) {
    const client = createNewApiClient({ fetchImpl: async () => json(self(data)) });
    await assert.rejects(client.balance(account()), e => e.name === 'NewApiError' && !e.message.includes('test-only'));
  }
});

test('credentials and site validation fail before any network activity', async () => {
  let calls = 0;
  const client = createNewApiClient({ fetchImpl: async () => { calls++; return json(self()); } });
  for (const bad of [{ accessToken: 'bad\nheader' }, { accessToken: '' }, { siteUrl: 'https://test.invalid/#bad' }, { cookie: '', authMode: 'cookie' }, { userId: '0' }]) await assert.rejects(client.balance(account(bad)));
  assert.equal(calls, 0);
});

test('HTTP errors, malformed JSON, failure envelope, oversized body never expose upstream secrets', async () => {
  for (const response of [
    () => json({ message: 'SENSITIVE-THIRD-PARTY-TOKEN' }, { status: 401 }),
    () => new Response('SENSITIVE-THIRD-PARTY-TOKEN', { status: 500 }),
    () => new Response('SENSITIVE-THIRD-PARTY-TOKEN'),
    () => json({ success: false, message: 'SENSITIVE-THIRD-PARTY-TOKEN' }),
    () => json({ success: true, data: { secret: 'x'.repeat(1024 * 1024 + 1) } }),
    () => new Response('{}', { headers: { 'content-length': String(1024 * 1024 + 1) } }),
  ]) {
    const client = createNewApiClient({ fetchImpl: async () => response() });
    await assert.rejects(client.balance(account()), e => e.name === 'NewApiError' && !e.message.includes('SENSITIVE') && !e.message.includes('test-only-token'));
  }
});

test('network exceptions use safe errors', async () => {
  const client = createNewApiClient({ fetchImpl: async () => { throw new Error('SENSITIVE request header'); } });
  await assert.rejects(client.balance(account()), e => e.name === 'NewApiError' && !e.message.includes('SENSITIVE'));
});

test('15 second deadline aborts requests even when injected fetch does not settle', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal;
  const client = createNewApiClient({ fetchImpl: async (_url, init) => { signal = init.signal; return new Promise(() => {}); } });
  const pending = client.balance(account());
  t.mock.timers.tick(15000);
  await assert.rejects(pending, e => e.code === 'timeout');
  assert.equal(signal.aborted, true);
});

test('deadline also bounds a stalled streamed response body', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let started; const ready = new Promise(resolve => { started = resolve; });
  const client = createNewApiClient({ fetchImpl: async () => new Response(new ReadableStream({ pull() { started(); return new Promise(() => {}); } })) });
  const pending = client.balance(account());
  await ready; t.mock.timers.tick(15000);
  await assert.rejects(pending, e => e.code === 'timeout');
});

test('local redirect never forwards credentials to target server', async t => {
  let targetCalls = 0;
  const target = createServer((_req, res) => { targetCalls++; res.end('{}'); });
  const origin = createServer((_req, res) => { res.writeHead(302, { Location: `http://127.0.0.1:${target.address().port}/capture` }); res.end(); });
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve));
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await Promise.all([new Promise(resolve => origin.close(resolve)), new Promise(resolve => target.close(resolve))]); });
  const client = createNewApiClient();
  await assert.rejects(client.balance(account({ siteUrl: `http://127.0.0.1:${origin.address().port}` })), e => e.code === 'redirect');
  assert.equal(targetCalls, 0);
});

test('checkin verifies self identity before any state-changing request', async () => {
  const calls = [];
  const client = createNewApiClient({ fetchImpl: async (url, init) => { calls.push({ url: String(url), method: init.method }); return json(self({ id: 456 })); } });
  await assert.rejects(client.checkin(account({ authMode: 'cookie' })));
  assert.equal(calls.some(call => call.method === 'POST'), false);
});

test('disabled checkin never sends a request', async () => {
  let calls = 0;
  const client = createNewApiClient({ fetchImpl: async () => { calls++; return json(self()); } });
  await assert.rejects(client.checkin(account({ checkinEnabled: false })));
  assert.equal(calls, 0);
});

function checkinFixture({ profile = self(), status = {}, stats = {}, posted, postError } = {}) {
  const calls = [];
  const client = createNewApiClient({ now: () => new Date(instant), fetchImpl: async (url, init) => {
    calls.push({ url, ...init });
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/self')) return json(profile);
    if (parsed.pathname.endsWith('/status')) return json({ success: true, data: { checkin_enabled: true, turnstile_check: false, ...status } });
    if (init.method === 'GET') return json({ success: true, data: { enabled: true, min_quota: 0, max_quota: 100, stats: { checked_in_today: false, records: [], ...stats } } });
    if (postError) throw postError;
    return json(posted ?? { success: true, data: { checkin_date: '2026-11-07', quota_awarded: 0 } });
  } });
  return { client, calls };
}

test('a verified New API account can check in even if self omits balance counters', async () => {
  const { client, calls } = checkinFixture({ profile: { success: true, data: { id: 123, quota: 50 } } });
  const result = await client.checkin(account({ authMode: 'cookie' }));
  assert.equal(result.state, 'success');
  assert.equal(calls.filter(call => call.method === 'POST').length, 1);
  await assert.rejects(client.balance(account({ authMode: 'cookie' })), { code: 'response' });
});

test('official checkin reads month state, posts empty JSON and uses exact site reward/date', async () => {
  const { client, calls } = checkinFixture();
  const result = await client.checkin(account());
  assert.equal(result.state, 'success');
  assert.equal(result.date, '2026-11-07');
  assert.equal(result.rewardQuota, 0);
  assert.equal(result.checkedAt, instant);
  assert.ok(calls.some(call => call.url.endsWith('/api/user/checkin?month=2026-11')));
  const post = calls.find(call => call.method === 'POST');
  assert.equal(post.body, '{}');
  assert.equal(post.url, 'https://site.example.invalid/base/api/user/checkin');
  assert.equal(new Headers(post.headers).get('New-Api-User'), '123');
  assert.equal(calls[0].url.endsWith('/api/user/self'), true);
});

test('authoritative checked_in_today skips POST and reports reward/date from records', async () => {
  const { client, calls } = checkinFixture({ stats: { checked_in_today: true, records: [{ checkin_date: '2026-11-05', quota_awarded: 10 }, { checkin_date: '2026-11-07', quota_awarded: 25 }] } });
  const result = await client.checkin(account());
  assert.equal(result.state, 'already');
  assert.equal(result.date, '2026-11-07');
  assert.equal(result.rewardQuota, 25);
  assert.equal(calls.some(call => call.method === 'POST'), false);
});

test('Turnstile and disabled site return safe states without sending POST', async () => {
  for (const [status, expected] of [[{ turnstile_check: true }, 'requires_verification'], [{ checkin_enabled: false }, 'disabled']]) {
    const { client, calls } = checkinFixture({ status });
    assert.equal((await client.checkin(account())).state, expected);
    assert.equal(calls.some(call => call.method === 'POST'), false);
  }
});

test('explicit Turnstile response uses same-site query and never body', async () => {
  const { client, calls } = checkinFixture({ status: { turnstile_check: true } });
  await client.checkin(account(), { turnstileToken: 'test-only-verification' });
  const post = calls.find(call => call.method === 'POST');
  assert.equal(new URL(post.url).searchParams.get('turnstile'), 'test-only-verification');
  assert.equal(post.body, '{}');
  await assert.rejects(client.checkin(account(), { turnstileToken: 'bad\nvalue' }), { status: 400 });
});

test('success:false on POST is confirmed as already checked by GET, never retried', async () => {
  let posts = 0;
  const client = createNewApiClient({ now: () => new Date(instant), fetchImpl: async (url, init) => {
    if (url.endsWith('/self')) return json(self());
    if (url.endsWith('/status')) return json({ success: true, data: { checkin_enabled: true, turnstile_check: false } });
    if (init.method === 'POST') { posts++; return json({ success: false, message: 'SENSITIVE not exposed' }); }
    return json({ success: true, data: { enabled: true, stats: { checked_in_today: posts > 0, records: posts ? [{ checkin_date: '2026-11-06', quota_awarded: 15 }] : [] } } });
  } });
  const result = await client.checkin(account());
  assert.equal(result.state, 'already');
  assert.equal(result.rewardQuota, 15);
  assert.equal(posts, 1);
  assert.equal(JSON.stringify(result).includes('SENSITIVE'), false);
});

test('ambiguous POST network failure never retries and exposes only safe uncertainty', async () => {
  const { client, calls } = checkinFixture({ postError: new Error('SENSITIVE upstream') });
  await assert.rejects(client.checkin(account()), e => e.code === 'ambiguous' && !e.message.includes('SENSITIVE'));
  assert.equal(calls.filter(call => call.method === 'POST').length, 1);
});

test('unsupported successful reward fields stay unknown, rather than being guessed', async () => {
  const { client } = checkinFixture({ posted: { success: true, data: { reward: 999, quota: 50 } } });
  const result = await client.checkin(account());
  assert.equal(result.state, 'success');
  assert.equal(result.rewardQuota, null);
  assert.equal(result.date, '2026-11-06');
});

test('token checkin permission refusal explains cookie limitation without leaking upstream body', async () => {
  const { client } = checkinFixture({ posted: { success: false, message: 'SENSITIVE invalid access token scope' } });
  await assert.rejects(client.checkin(account()), e => e.code === 'cookie_required' && !e.message.includes('SENSITIVE'));
});
