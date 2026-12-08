import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as immediate, setTimeout as delay } from 'node:timers/promises';
import { AccountValidationError } from '../src/account-errors.mjs';
import {
  createSub2ApiClient, normalizeSub2ApiConfig, isSub2ApiAccount, safeSub2ApiMessage, Sub2ApiError,
} from '../src/sub2api.mjs';

const templates = ['panel', 'custom', 'redeem'];
const oldAccess = 'web.access.original';
const oldRefresh = 'web.refresh.original';
const newAccess = 'web.access.rotated';
const newRefresh = 'web.refresh.rotated';
const credentials = { accessToken: newAccess, refreshToken: newRefresh };
const account = (template = 'panel', extra = {}) => ({
  name: 'Sub2API test', siteType: 'sub2api', sub2apiTemplate: template,
  siteUrl: 'https://checkin.example.test/root', username: 'member@example.test',
  accessToken: oldAccess, ...extra,
});
const unchecked = template => template === 'panel' ? { claimed_today: false }
  : template === 'custom' ? { checked_in: false, can_checkin: true } : { checked_in: false };
const checked = template => template === 'panel' ? { claimed_today: true } : { checked_in: true };
const json = (payload, status = 200) => new Response(JSON.stringify(payload), {
  status, headers: { 'Content-Type': 'application/json' },
});
const ok = data => json({ code: 0, data });
const statusOk = template => ok(unchecked(template));
const reward = (template, amount = '0.25') => template === 'redeem' ? { reward: amount } : { amount };

function scripted(steps, options = {}) {
  const calls = [];
  const pending = [...steps];
  const client = createSub2ApiClient({
    now: () => new Date('2026-12-31T16:01:00.000Z'),
    ...options,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      assert.ok(pending.length, `Unexpected request: ${init.method} ${url}`);
      const next = pending.shift();
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? next(url, init) : next;
    },
  });
  return { client, calls, pending };
}

const errorCode = code => error => error instanceof Sub2ApiError && error.code === code;
const isBun = Boolean(process.versions.bun);

async function runCase(t, name, fn) {
  if (!isBun) return t.test(name, fn);
  // Bun 1.2 cannot nest node:test tests; every case still runs with its original assertions.
  try { await fn(); }
  catch (error) {
    if (error instanceof Error) error.message = `${name}: ${error.message}`;
    throw error;
  }
}

function deadlineTimers(t) {
  try {
    const timers = t.mock?.timers;
    if (typeof timers?.enable !== 'function' || typeof timers?.tick !== 'function') return null;
    timers.enable({ apis: ['setTimeout'] });
    return timers;
  } catch (error) {
    if (isBun && (error?.code === 'ERR_NOT_IMPLEMENTED' || error?.name === 'NotImplementedError')) return null;
    throw error;
  }
}

function assertRealDeadline(startedAt) {
  const elapsed = performance.now() - startedAt;
  assert.ok(elapsed >= 14900 && elapsed < 20000, `Expected a 15 second deadline; observed ${elapsed} ms`);
}

for (const template of templates) {
  test(`${template}: exact API root, paths, UTC+8 month, bodyless Bearer claims and fixed UA`, async () => {
    const { client, calls, pending } = scripted([
      statusOk(template), ok({ ...reward(template), checkin_date: '2027-01-01' }),
    ]);
    const result = await client.checkin(account(template, {
      userId: 'unrelated-user', cookie: 'ignored-cookie', password: 'ignored-login-secret', sub2apiUserAgent: 'ignored-agent',
      sub2apiLoginUrl: 'https://login.example.test/sign-in', quotaPerUnit: 1,
    }));
    assert.deepEqual(result, { state: 'success', date: '2027-01-01', rewardQuota: 250000 });
    const path = template === 'panel' ? '/api/v1/user/checkin'
      : template === 'custom' ? '/api/checkin' : '/api/v1/redeem/checkin';
    const statusPath = template === 'custom' ? `${path}/status`
      : template === 'redeem' ? `${path}?month=2027-01&page=1&page_size=1` : path;
    assert.equal(calls[0].url, `https://checkin.example.test/root${statusPath}`);
    assert.equal(calls[1].url, `https://checkin.example.test/root${path}`);
    assert.equal(calls[0].init.method, 'GET');
    assert.equal(calls[1].init.method, 'POST');
    for (const { init } of calls) {
      const headers = new Headers(init.headers);
      assert.equal(headers.get('authorization'), `Bearer ${oldAccess}`);
      assert.equal(headers.get('user-agent'), 'opencode/1.19.6');
      assert.equal(headers.get('accept'), 'application/json');
      assert.equal(headers.has('cookie'), false);
      assert.equal(headers.has('new-api-user'), false);
      assert.equal(headers.has('content-type'), false);
      assert.equal(Object.hasOwn(init, 'body'), false);
      assert.equal(init.redirect, 'manual');
      assert.equal(init.credentials, 'omit');
      assert.equal(init.referrerPolicy, 'no-referrer');
      assert.ok(init.signal instanceof AbortSignal);
    }
    assert.equal(pending.length, 0);
  });

  test(`${template}: already and disabled status never submits a claim`, async t => {
    for (const [name, data, state] of [
      ['already', { ...checked(template), ...reward(template, 0) }, 'already'],
      ['disabled', { enabled: false }, 'disabled'],
      ...(template === 'custom' ? [
        ['custom already precedes can_checkin false', { checked_in: true, can_checkin: false }, 'already'],
        ['custom not allowed', { checked_in: false, can_checkin: false }, 'disabled'],
      ] : []),
    ]) {
      await runCase(t, name, async () => {
        const { client, calls } = scripted([ok(data)]);
        assert.equal((await client.checkin(account(template))).state, state);
        assert.equal(calls.length, 1);
      });
    }
  });

  test(`${template}: status business failures and malformed flags cannot become unchecked`, async t => {
    const badData = [
      {}, { enabled: 'true', ...unchecked(template) }, { enabled: null, ...unchecked(template) },
      template === 'panel' ? { claimed_today: 'false' } : { checked_in: 0, can_checkin: true },
      template === 'panel' ? { checked_in: false } : { claimed_today: false, can_checkin: true },
      ...(template === 'custom' ? [{ checked_in: false }, { checked_in: false, can_checkin: 'true' }] : []),
    ];
    for (const data of badData) {
      await runCase(t, JSON.stringify(data), async () => {
        const { client, calls } = scripted([ok(data)]);
        await assert.rejects(client.checkin(account(template)), errorCode('response'));
        assert.equal(calls.length, 1);
      });
    }
    for (const code of [1, 409, 500, null, false]) {
      await runCase(t, `business code ${String(code)}`, async () => {
        const { client, calls } = scripted([json({ code, data: unchecked(template) })]);
        await assert.rejects(client.checkin(account(template)), errorCode('checkin'));
        assert.equal(calls.length, 1);
      });
    }
    for (const payload of [null, [], 'not a status', { code: 0, data: null }, { code: 0, data: [] }]) {
      await runCase(t, `invalid payload ${JSON.stringify(payload)}`, async () => {
        const { client, calls } = scripted([json(payload)]);
        await assert.rejects(client.checkin(account(template)), errorCode('response'));
        assert.equal(calls.length, 1);
      });
    }
  });

  test(`${template}: accepts direct payloads and string zero envelopes`, async () => {
    const { client } = scripted([json(unchecked(template)), json({ code: '0', data: reward(template) })]);
    assert.equal((await client.checkin(account(template))).rewardQuota, 250000);
  });

  test(`${template}: claim business failure stays failure with no replay`, async () => {
    const { client, calls } = scripted([statusOk(template), json({ code: 12, message: 'not allowed', data: reward(template) })]);
    await assert.rejects(client.checkin(account(template)), errorCode('checkin'));
    assert.equal(calls.length, 2);
  });

  test(`${template}: authentication and server failures never count as duplicate claims`, async t => {
    const duplicate = { reason: 'CHECKIN_ALREADY_CLAIMED', message: 'already checked in / 已签到 / 已领取' };
    for (const [status, code] of [[401, 'auth'], [403, 'auth'], [500, 'ambiguous'], [503, 'ambiguous']]) {
      await runCase(t, `HTTP ${status}`, async () => {
        const { client, calls } = scripted([statusOk(template), json({ code: 409, ...duplicate }, status)]);
        await assert.rejects(client.checkin(account(template, { refreshToken: oldRefresh })), errorCode(code));
        assert.equal(calls.length, 2);
      });
    }
    for (const [businessCode, code] of [[401, 'auth'], [403, 'auth'], [500, 'checkin']]) {
      await runCase(t, `business ${businessCode}`, async () => {
        const { client, calls } = scripted([statusOk(template), json({ code: businessCode, ...duplicate })]);
        await assert.rejects(client.checkin(account(template)), errorCode(code));
        assert.equal(calls.length, 2);
      });
    }
  });
}

test('template-specific duplicate contracts', async t => {
  const cases = [
    ['panel', 200, { code: 409, reason: 'CHECKIN_ALREADY_CLAIMED' }],
    ['panel', 400, { reason: 'CHECKIN_ALREADY_CLAIMED' }],
    ['panel', 409, { reason: 'CHECKIN_ALREADY_CLAIMED' }],
    ['custom', 200, { code: 409 }],
    ['custom', 200, { code: '409' }],
    ['custom', 400, { reason: 'CHECKIN_ALREADY_CLAIMED' }],
    ['custom', 409, null],
    ['redeem', 409, null],
    ['redeem', 200, { code: 409, message: 'conflict' }],
    ['redeem', 200, { code: '409', message: 'conflict' }],
    ['redeem', 200, { code: 1, message: 'Already checked in today' }],
    ['redeem', 400, { message: '今日已签到' }],
    ['redeem', 200, { code: 1, message: '奖励已领取' }],
    ['redeem', 200, { reason: 'already' }],
  ];
  for (const [template, status, payload] of cases) {
    await runCase(t, `${template} HTTP ${status} ${JSON.stringify(payload)}`, async () => {
      const { client, calls } = scripted([
        statusOk(template), payload === null ? new Response('', { status }) : json(payload, status),
      ]);
      assert.equal((await client.checkin(account(template))).state, 'already');
      assert.equal(calls.length, 2);
    });
  }
  for (const [template, status, payload, code] of [
    ['panel', 409, { message: 'already checked in' }, 'http'],
    ['custom', 200, { code: 1, message: 'already checked in' }, 'checkin'],
    ['redeem', 200, { code: 1, message: 'This user already has an expired token' }, 'checkin'],
    ['redeem', 400, { code: 400, message: 'already failed validation' }, 'http'],
  ]) {
    await runCase(t, `${template} rejects unrelated already text`, async () => {
      const { client } = scripted([statusOk(template), json(payload, status)]);
      await assert.rejects(client.checkin(account(template)), errorCode(code));
    });
  }
});

test('HTTP 409 still respects explicit business failures and challenge responses', async t => {
  for (const template of ['custom', 'redeem']) {
    for (const businessCode of [401, 403, 500, 503]) {
      await runCase(t, `${template} HTTP 409 business ${businessCode}`, async () => {
        const { client, calls } = scripted([statusOk(template), json({
          code: businessCode, reason: 'CHECKIN_ALREADY_CLAIMED', message: 'already checked in / 已签到',
        }, 409)]);
        await assert.rejects(client.checkin(account(template)), errorCode('http'));
        assert.equal(calls.length, 2);
      });
    }
    await runCase(t, `${template} HTTP 409 clear challenge`, async () => {
      const { client } = scripted([statusOk(template), new Response('<div class="cf-turnstile"></div>', { status: 409 })]);
      await assert.rejects(client.checkin(account(template)), errorCode('turnstile'));
    });
    await runCase(t, `${template} HTTP 409 without a body`, async () => {
      const { client } = scripted([statusOk(template), new Response(null, { status: 409 })]);
      assert.equal((await client.checkin(account(template))).state, 'already');
    });
  }
});

test('non-JSON HTTP status handling precedes JSON parsing', async t => {
  for (const [status, code] of [[401, 'auth'], [403, 'auth'], [400, 'http'], [500, 'http']]) {
    await runCase(t, `status HTTP ${status}`, async () => {
      const { client, calls } = scripted([new Response('<html>not JSON</html>', { status })]);
      await assert.rejects(client.checkin(account()), errorCode(code));
      assert.equal(calls.length, 1);
    });
  }
  const { client, calls } = scripted([new Response('<html>missing</html>', { status: 404 })]);
  assert.deepEqual(await client.checkin(account()), { state: 'disabled', date: null, rewardQuota: null });
  assert.equal(calls.length, 1);
});

test('only status HTTP 401 refreshes, using unauthenticated JSON and rotating credentials', async () => {
  const { client, calls } = scripted([
    new Response('expired token', { status: 401 }),
    ok({ access_token: newAccess, refresh_token: newRefresh }),
    statusOk('panel'), ok({ amount: '0.25' }),
  ]);
  const result = await client.checkin(account('panel', { refreshToken: oldRefresh, proxyUrl: 'http://127.0.0.1:8899' }));
  assert.deepEqual(result, { state: 'success', date: null, rewardQuota: 250000, credentials });
  assert.equal(Object.hasOwn(result, 'accessToken'), false);
  assert.equal(Object.hasOwn(result, 'refreshToken'), false);
  assert.equal(calls[1].url, 'https://checkin.example.test/root/api/v1/auth/refresh');
  assert.equal(calls[1].init.method, 'POST');
  const refreshHeaders = new Headers(calls[1].init.headers);
  assert.equal(refreshHeaders.has('authorization'), false);
  assert.equal(refreshHeaders.has('cookie'), false);
  assert.equal(refreshHeaders.has('new-api-user'), false);
  assert.equal(refreshHeaders.get('content-type'), 'application/json');
  assert.deepEqual(JSON.parse(calls[1].init.body), { refresh_token: oldRefresh });
  assert.equal(calls[2].url, calls[0].url);
  assert.equal(calls[2].init.headers.Authorization, `Bearer ${newAccess}`);
  assert.equal(calls[3].init.headers.Authorization, `Bearer ${newAccess}`);
  for (const { init } of calls) assert.equal(init.proxy, 'http://127.0.0.1:8899');
});

test('refresh accepts an omitted refresh_token and preserves the existing one', async () => {
  const { client } = scripted([
    new Response('', { status: 401 }), ok({ access_token: newAccess }), ok({ claimed_today: true }),
  ]);
  assert.deepEqual((await client.checkin(account('panel', { refreshToken: oldRefresh }))).credentials,
    { accessToken: newAccess, refreshToken: oldRefresh });
});

test('refresh is attempted once and persisted even if the retried status is unauthorized', async () => {
  const { client, calls } = scripted([
    new Response('', { status: 401 }), ok({ access_token: newAccess, refresh_token: newRefresh }),
    new Response('', { status: 401 }),
  ]);
  await assert.rejects(client.checkin(account('panel', { refreshToken: oldRefresh })), error => {
    assert.equal(error.code, 'auth');
    assert.deepEqual(error.credentials, credentials);
    return true;
  });
  assert.equal(calls.length, 3);
});

test('status business auth failure, HTTP 403, and missing refresh token do not refresh', async t => {
  for (const [response, code] of [
    [json({ code: 401, data: { claimed_today: false } }), 'auth'],
    [new Response('', { status: 403 }), 'auth'],
    [new Response('', { status: 401 }), 'auth'],
  ]) {
    await runCase(t, code, async () => {
      const { client, calls } = scripted([response]);
      await assert.rejects(client.checkin(account('panel', {
        refreshToken: response.status === 401 ? '' : oldRefresh,
      })), errorCode(code));
      assert.equal(calls.length, 1);
    });
  }
});

test('refresh validates both HTTP and envelope and refuses malformed token rotations', async t => {
  const responses = [
    json({ code: 0, data: { access_token: newAccess } }, 400),
    json({ code: 7, data: { access_token: newAccess } }),
    json({ code: null, data: { access_token: newAccess } }),
    ok({}), ok({ access_token: '' }), ok({ access_token: 'sk-model-key' }),
    ok({ access_token: `${newAccess}\n` }), ok({ access_token: 'a'.repeat(16385) }),
    ok({ access_token: newAccess, refresh_token: false }),
    ok({ access_token: newAccess, refresh_token: '' }),
    ok({ access_token: newAccess, refresh_token: `${newRefresh}\n` }),
    new Response('<html>expired</html>', { status: 401 }),
    new Response('not JSON'),
  ];
  for (const [index, response] of responses.entries()) {
    await runCase(t, `invalid rotation ${index + 1}`, async () => {
      const { client, calls } = scripted([new Response('', { status: 401 }), response]);
      await assert.rejects(client.checkin(account('panel', { refreshToken: oldRefresh })), error => {
        assert.equal(error.code, 'refresh');
        assert.equal(Object.hasOwn(error, 'credentials'), false);
        return true;
      });
      assert.equal(calls.length, 2);
    });
  }
});

test('rotated credentials survive every later status or claim outcome', async t => {
  const cases = [
    ['status business failure', () => [json({ code: 3 })], 'checkin'],
    ['status malformed', () => [new Response('not JSON')], 'response'],
    ['status network', () => [new Error('network failed with secret')], 'network'],
    ['claim auth', () => [statusOk('panel'), new Response('', { status: 401 })], 'auth'],
    ['claim business failure', () => [statusOk('panel'), json({ code: 3 })], 'checkin'],
    ['claim network', () => [statusOk('panel'), new Error('network failed with secret')], 'ambiguous'],
    ['claim malformed', () => [statusOk('panel'), new Response('not JSON')], 'ambiguous'],
    ['claim 5xx', () => [statusOk('panel'), new Response('', { status: 503 })], 'ambiguous'],
    ['claim turnstile', () => [statusOk('panel'), json({ reason: 'TURNSTILE_REQUIRED' }, 403)], 'turnstile'],
  ];
  for (const [name, rest, code] of cases) {
    await runCase(t, name, async () => {
      const { client, calls } = scripted([
        new Response('', { status: 401 }), ok({ access_token: newAccess, refresh_token: newRefresh }), ...rest(),
      ]);
      await assert.rejects(client.checkin(account('panel', { refreshToken: oldRefresh })), error => {
        assert.equal(error.code, code);
        assert.deepEqual(error.credentials, credentials);
        assert.equal(error.message.includes(newAccess), false);
        assert.equal(error.message.includes(newRefresh), false);
        assert.equal(safeSub2ApiMessage(error).includes('secret'), false);
        return true;
      });
      assert.equal(calls.filter(call => call.url.endsWith('/auth/refresh')).length, 1);
      assert.equal(calls.filter(call => call.init.method === 'POST' && !call.url.endsWith('/auth/refresh')).length, name.startsWith('claim') ? 1 : 0);
    });
  }
  for (const response of [ok({ claimed_today: true }), ok({ enabled: false }), new Response('', { status: 404 })]) {
    await runCase(t, 'non-claim result also saves rotation', async () => {
      const { client } = scripted([
        new Response('', { status: 401 }), ok({ access_token: newAccess, refresh_token: newRefresh }), response,
      ]);
      assert.deepEqual((await client.checkin(account('panel', { refreshToken: oldRefresh }))).credentials, credentials);
    });
  }
});

test('claim transport and malformed response failures are ambiguous, explicit 4xx stays error', async t => {
  const cases = [
    [() => new Error('request failed with private token'), 'ambiguous'],
    [() => new Response('not JSON'), 'ambiguous'],
    [() => json({}), 'ambiguous'],
    [() => json(null), 'ambiguous'],
    [() => ok({ claimed_today: false }), 'ambiguous'],
    [() => new Response('', { status: 503 }), 'ambiguous'],
    [() => new Response('bad request', { status: 400 }), 'http'],
    [() => new Response('not found', { status: 404 }), 'http'],
    [() => new Response('rate limited', { status: 429 }), 'http'],
    [() => new Response(new ReadableStream({ start(controller) { controller.error(new Error('read failed')); } })), 'ambiguous'],
  ];
  for (const [index, [response, code]] of cases.entries()) {
    await runCase(t, `failure ${index + 1}`, async () => {
      const { client, calls } = scripted([statusOk('panel'), response()]);
      await assert.rejects(client.checkin(account('panel', { refreshToken: oldRefresh })), errorCode(code));
      assert.equal(calls.length, 2);
    });
  }
});

test('clear challenge markers require verification; generic verification text does not', async t => {
  for (const response of [
    new Response('<script src="/cdn-cgi/challenge-platform/x"></script>', { status: 403 }),
    json({ reason: 'TURNSTILE_REQUIRED' }, 403),
    json({ code: 7, message: 'captcha verification required' }),
    new Response('', { headers: { 'cf-mitigated': 'challenge' } }),
  ]) {
    await runCase(t, 'challenge', async () => {
      const { client, calls } = scripted([response]);
      await assert.rejects(client.checkin(account()), errorCode('turnstile'));
      assert.equal(calls.length, 1);
    });
  }
  const { client } = scripted([json({ code: 4, message: 'please verify your account email; Cloudflare proxy' })]);
  await assert.rejects(client.checkin(account()), errorCode('checkin'));
});

test('redirects stop without forwarding credentials or replaying the claim', async t => {
  for (const claim of [false, true]) {
    for (const type of ['302', 'redirected', 'different response URL']) {
      await runCase(t, `${claim ? 'claim' : 'status'} ${type}`, async () => {
        const response = type === '302' ? new Response('', { status: 302, headers: { Location: 'https://other.example.test/' } })
          : ok({ amount: 1 });
        if (type === 'redirected') Object.defineProperty(response, 'redirected', { value: true });
        if (type === 'different response URL') Object.defineProperty(response, 'url', { value: 'https://other.example.test/' });
        const { client, calls } = scripted(claim ? [statusOk('panel'), response] : [response]);
        await assert.rejects(client.checkin(account()), errorCode('redirect'));
        assert.equal(calls.length, claim ? 2 : 1);
        assert.equal(calls.at(-1).init.redirect, 'manual');
      });
    }
  }
});

test('bounded streaming cancels oversized bodies and accepts exactly 1 MiB', async t => {
  for (const claim of [false, true]) {
    await runCase(t, claim ? 'oversized claim is ambiguous' : 'oversized status is response error', async () => {
      let cancelled = false;
      const stream = new ReadableStream({
        pull(controller) { controller.enqueue(new Uint8Array(600 * 1024)); },
        cancel() { cancelled = true; },
      });
      const response = new Response(stream);
      response.text = () => { throw new Error('unbounded text() must not be used'); };
      const { client } = scripted(claim ? [statusOk('panel'), response] : [response]);
      await assert.rejects(client.checkin(account()), errorCode(claim ? 'ambiguous' : 'response'));
      assert.equal(cancelled, true);
    });
  }
  const base = { code: 0, data: { claimed_today: true }, padding: '' };
  base.padding = 'x'.repeat(1024 * 1024 - Buffer.byteLength(JSON.stringify(base)));
  const { client } = scripted([json(base)]);
  assert.equal((await client.checkin(account())).state, 'already');
});

test('15 second deadline rejects fetch that ignores abort, and cancels its late response', { timeout: 25000 }, async t => {
  const timers = deadlineTimers(t);
  let resolveFetch;
  let signal;
  let cancelled = false;
  const late = new Response(new ReadableStream({ cancel() { cancelled = true; } }));
  const client = createSub2ApiClient({ fetchImpl: async (_url, init) => {
    signal = init.signal;
    return new Promise(resolve => { resolveFetch = resolve; });
  } });
  const startedAt = performance.now();
  const operation = client.checkin(account());
  const rejection = assert.rejects(operation, errorCode('timeout'));
  if (timers) timers.tick(14999);
  else await delay(14000);
  assert.equal(signal.aborted, false);
  if (timers) timers.tick(1);
  await rejection;
  if (!timers) assertRealDeadline(startedAt);
  assert.equal(signal.aborted, true);
  resolveFetch(late);
  await immediate();
  assert.equal(cancelled, true);
});

test('claim deadline cancels a stalled response reader and never retries', { timeout: 25000 }, async t => {
  const timers = deadlineTimers(t);
  let cancelled = false;
  let ready;
  const started = new Promise(resolve => { ready = resolve; });
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('{"code":0,"data":')); },
    cancel() { cancelled = true; },
  }));
  const { client, calls } = scripted([statusOk('panel'), () => { ready(); return response; }]);
  const startedAt = performance.now();
  const rejection = assert.rejects(client.checkin(account()), errorCode('ambiguous'));
  await started;
  await immediate();
  assert.equal(calls[1].init.signal.aborted, false);
  if (timers) timers.tick(15000);
  await rejection;
  if (!timers) assertRealDeadline(startedAt);
  assert.equal(cancelled, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].init.signal.aborted, true);
});

test('reward quotas retain six decimal places without rounding fractional credits away', async t => {
  for (const template of templates) {
    for (const [amount, quota] of [
      [0, 0], ['0.25', 250000], [1.000001, 1000001], ['123.456789', 123456789],
      [0.1 + 0.2, 300000], ['1e-6', 1],
      [-1, null], ['-0.25', null], [0.1234567, null], ['0.0000001', null],
      ['not a number', null], ['0x10', null], [true, null], [null, null], [1e20, null],
    ]) {
      await runCase(t, `${template} ${String(amount)}`, async () => {
        const { client } = scripted([statusOk(template), ok(reward(template, amount))]);
        const result = await client.checkin(account(template, { quotaPerUnit: 1 }));
        assert.equal(result.rewardQuota, quota);
        assert.equal(result.state, 'success');
      });
    }
  }
});

test('invalid or absent dates stay null for the account manager fallback', async t => {
  for (const [date, expected] of [
    ['2024-02-29', '2024-02-29'], ['2026-02-29', null], ['2026-02-30', null],
    ['2026-13-01', null], ['2026-01-01T00:00:00Z', null], ['', null], [undefined, null],
  ]) {
    await runCase(t, String(date), async () => {
      const { client } = scripted([statusOk('panel'), ok({ amount: 0, checkin_date: date })]);
      assert.equal((await client.checkin(account())).date, expected);
    });
  }
});

test('manual repeats read fresh site status without querying balance', async () => {
  const { client, calls } = scripted([ok({ claimed_today: true }), statusOk('panel'), ok({ amount: 1 })]);
  assert.equal(client.supportsBalance, true);
  assert.equal(client.authoritativeCheckinDay, true);
  assert.equal((await client.checkin(account())).state, 'already');
  assert.equal((await client.checkin(account())).state, 'success');
  assert.equal(calls.length, 3);
});

test('normalization fixes token auth, identity and scale while permitting blank-preserve or clear', async () => {
  const normalized = normalizeSub2ApiConfig(account('panel', {
    name: '  Account  ', username: ' member@example.test ', siteUrl: 'https://checkin.example.test/root///',
    userId: { ignored: true }, cookie: { ignored: true }, password: { ignored: true },
    accessToken: '', refreshToken: '', quotaPerUnit: 1,
    sub2apiLoginUrl: 'https://checkin.example.test/login?next=home#form',
    schedule: { enabled: true, time: '08:45', timeZone: 'Asia/Shanghai' },
  }));
  assert.equal(normalized.name, 'Account');
  assert.equal(normalized.username, 'member@example.test');
  assert.equal(normalized.siteUrl, 'https://checkin.example.test/root');
  assert.equal(normalized.sub2apiLoginUrl, 'https://checkin.example.test/login?next=home#form');
  assert.equal(normalized.authMode, 'token');
  assert.equal(normalized.userId, '');
  assert.equal(normalized.cookie, '');
  assert.equal(normalized.password, '');
  assert.equal(normalized.accessToken, '');
  assert.equal(normalized.refreshToken, '');
  assert.equal(normalized.quotaPerUnit, 1000000);
  assert.equal(normalized.unit, 'credits');
  assert.deepEqual(normalized.schedule, { enabled: true, time: '08:45', timeZone: 'Asia/Shanghai' });
  assert.equal(normalizeSub2ApiConfig(account('redeem')).unit, 'CNY');
  assert.equal(isSub2ApiAccount(normalized), true);
  assert.equal(isSub2ApiAccount(null), false);
  const { client, calls } = scripted([]);
  await assert.rejects(client.checkin(normalized), errorCode('credentials'));
  assert.equal(calls.length, 0);
});

test('validation rejects incompatible credentials, unsafe URLs, proxies, malformed fields and schedules', async t => {
  const cases = [
    ['name', ''], ['name', '  '], ['username', ''], ['username', '  '], ['username', 123],
    ['siteType', 'newapi'], ['sub2apiTemplate', 'unknown'],
    ['authMode', 'cookie'], ['authMode', 'password'], ['authMode', null],
    ['accessToken', 'sk-model-key'], ['accessToken', 'a'.repeat(16385)], ['accessToken', `${oldAccess}\n`],
    ['refreshToken', 'a'.repeat(16385)], ['refreshToken', `${oldRefresh}\u0085`], ['accessToken', null],
    ['siteUrl', 'http://remote.example.test'], ['siteUrl', 'https://user:secret@checkin.example.test'],
    ['siteUrl', 'https://checkin.example.test/?'], ['siteUrl', 'https://checkin.example.test/#'],
    ['siteUrl', 'https://checkin.example.test/%0a'], ['siteUrl', 'https://checkin.example.test/\\evil'],
    ['sub2apiLoginUrl', 'http://remote.example.test/login'], ['sub2apiLoginUrl', 'javascript:alert(1)'],
    ['proxyUrl', 'https://127.0.0.1:8899'], ['proxyUrl', 'socks5://127.0.0.1:8899'],
    ['proxyUrl', 'http://user:secret@127.0.0.1:8899'], ['proxyUrl', 'http://127.0.0.1:8899/path'],
    ['proxyUrl', 'http://127.0.0.1:8899/?a=1'], ['proxyUrl', 'http://127.0.0.1:8899/#'],
    ['enabled', 'true'], ['checkinEnabled', 1], ['unit', ''],
    ['schedule', { enabled: true, time: '25:00', timeZone: 'UTC' }, 'schedule.time'],
    ['schedule', { enabled: true, time: '08:00', timeZone: 'Invalid/Zone' }, 'schedule.timeZone'],
  ];
  for (const [field, value, errorField = field] of cases) {
    await runCase(t, `${field} ${typeof value === 'string' ? value.slice(0, 70) : JSON.stringify(value)}`, () => {
      assert.throws(() => normalizeSub2ApiConfig(account('panel', { [field]: value })), error => {
        assert.ok(error instanceof AccountValidationError);
        assert.ok(Object.hasOwn(error.fields, errorField));
        assert.equal(error.message.includes(oldAccess), false);
        return true;
      });
    });
  }
  for (const value of [null, [], 'account']) assert.throws(() => normalizeSub2ApiConfig(value), AccountValidationError);
});

test('loopback HTTP and credential-free HTTP proxies are accepted; disabled accounts never fetch', async t => {
  for (const siteUrl of ['http://localhost:8080/api-root', 'http://127.0.0.1:8080', 'http://127.0.0.2:8080', 'http://[::1]:8080']) {
    await runCase(t, siteUrl, () => {
      assert.equal(normalizeSub2ApiConfig(account('panel', { siteUrl })).siteUrl, siteUrl);
    });
  }
  assert.equal(normalizeSub2ApiConfig(account('panel', { proxyUrl: 'http://localhost:8899/' })).proxyUrl, 'http://localhost:8899');
  for (const flag of ['enabled', 'checkinEnabled']) {
    const { client, calls } = scripted([]);
    await assert.rejects(client.checkin(account('panel', { [flag]: false })), errorCode('disabled'));
    assert.equal(calls.length, 0);
  }
});

test('errors expose fixed safe messages without response bodies, thrown fetch details or token echoes', async () => {
  const raw = `private ${oldAccess} ${oldRefresh}`;
  const { client } = scripted([json({ code: 3, message: raw, data: { debug: raw } })]);
  await assert.rejects(client.checkin(account()), error => {
    assert.equal(safeSub2ApiMessage(error), error.message);
    assert.equal(JSON.stringify(error).includes(oldAccess), false);
    assert.equal(Object.hasOwn(error, 'payload'), false);
    assert.equal(Object.hasOwn(error, 'siteMessage'), false);
    return true;
  });
  const network = scripted([new Error(raw)]);
  await assert.rejects(network.client.checkin(account()), error => {
    assert.equal(error.code, 'network');
    assert.equal(safeSub2ApiMessage(error).includes(raw), false);
    assert.equal(error.message.includes(oldAccess), false);
    return true;
  });
  assert.equal(safeSub2ApiMessage(new Error(raw)), new Sub2ApiError('network').message);
  for (const code of ['auth', 'credentials', 'refresh', 'http', 'response', 'checkin', 'disabled', 'network', 'timeout', 'redirect', 'balance', 'turnstile', 'ambiguous']) {
    assert.equal(new Sub2ApiError(code).code, code);
    assert.equal(safeSub2ApiMessage(new Sub2ApiError(code)), new Sub2ApiError(code).message);
  }
});
