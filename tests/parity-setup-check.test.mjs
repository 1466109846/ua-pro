import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from './scratch-path.mjs';
import { join } from 'node:path';
import { startSetupServer } from '../src/setup-server.mjs';
import { createServer } from 'node:http';
import { createProfileStore } from '../src/store.mjs';
import { createDefaultProfile, redactProfile } from '../src/profile.mjs';

function profile() {
  const value = createDefaultProfile();
  value.upstream.baseUrl = 'https://configured.example.invalid/v1';
  value.upstream.apiKey = 'dummy-model-api-key';
  return value;
}

const result = {
  state: 'models-found', code: 'models-found', title: '已读取 2 个模型',
  message: '模型列表访问正常，尚未测试实际回复。', nextAction: 'save',
  modelIds: ['model-one', 'model-two'], checkedAt: '2026-11-06T00:00:00.000Z',
  checks: { modelList: 'passed', generation: 'not-tested' },
};

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'magpie-check-'));
  const store = createProfileStore(join(directory, 'profile.json'));
  const checked = [];
  const server = await startSetupServer({
    store,
    checkConnection: async (draft) => { checked.push(draft); return result; },
    shutdownDelayMs: 10000,
    timeoutMs: 60000,
    ...options,
  });
  t.after(async () => { await server.close(); await rm(directory, { recursive: true, force: true }); });
  return { server, store, checked };
}

function post(server, payload, route = 'api/check', headers = {}) {
  return fetch(new URL(route, server.url), {
    method: 'POST',
    headers: { Origin: server.origin, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
}

test('connection check is explicit, read-only and does not finish or save the setup session', async (t) => {
  const { server, store, checked } = await fixture(t);
  let finished = false;
  server.finished.then(() => { finished = true; });
  await fetch(server.url);
  await fetch(new URL('api/config', server.url));
  assert.equal(checked.length, 0);
  const response = await post(server, { profile: profile() });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { result });
  assert.equal(checked.length, 1);
  assert.equal(checked[0].upstream.apiKey, 'dummy-model-api-key');
  assert.equal(await store.load(), null);
  assert.equal(finished, false);
  assert.equal((await fetch(new URL('api/config', server.url))).status, 200);
  assert.equal((await post(server, { profile: profile() }, 'api/save')).status, 200);
});

test('checking a saved draft resolves its key only on the server and preserves the file bytes', async (t) => {
  const { server, store, checked } = await fixture(t);
  const saved = await store.save(profile());
  const before = await readFile(store.path, 'utf8');
  const draft = redactProfile(saved);
  draft.client.preset = 'claude-cli';
  const response = await post(server, { profile: draft });
  assert.equal(response.status, 200);
  assert.equal(checked[0].upstream.apiKey, saved.upstream.apiKey);
  assert.equal(checked[0].client.preset, 'claude-cli');
  assert.ok(!(await response.text()).includes(saved.upstream.apiKey));
  assert.equal(await readFile(store.path, 'utf8'), before);
});

test('changing a target or explicitly clearing its key cannot reuse stored credentials during a check', async (t) => {
  const { server, store, checked } = await fixture(t);
  const saved = await store.save(profile());
  const draft = redactProfile(saved);
  draft.upstream.baseUrl = 'https://other.example.invalid/v1';
  const moved = await post(server, { profile: draft });
  assert.equal(moved.status, 400);
  assert.ok((await moved.json()).fields['upstream.apiKey']);
  const cleared = await post(server, { profile: redactProfile(saved), clearSecrets: ['apiKey'] });
  assert.equal(cleared.status, 400);
  assert.equal(checked.length, 0);
  assert.deepEqual(await store.load(), saved);
});

test('connection diagnostics require POST, exact Origin and JSON before contacting any target', async (t) => {
  const { server, checked } = await fixture(t);
  assert.equal((await fetch(new URL('api/check', server.url))).status, 405);
  assert.equal((await post(server, { profile: profile() }, 'api/check', { Origin: 'https://other.example.invalid' })).status, 403);
  assert.equal((await post(server, { profile: profile() }, 'api/check', { Origin: 'null' })).status, 403);
  assert.equal((await post(server, { profile: profile() }, 'api/check', { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post(server, { profile: profile() }, 'api/check', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal(checked.length, 0);
});

test('invalid connection payloads fail before diagnostics and never reveal exception messages', async (t) => {
  const { server, checked } = await fixture(t);
  for (const payload of [{}, { profile: [] }, { profile: profile(), clearSecrets: ['unknown'] }, { profile: profile(), clearSecrets: 'apiKey' }]) {
    const response = await post(server, payload);
    assert.equal(response.status, 400);
  }
  const response = await fetch(new URL('api/check', server.url), {
    method: 'POST', headers: { Origin: server.origin, 'Content-Type': 'application/json' }, body: '{',
  });
  assert.equal(response.status, 400);
  assert.equal(checked.length, 0);
});

test('unexpected checker failures are safely reported and leave the form session retryable', async (t) => {
  const { server } = await fixture(t, { checkConnection: async () => { throw new Error('private-key private-body private-path'); } });
  const response = await post(server, { profile: profile() });
  assert.equal(response.status, 500);
  const body = await response.text();
  assert.ok(!body.includes('private-'));
  assert.match(body, /检查/);
  assert.equal((await fetch(new URL('api/config', server.url))).status, 200);
});

test('concurrent checks and writes cannot change a draft while its check is running', { timeout: 2000 }, async (t) => {
  let release;
  let began;
  const started = new Promise((resolve) => { began = resolve; });
  const wait = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const { server, store } = await fixture(t, {
    checkConnection: async () => { calls++; began(); await wait; return result; },
  });
  const first = post(server, { profile: profile() });
  await started;
  try {
    assert.equal((await post(server, { profile: profile() })).status, 409);
    assert.equal((await post(server, { profile: profile() }, 'api/save')).status, 409);
    assert.equal((await post(server, {}, 'api/cancel')).status, 409);
    assert.equal(await store.load(), null);
    assert.equal(calls, 1);
  } finally { release(); }
  assert.equal((await first).status, 200);
  assert.equal((await post(server, { profile: profile() }, 'api/save')).status, 200);
});

test('the default endpoint runs the real diagnostic transport and issues only a model-list GET', async (t) => {
  const calls = [];
  const upstream = createServer((request, response) => {
    calls.push({ path: request.url, method: request.method, apiKey: request.headers['x-api-key'], actor: request.headers['x-openai-actor-authorization'] });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ data: [{ id: 'loopback-model' }] }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { upstream.close(resolve); upstream.closeAllConnections?.(); }));
  const { server, store } = await fixture(t, { checkConnection: undefined });
  const draft = profile();
  draft.upstream.baseUrl = `http://127.0.0.1:${upstream.address().port}/custom/v1`;
  draft.models = ['manual-list-must-not-shortcut-this-check'];
  draft.headers.sessionId = '{{session.id}}';
  const response = await post(server, { profile: draft });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.result.state, 'models-found');
  assert.deepEqual(body.result.modelIds, ['loopback-model']);
  assert.equal(body.result.checks.generation, 'not-tested');
  assert.deepEqual(calls, [{ path: '/custom/v1/models', method: 'GET', apiKey: 'dummy-model-api-key', actor: undefined }]);
  assert.equal(await store.load(), null);
});

test('a hung in-flight check cannot keep its capability session alive beyond the bounded grace period', async (t) => {
  let began;
  const started = new Promise((resolve) => { began = resolve; });
  const { server } = await fixture(t, {
    timeoutMs: 100, operationGraceMs: 20, shutdownDelayMs: 0,
    checkConnection: async () => { began(); return new Promise(() => {}); },
  });
  const request = post(server, { profile: profile() }).catch(() => null);
  await started;
  let watchdog;
  const outcome = await Promise.race([
    server.finished,
    new Promise((resolve) => { watchdog = setTimeout(() => resolve({ status: 'still-running' }), 500); }),
  ]);
  clearTimeout(watchdog);
  assert.equal(outcome.status, 'timeout');
  await server.close();
  await request;
});

test('late completion after hard expiry never reports a successful check or save', async (t) => {
  let release;
  const wait = new Promise((resolve) => { release = resolve; });
  const { server } = await fixture(t, {
    timeoutMs: 50, operationGraceMs: 10, shutdownDelayMs: 10000,
    checkConnection: async () => { await wait; return result; },
  });
  const request = post(server, { profile: profile() });
  let watchdog;
  const outcome = await Promise.race([server.finished, new Promise((resolve) => { watchdog = setTimeout(() => resolve({ status: 'still-running' }), 500); })]);
  clearTimeout(watchdog);
  release();
  const response = await request;
  assert.equal(outcome.status, 'timeout');
  assert.equal(response.status, 410);
});

test('closed sessions reject additional connection checks without network calls', async (t) => {
  const { server, checked } = await fixture(t);
  assert.equal((await post(server, {}, 'api/cancel')).status, 200);
  assert.equal((await post(server, { profile: profile() })).status, 409);
  assert.equal(checked.length, 0);
});
