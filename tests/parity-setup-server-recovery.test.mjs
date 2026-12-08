import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from './scratch-path.mjs';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { startSetupServer } from '../src/setup-server.mjs';
import { createProfileStore } from '../src/store.mjs';
import { CLIENT_PRESETS, DEFAULT_METADATA_TEMPLATES, createDefaultProfile, redactProfile } from '../src/profile.mjs';

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function draft(label = 'first') {
  const profile = createDefaultProfile();
  profile.upstream.baseUrl = 'https://upstream.example.invalid/v1';
  profile.upstream.apiKey = 'dummy-private-key';
  profile.upstream.authorizationMode = 'custom';
  profile.upstream.authorizationValue = 'dummy-private-authorization';
  profile.headers.userAgent = `test-editor/${label}`;
  return profile;
}

async function fixture(t, options = {}, overrides = {}) {
  const home = await mkdtemp(join(tmpdir(), 'magpie-setup-recovery-'));
  const backing = createProfileStore(join(home, 'profile.json'));
  const saved = [];
  const store = {
    ...backing,
    saveFromUi: async (...args) => { saved.push(args); return backing.saveFromUi(...args); },
    ...overrides,
  };
  const server = await startSetupServer({
    store, finishOnSave: false, timeoutMs: 60000, shutdownDelayMs: 10000,
    ...options,
  });
  t.after(async () => { await server.close(); await rm(home, { recursive: true, force: true }); });
  return { server, store, saved };
}

function post(server, payload, route = 'api/save') {
  return fetch(new URL(route, server.url), {
    method: 'POST', headers: { Origin: server.origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

function status(server, operationId) {
  const url = new URL('api/save-status', server.url);
  if (operationId !== undefined) url.searchParams.set('operationId', operationId);
  return fetch(url);
}

async function config(server) {
  return (await fetch(new URL('api/config', server.url))).json();
}

async function assertEnded(server, state, savedAt = null) {
  const response = await fetch(new URL('api/config', server.url));
  assert.equal(response.status, 410);
  const body = await response.json();
  assert.equal(body.code, 'session-ended');
  assert.equal(body.state, state);
  assert.deepEqual(body.session, { mode: 'editor', state, savedAt, saveStatus: true });
}

test('editor config advertises its session and two saves refresh the safe baseline without finishing', async (t) => {
  const { server, store, saved } = await fixture(t);
  let finished = false;
  server.finished.then(() => { finished = true; });
  const initial = await config(server);
  assert.deepEqual(initial.session, { mode: 'editor', state: 'active', savedAt: null, saveStatus: true });
  assert.deepEqual(initial.clientPresets, CLIENT_PRESETS);
  assert.deepEqual(initial.metadataTemplates, DEFAULT_METADATA_TEMPLATES);
  for (const operationId of ['editor-one', 'editor-two']) {
    const profile = draft(operationId);
    const response = await post(server, { operationId, profile });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.saved, true);
    assert.equal(body.operationId, operationId);
    assert.deepEqual(body.info.profile, redactProfile(await store.load()));
    assert.deepEqual(body.info.secrets, { apiKey: true, authorizationValue: true });
    assert.equal(body.info.session.mode, 'editor');
    assert.equal(body.info.session.state, 'active');
    assert.equal(body.info.session.saveStatus, true);
    assert.ok(Number.isFinite(Date.parse(body.info.session.savedAt)));
    assert.ok(!JSON.stringify(body).includes('dummy-private-'));
    assert.deepEqual(await config(server), body.info);
    assert.equal(finished, false);
  }
  assert.equal(saved.length, 2);
});

test('editor legacy saves keep the exact legacy reply and remain editable', async (t) => {
  const { server, saved } = await fixture(t);
  for (const label of ['one', 'two']) {
    const response = await post(server, { profile: draft(label) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { saved: true });
    assert.equal((await config(server)).session.state, 'active');
  }
  assert.equal(saved.length, 2);
});

test('an identical operation replays its safe result without another write, including JSON key reordering', async (t) => {
  const { server, saved } = await fixture(t);
  const profile = draft();
  const payload = { operationId: 'replay-one', profile };
  const first = await post(server, payload);
  assert.equal(first.status, 200);
  const result = await first.json();
  const reordered = Object.fromEntries(Object.entries(profile).reverse());
  const replay = await post(server, { profile: reordered, operationId: payload.operationId, clearSecrets: [] });
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), result);
  assert.deepEqual(await (await status(server, payload.operationId)).json(), { state: 'saved', info: result.info });
  assert.equal(saved.length, 1);
});

test('reusing an operation ID for a different profile or secret action is rejected', async (t) => {
  const { server, saved } = await fixture(t);
  const payload = { operationId: 'conflict-one', profile: draft() };
  assert.equal((await post(server, payload)).status, 200);
  for (const changed of [
    { ...payload, profile: draft('changed') },
    { ...payload, clearSecrets: ['actorAuthorization'] },
  ]) {
    const response = await post(server, changed);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, 'operation-conflict');
  }
  assert.equal(saved.length, 1);
});

test('a pending operation can be queried and repeated without overlapping saves, checks or cancellation', async (t) => {
  const began = deferred();
  const release = deferred();
  t.after(() => release.resolve());
  let writes = 0;
  const { server } = await fixture(t, {}, {
    saveFromUi: async (profile) => { writes++; began.resolve(); await release.promise; return profile; },
  });
  const payload = { operationId: 'pending-one', profile: draft() };
  const first = post(server, payload);
  await began.promise;
  try {
    assert.deepEqual(await (await status(server, payload.operationId)).json(), { state: 'pending' });
    const duplicate = await post(server, payload);
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json()).code, 'save-pending');
    const conflict = await post(server, { ...payload, profile: draft('different') });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).code, 'operation-conflict');
    for (const [body, route] of [
      [{ ...payload, operationId: 'other-save' }, 'api/save'],
      [{ profile: draft() }, 'api/check'],
      [{}, 'api/cancel'],
    ]) {
      const response = await post(server, body, route);
      assert.equal(response.status, 409);
      assert.equal((await response.json()).code, 'busy');
    }
    assert.equal((await config(server)).session.state, 'active');
    assert.equal(writes, 1);
  } finally { release.resolve(); }
  assert.equal((await first).status, 200);
});

test('a connection check blocks a new save without recording a failed operation', async (t) => {
  const began = deferred();
  const release = deferred();
  t.after(() => release.resolve());
  const { server, saved } = await fixture(t, {
    checkConnection: async () => { began.resolve(); await release.promise; return { state: 'models-found' }; },
  });
  const first = post(server, { profile: draft() }, 'api/check');
  await began.promise;
  try {
    const blocked = await post(server, { operationId: 'blocked-save', profile: draft() });
    assert.equal(blocked.status, 409);
    assert.equal((await blocked.json()).code, 'busy');
    assert.deepEqual(await (await status(server, 'blocked-save')).json(), { state: 'unknown' });
    assert.equal(saved.length, 0);
  } finally { release.resolve(); }
  assert.equal((await first).status, 200);
  assert.equal((await post(server, { operationId: 'blocked-save', profile: draft() })).status, 200);
});

test('explicit storage and validation failures are recorded safely and retry requires a new operation', async (t) => {
  let attempts = 0;
  const { server } = await fixture(t, {}, {
    saveFromUi: async (profile) => {
      attempts++;
      if (attempts <= 2) {
        const error = new Error('dummy-private-exception');
        if (attempts === 2) {
          error.name = 'ProfileValidationError';
          error.fields = { 'upstream.baseUrl': '请输入地址' };
        }
        throw error;
      }
      return profile;
    },
  });
  for (const [operationId, expected] of [['storage-failure', 500], ['validation-failure', 400]]) {
    const payload = { operationId, profile: draft() };
    const response = await post(server, payload);
    assert.equal(response.status, expected);
    const result = await response.json();
    assert.ok(!JSON.stringify(result).includes('dummy-private-'));
    assert.deepEqual(await (await status(server, operationId)).json(), { state: 'failed' });
    const replay = await post(server, payload);
    assert.equal(replay.status, expected);
    assert.deepEqual(await replay.json(), result);
  }
  assert.equal(attempts, 2);
  assert.equal((await post(server, { operationId: 'retry-new-id', profile: draft() })).status, 200);
  assert.equal(attempts, 3);
});

test('operation IDs and status queries accept only a bounded conservative identifier', async (t) => {
  const { server, saved } = await fixture(t);
  for (const operationId of [null, 4, {}, [], '', 'has space', '../path', 'a'.repeat(129)]) {
    const response = await post(server, { operationId, profile: draft() });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, 'invalid-operation-id');
  }
  for (const operationId of [undefined, '', '../path', 'a'.repeat(129)]) {
    const response = await status(server, operationId);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, 'invalid-operation-id');
  }
  const duplicate = new URL('api/save-status?operationId=one&operationId=two', server.url);
  assert.equal((await fetch(duplicate)).status, 400);
  const unknown = await status(server, 'a'.repeat(128));
  assert.equal(unknown.status, 200);
  assert.deepEqual(await unknown.json(), { state: 'unknown' });
  assert.equal(saved.length, 0);
});

test('the operation history is bounded without evicting IDs that could be submitted again', async (t) => {
  const { server, saved } = await fixture(t, {}, { saveFromUi: async (profile) => profile });
  for (let index = 0; index < 128; index++) {
    const response = await post(server, { operationId: `bounded-${index}`, profile: draft() });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
  }
  const full = await post(server, { operationId: 'bounded-extra', profile: draft() });
  assert.equal(full.status, 429);
  assert.equal((await full.json()).code, 'operation-limit');
  assert.equal((await post(server, { operationId: 'bounded-0', profile: draft() })).status, 200);
  assert.deepEqual(await (await status(server, 'bounded-extra')).json(), { state: 'unknown' });
  assert.equal(saved.length, 0);
});

test('save-status enforces the capability, Host, origin, fetch-site and method guards', async (t) => {
  const { server } = await fixture(t);
  const url = new URL('api/save-status?operationId=guarded', server.url);
  for (const headers of [{ Origin: 'https://other.example.invalid' }, { Origin: 'null' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    assert.equal((await fetch(url, { headers })).status, 403, JSON.stringify(headers));
  }
  const foreignHost = await new Promise((resolve, reject) => {
    const request = httpRequest(url, { headers: { Host: 'other.example.invalid' } }, (response) => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    });
    request.on('error', reject);
    request.end();
  });
  assert.equal(foreignHost, 403);
  assert.equal((await fetch(new URL('/wrong/api/save-status?operationId=guarded', server.url))).status, 404);
  assert.equal((await post(server, {}, 'api/save-status?operationId=guarded')).status, 405);
  const sameOrigin = await fetch(url, { headers: { Origin: server.origin } });
  assert.equal(sameOrigin.status, 200);
  assert.equal(sameOrigin.headers.get('access-control-allow-origin'), null);
  assert.equal(sameOrigin.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await sameOrigin.json(), { state: 'unknown' });
});

test('closing an editor preserves the last saved timestamp and never claims to undo a save', async (t) => {
  const { server, store } = await fixture(t);
  const response = await post(server, { operationId: 'before-close', profile: draft() });
  assert.equal(response.status, 200);
  const savedAt = (await response.json()).info.session.savedAt;
  const closed = await post(server, {}, 'api/cancel');
  assert.equal(closed.status, 200);
  const body = await closed.json();
  assert.equal(body.cancelled, true);
  assert.equal(body.session.state, 'cancelled');
  assert.equal(body.session.savedAt, savedAt);
  assert.equal((await server.finished).status, 'cancelled');
  assert.ok(await store.load());
  await assertEnded(server, 'cancelled', savedAt);
  const recorded = await (await status(server, 'before-close')).json();
  assert.equal(recorded.state, 'saved');
  assert.equal(recorded.info.session.state, 'cancelled');
  const late = await post(server, { operationId: 'late-save', profile: draft() });
  assert.equal(late.status, 409);
  assert.equal((await late.json()).code, 'session-ended');
});

test('timeout exposes a terminal session while status distinguishes an unknown operation from failure', async (t) => {
  const { server, saved } = await fixture(t, { timeoutMs: 30 });
  assert.deepEqual(await server.finished, { status: 'timeout' });
  await assertEnded(server, 'timeout');
  assert.deepEqual(await (await status(server, 'never-submitted')).json(), { state: 'unknown' });
  const response = await post(server, { operationId: 'too-late', profile: draft() });
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.equal(body.code, 'session-ended');
  assert.equal(body.state, 'timeout');
  assert.equal(saved.length, 0);
});

test('authorization still finishes on save and retains the id-bearing result through terminal recovery grace', async (t) => {
  const { server, saved } = await fixture(t, { finishOnSave: true, shutdownDelayMs: 0 });
  const payload = { operationId: 'native-save', profile: draft() };
  assert.equal((await config(server)).session.mode, 'authorization');
  const response = await post(server, payload);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.info.session.state, 'saved');
  assert.equal((await server.finished).status, 'saved');
  const ended = await fetch(new URL('api/config', server.url));
  assert.equal(ended.status, 410);
  assert.equal((await ended.json()).state, 'saved');
  assert.deepEqual(await (await status(server, payload.operationId)).json(), { state: 'saved', info: body.info });
  const replay = await post(server, payload);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), body);
  const different = await post(server, { ...payload, profile: draft('conflict') });
  assert.equal(different.status, 409);
  assert.equal((await different.json()).code, 'operation-conflict');
  const newSave = await post(server, { ...payload, operationId: 'native-new' });
  assert.equal(newSave.status, 409);
  assert.equal((await newSave.json()).code, 'session-ended');
  assert.equal(saved.length, 1);
});

test('an abandoned HTTP save response can be confirmed from the operation status without saving again', async (t) => {
  const began = deferred();
  const release = deferred();
  const persisted = deferred();
  t.after(() => release.resolve());
  const { server } = await fixture(t, {}, {
    saveFromUi: async (profile) => {
      began.resolve();
      await release.promise;
      persisted.resolve();
      return profile;
    },
  });
  const payload = { operationId: 'response-lost', profile: draft() };
  const request = httpRequest(new URL('api/save', server.url), {
    method: 'POST', headers: { Origin: server.origin, 'Content-Type': 'application/json' },
  });
  request.on('error', () => {});
  request.end(JSON.stringify(payload));
  await began.promise;
  request.destroy();
  release.resolve();
  await persisted.promise;
  const response = await status(server, payload.operationId);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.state, 'saved');
  assert.equal(body.info.session.state, 'active');
  assert.ok(body.info.session.savedAt);
});

test('a save that resolves after expiry records the persisted result while the session remains ended', async (t) => {
  const began = deferred();
  const release = deferred();
  t.after(() => release.resolve());
  const { server } = await fixture(t, { timeoutMs: 40, operationGraceMs: 10 }, {
    saveFromUi: async (profile) => { began.resolve(); await release.promise; return profile; },
  });
  const payload = { operationId: 'late-result', profile: draft() };
  const first = post(server, payload);
  await began.promise;
  assert.equal((await server.finished).status, 'timeout');
  assert.deepEqual(await (await status(server, payload.operationId)).json(), { state: 'pending' });
  release.resolve();
  const late = await first;
  assert.equal(late.status, 410);
  assert.equal((await late.json()).code, 'session-ended');
  const body = await (await status(server, payload.operationId)).json();
  assert.equal(body.state, 'saved');
  assert.equal(body.info.session.state, 'timeout');
  assert.ok(body.info.session.savedAt);
});

test('retirement preserves only the remaining saved-operation grace and eventually shuts down', async (t) => {
  const { server } = await fixture(t, { finishOnSave: true, shutdownDelayMs: 0, saveRecoveryGraceMs: 700 });
  const response = await post(server, { operationId: 'retire-saved', profile: draft() });
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  await new Promise((resolve) => setTimeout(resolve, 200));
  await server.retire();
  assert.equal((await status(server, 'retire-saved')).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 600));
  await assert.rejects(status(server, 'retire-saved'));
});

test('retirement closes a legacy save immediately when no operation needs result recovery', async (t) => {
  const { server } = await fixture(t, { finishOnSave: true, shutdownDelayMs: 10000 });
  assert.equal((await post(server, { profile: draft() })).status, 200);
  await server.retire();
  await assert.rejects(status(server, 'unknown'));
});

test('retirement closes a terminal session after failed-only saves without a recovery wait', async (t) => {
  const { server } = await fixture(t, {}, { saveFromUi: async () => { throw new Error('test failure'); } });
  assert.equal((await post(server, { operationId: 'retire-failed', profile: draft() })).status, 500);
  assert.equal((await post(server, {}, 'api/cancel')).status, 200);
  await server.retire();
  await assert.rejects(status(server, 'retire-failed'));
});

test('expiry during a config read returns the terminal descriptor instead of an active form', async (t) => {
  const began = deferred();
  const release = deferred();
  t.after(() => release.resolve());
  const { server } = await fixture(t, { timeoutMs: 40 }, {
    publicInfo: async () => { began.resolve(); await release.promise; return { profile: {}, secrets: {} }; },
  });
  const reading = fetch(new URL('api/config', server.url));
  await began.promise;
  await server.finished;
  release.resolve();
  const response = await reading;
  assert.equal(response.status, 410);
  assert.equal((await response.json()).code, 'session-ended');
});

test('expiry during draft preparation prevents starting a connection check', async (t) => {
  const began = deferred();
  const release = deferred();
  t.after(() => release.resolve());
  let checks = 0;
  const { server } = await fixture(t, { timeoutMs: 40, operationGraceMs: 10, checkConnection: async () => { checks++; return {}; } }, {
    prepareFromUi: async () => { began.resolve(); await release.promise; return draft(); },
  });
  const checking = post(server, { profile: draft() }, 'api/check');
  await began.promise;
  await server.finished;
  release.resolve();
  assert.equal((await checking).status, 410);
  assert.equal(checks, 0);
});

test('failure to read the public baseline after persistence does not falsely mark a save failed', async (t) => {
  const { server } = await fixture(t, {}, {
    publicInfo: async () => { throw new Error('dummy-private-read-error'); },
  });
  const response = await post(server, { operationId: 'read-after-save', profile: draft() });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.saved, true);
  assert.equal(body.info.configured, true);
  assert.equal(body.info.profile.upstream.apiKey, '');
  assert.equal(body.info.profile.upstream.authorizationValue, '');
  assert.equal(body.info.profile.headers.actorAuthorization, undefined);
  assert.ok(!JSON.stringify(body).includes('dummy-private-'));
  assert.equal((await (await status(server, 'read-after-save')).json()).state, 'saved');
});
