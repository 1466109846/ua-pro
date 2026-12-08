import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { startSetupServer } from '../src/setup-server.mjs';
import { CLIENT_PRESETS, DEFAULT_METADATA_TEMPLATES } from '../src/profile.mjs';

function publicInfo() {
  return {
    profile: { version: 1, upstream: { baseUrl: '', apiKey: '' } },
    configured: false,
    secrets: { apiKey: false, authorizationValue: false, actorAuthorization: false },
    variables: [],
    storagePath: 'test-profile.json',
  };
}

async function fixture(t, overrides = {}) {
  const saves = [];
  const store = {
    publicInfo: async () => publicInfo(),
    saveFromUi: async (profile, clearSecrets) => {
      saves.push({ profile, clearSecrets });
      return profile;
    },
    ...overrides,
  };
  const server = await startSetupServer({ store, shutdownDelayMs: 10000, timeoutMs: 60000 });
  t.after(() => server.close());
  return { server, saves };
}

async function raw(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { method, headers }, (response) => {
      let content = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { content += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, content }));
    });
    request.on('error', reject);
    request.end(body);
  });
}

function saveRequest(server, payload) {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: server.origin },
    body: JSON.stringify(payload),
  };
}

test('setup binds loopback with a random capability path and serves the local UI', async (t) => {
  const { server } = await fixture(t);
  const url = new URL(server.url);
  assert.equal(url.hostname, '127.0.0.1');
  assert.match(url.pathname, /^\/[A-Za-z0-9_-]{32,}\/$/);
  const page = await raw(server.url);
  assert.equal(page.status, 200);
  assert.match(page.content, /<!doctype html>/i);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.match(page.headers['content-security-policy'], /default-src 'self'/);
  assert.equal(page.headers['x-frame-options'], 'DENY');
  assert.match(page.content, /id="pro-shell"/);
  const script = await raw(new URL('ui/pro.js', server.url));
  assert.equal(script.status, 200);
  assert.match(script.headers['content-type'], /javascript/);
  const style = await raw(new URL('pro.css', server.url));
  assert.equal(style.status, 200);
});

test('the browser favicon request does not generate a console error', async (t) => {
  const { server } = await fixture(t);
  const response = await raw(new URL('/favicon.ico', server.url));
  assert.equal(response.status, 204);
});

test('config uses the redacted store API and contains no cross-origin permission headers', async (t) => {
  const { server } = await fixture(t);
  const response = await raw(new URL('api/config', server.url));
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.content), {
    ...publicInfo(), clientPresets: CLIENT_PRESETS, metadataTemplates: DEFAULT_METADATA_TEMPLATES,
    session: { mode: 'authorization', state: 'active', savedAt: null, saveStatus: true },
  });
  assert.equal(response.headers['access-control-allow-origin'], undefined);
});

test('wrong capability paths and unknown static resources return 404', async (t) => {
  const { server } = await fixture(t);
  for (const url of [new URL('/', server.url), new URL('missing.js', server.url), new URL('api/../private.json', server.url)]) {
    assert.equal((await raw(url)).status, 404);
  }
});

test('foreign Host and cross-site requests cannot inspect configuration', async (t) => {
  const { server } = await fixture(t);
  const url = new URL('api/config', server.url);
  assert.equal((await raw(url, { headers: { Host: 'attacker.example.invalid' } })).status, 403);
  assert.equal((await raw(url, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
});

test('save requires same-origin JSON and will not persist a CSRF submission', async (t) => {
  const { server, saves } = await fixture(t);
  const url = new URL('api/save', server.url);
  const payload = JSON.stringify({ profile: { version: 1 } });
  assert.equal((await raw(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload })).status, 403);
  assert.equal((await raw(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://attacker.example.invalid' }, body: payload })).status, 403);
  assert.equal((await raw(url, { method: 'POST', headers: { 'Content-Type': 'text/plain', Origin: server.origin }, body: payload })).status, 415);
  assert.deepEqual(saves, []);
});

test('save acknowledges only after persistence resolves, then completes the setup session', async (t) => {
  let finishSave;
  let started;
  const began = new Promise((resolve) => { started = resolve; });
  const waiting = new Promise((resolve) => { finishSave = resolve; });
  const { server } = await fixture(t, {
    saveFromUi: async () => { started(); return waiting; },
  });
  let acknowledged = false;
  const responsePromise = raw(new URL('api/save', server.url), saveRequest(server, { profile: { version: 1 } }))
    .then((response) => { acknowledged = true; return response; });
  await began;
  assert.equal(acknowledged, false);
  const profile = { version: 1, upstream: { baseUrl: 'https://test.example.invalid/v1' } };
  finishSave(profile);
  const response = await responsePromise;
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.content), { saved: true });
  assert.deepEqual(await server.finished, { status: 'saved', profile });
});

test('validation errors remain retryable and do not leak sensitive values', async (t) => {
  let attempt = 0;
  const { server } = await fixture(t, {
    saveFromUi: async (profile) => {
      if (attempt++ === 0) {
        const error = new Error('invalid secret-test-value');
        error.name = 'ProfileValidationError';
        error.fields = { 'upstream.baseUrl': '请填写上游地址' };
        throw error;
      }
      return profile;
    },
  });
  const url = new URL('api/save', server.url);
  const first = await raw(url, saveRequest(server, { profile: { version: 1 } }));
  assert.equal(first.status, 400);
  assert.ok(!first.content.includes('secret-test-value'));
  assert.deepEqual(JSON.parse(first.content).fields, { 'upstream.baseUrl': '请填写上游地址' });
  assert.equal((await raw(url, saveRequest(server, { profile: { version: 1 } }))).status, 200);
});

test('filesystem failures are not reported as a successful save', async (t) => {
  const { server } = await fixture(t, {
    saveFromUi: async () => { throw new Error('private-path secret-test-value'); },
  });
  const response = await raw(new URL('api/save', server.url), saveRequest(server, { profile: {} }));
  assert.equal(response.status, 500);
  assert.ok(!response.content.includes('secret-test-value'));
  assert.ok(!response.content.includes('private-path'));
  assert.match(JSON.parse(response.content).error, /保存失败/);
  assert.equal((await raw(new URL('api/config', server.url))).status, 200);
});

test('invalid JSON, unsupported methods and oversized bodies are rejected before saving', async (t) => {
  const { server, saves } = await fixture(t);
  const url = new URL('api/save', server.url);
  assert.equal((await raw(url, { ...saveRequest(server, {}), body: '{' })).status, 400);
  assert.equal((await raw(url, saveRequest(server, { clearSecrets: 'not-an-array' }))).status, 400);
  assert.equal((await raw(url, { method: 'PUT' })).status, 405);
  assert.equal((await raw(url, { method: 'OPTIONS' })).status, 405);
  assert.equal((await raw(url, { ...saveRequest(server, {}), body: 'x'.repeat(300000) })).status, 413);
  assert.deepEqual(saves, []);
});

test('cancel closes the configuration session without changing storage', async (t) => {
  const { server, saves } = await fixture(t);
  const response = await raw(new URL('api/cancel', server.url), saveRequest(server, {}));
  assert.equal(response.status, 200);
  assert.deepEqual(await server.finished, { status: 'cancelled' });
  assert.deepEqual(saves, []);
});

test('expired sessions shut down and resolve with an explicit timeout status', async () => {
  const server = await startSetupServer({
    store: { publicInfo: async () => publicInfo() },
    timeoutMs: 20,
    shutdownDelayMs: 0,
  });
  assert.deepEqual(await server.finished, { status: 'timeout' });
  await server.close();
});

test('a second save after a successful one is refused rather than silently overwriting', async (t) => {
  const { server, saves } = await fixture(t);
  const url = new URL('api/save', server.url);
  assert.equal((await raw(url, saveRequest(server, { profile: {} }))).status, 200);
  assert.equal((await raw(url, saveRequest(server, { profile: {} }))).status, 409);
  assert.equal(saves.length, 1);
});

test('concurrent save requests cannot both persist the one-time session', async (t) => {
  const { server, saves } = await fixture(t, {
    saveFromUi: async (profile) => {
      saves.push(profile);
      await new Promise((resolve) => setTimeout(resolve, 30));
      return profile;
    },
  });
  const url = new URL('api/save', server.url);
  const responses = await Promise.all([
    raw(url, saveRequest(server, { profile: { value: 'first' } })),
    raw(url, saveRequest(server, { profile: { value: 'second' } })),
  ]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
  assert.equal(saves.length, 1);
});

test('oversized chunked JSON returns 413 without resetting the connection', async (t) => {
  const { server, saves } = await fixture(t);
  const request = saveRequest(server, {});
  request.headers['Transfer-Encoding'] = 'chunked';
  request.body = 'x'.repeat(300000);
  const response = await raw(new URL('api/save', server.url), request);
  assert.equal(response.status, 413);
  assert.deepEqual(saves, []);
});

test('a public bind address is not allowed by the one-time configuration service', async () => {
  await assert.rejects(startSetupServer({ store: {}, host: '0.0.0.0' }), /回环/);
});

test('explicit browser-blocked ports fail before binding a configuration page', async () => {
  for (const port of [6000, 6667, 10080]) {
    const error = await startSetupServer({ store: {}, port }).then(async session => { await session.close(); return null; }, error => error);
    assert.match(error?.message ?? '', /浏览器/);
  }
});
