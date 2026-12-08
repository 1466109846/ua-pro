import test from 'node:test';
import assert from 'node:assert/strict';
import { _internal } from '../index.mjs';
const PROVIDER_ID = 'claude-code-ua';
import { createDefaultProfile, redactProfile } from '../src/profile.mjs';

function scopedAuth(mode = 'anthropic') {
  const current = auth();
  const profile = createDefaultProfile();
  profile.upstream.baseUrl = current.metadata.endpoint;
  profile.upstream.apiMode = mode;
  profile.models = ['one-model'];
  current.metadata.claudeProfile = profile;
  return current;
}

function auth(endpoint = 'https://native.example.invalid/v1', key = 'native-dummy-key') {
  return { type: 'api', key, metadata: { endpoint, newApiAccountId: 'site-account-a', note: 'keep-this' }, customField: 'preserve' };
}

async function fixture({ original = auth(), slot = `${PROVIDER_ID}#second`, writeFails = false } = {}) {
  let current = structuredClone(original);
  let setup;
  let finish;
  let closes = 0;
  const writes = [];
  const localSaves = [];
  const finished = new Promise((resolve) => { finish = resolve; });
  const plugin = await _internal.createPlugin({
    directory: 'D:/test-only-config',
    magpie: { account: () => slot },
    client: { auth: { set: async ({ path, body }) => {
      if (writeFails) throw new Error('private filesystem details');
      writes.push({ path, body: structuredClone(body) });
      current = structuredClone(body);
      return { data: true };
    } } },
  }, {}, {
    store: {
      path: 'D:/test-only-config/profile.json',
      load: async () => null,
      publicInfo: async () => ({ profile: createDefaultProfile(), secrets: {}, configured: false }),
      saveFromUi: async (...args) => { localSaves.push(args); throw new Error('Native setup must not write a shared Profile.'); },
    },
    startScheduler: () => ({ stop() {} }), installationId: 'test-installation',
    accountManager: {},
    readHostAuth: async () => current ? { [slot]: structuredClone(current) } : {},
    startSetup: async (options) => {
      setup = options;
      return { url: 'http://127.0.0.1:1234/private/', finished, close: async () => { closes++; } };
    },
  });
  await plugin.config({});
  const flow = await plugin.auth.methods.find((method) => method.type === 'oauth').authorize();
  return { plugin, flow, setup, writes, localSaves, finish, slot, get current() { return current; }, set current(value) { current = value; }, get closes() { return closes; } };
}

test('opening the current native account configuration reuses its address without exposing or copying its key', async () => {
  const f = await fixture();
  assert.match(f.plugin.auth.methods[1].label, /UA PRO/);
  assert.ok(f.setup.uaService);
  assert.equal(f.setup.finishOnSave, false);
  const info = await f.setup.store.publicInfo();
  assert.equal(info.profile.upstream.baseUrl, auth().metadata.endpoint);
  assert.equal(info.profile.upstream.apiKey, '');
  assert.equal(info.secrets.apiKey, true);
  assert.equal(f.writes.length, 0);
  assert.equal(f.localSaves.length, 0);
  f.finish({ status: 'cancelled' });
  assert.equal((await f.flow.callback()).type, 'success');
  assert.equal(f.writes.length, 0);
});

test('saving native compatibility writes only the captured slot and preserves all existing auth metadata', async () => {
  const f = await fixture();
  const info = await f.setup.store.publicInfo();
  const draft = info.profile;
  draft.client.preset = 'claude-cli';
  const saved = await f.setup.store.saveFromUi(draft, []);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.writes[0].path, { id: f.slot });
  assert.equal(f.current.key, auth().key);
  assert.equal(f.current.metadata.newApiAccountId, 'site-account-a');
  assert.equal(f.current.metadata.note, 'keep-this');
  assert.equal(f.current.customField, 'preserve');
  assert.equal(f.current.metadata.claudeProfile.client.preset, 'claude-cli');
  assert.equal(f.current.metadata.claudeProfile.upstream.apiKey, '');
  assert.equal(f.localSaves.length, 0);
  f.finish({ status: 'saved', profile: saved });
  const outcome = await f.flow.callback();
  assert.deepEqual(outcome, { type: 'success' });
  assert.equal(f.current.metadata.claudeProfile.client.preset, 'claude-cli');
  assert.equal(f.closes, 1);
});

function hostSave(provider, key, result, auths) {
  const id = result.provider ?? provider;
  if ('refresh' in result) {
    auths[key] = { type: 'oauth', refresh: result.refresh, access: result.access, expires: result.expires };
  } else if ('key' in result) {
    auths[key] = {
      type: 'api',
      key: result.key,
      ...(result.metadata && Object.keys(result.metadata).length ? { metadata: result.metadata } : {}),
    };
  }
  return { provider: id, account: key };
}

test('native callback is safe for the real host save: no key means no rewrite and the full auth survives', async () => {
  const f = await fixture();
  const draft = (await f.setup.store.publicInfo()).profile;
  draft.client.preset = 'claude-cli';
  const saved = await f.setup.store.saveFromUi(draft);
  f.finish({ status: 'saved', profile: saved });
  const outcome = await f.flow.callback();
  assert.deepEqual(outcome, { type: 'success' });
  const auths = { [f.slot]: structuredClone(f.current) };
  const before = structuredClone(f.current);
  hostSave(PROVIDER_ID, f.slot, outcome, auths);
  assert.deepEqual(auths[f.slot], before);
  assert.equal(auths[f.slot].key, auth().key);
  assert.equal(auths[f.slot].customField, 'preserve');
  assert.equal(auths[f.slot].metadata.claudeProfile.client.preset, 'claude-cli');
});

test('changing native setup target needs an explicit new key and persists the new endpoint only for that slot', async () => {
  const f = await fixture();
  const draft = (await f.setup.store.publicInfo()).profile;
  draft.upstream.baseUrl = 'https://new-native.example.invalid/v1';
  await assert.rejects(f.setup.store.saveFromUi(draft), { name: 'ProfileValidationError' });
  assert.equal(f.writes.length, 0);
  draft.upstream.apiKey = 'new-native-dummy-key';
  const saved = await f.setup.store.saveFromUi(draft);
  f.finish({ status: 'saved', profile: saved });
  const outcome = await f.flow.callback();
  assert.deepEqual(outcome, { type: 'success' });
  assert.equal(f.current.key, draft.upstream.apiKey);
  assert.equal(f.current.metadata.endpoint, draft.upstream.baseUrl);
  assert.equal(f.current.metadata.newApiAccountId, 'site-account-a');
  assert.equal(f.current.metadata.claudeProfile.upstream.apiKey, '');
});

test('native write failure never becomes a saved state and cancellation preserves the original account', async () => {
  const f = await fixture({ writeFails: true });
  const draft = (await f.setup.store.publicInfo()).profile;
  await assert.rejects(f.setup.store.saveFromUi(draft), (error) => !error.message.includes('private filesystem'));
  assert.equal(f.writes.length, 0);
  assert.deepEqual(f.current, auth());
  f.finish({ status: 'cancelled' });
  assert.equal((await f.flow.callback()).type, 'success');
  assert.equal(f.writes.length, 0);
});

test('native setup refuses to overwrite credentials changed elsewhere while its page is open', async () => {
  const f = await fixture();
  const draft = (await f.setup.store.publicInfo()).profile;
  f.current = auth(auth().metadata.endpoint, 'key-rotated-elsewhere');
  await assert.rejects(f.setup.store.saveFromUi(draft));
  assert.equal(f.writes.length, 0);
  assert.equal(f.current.key, 'key-rotated-elsewhere');
  f.finish({ status: 'cancelled' });
  await f.flow.callback();
});

test('native callback does not restore an old saved key over a later external update', async () => {
  const f = await fixture();
  const saved = await f.setup.store.saveFromUi((await f.setup.store.publicInfo()).profile);
  f.current = auth(auth().metadata.endpoint, 'key-rotated-after-save');
  f.finish({ status: 'saved', profile: saved });
  const outcome = await f.flow.callback();
  assert.equal(outcome.type, 'failed');
  assert.equal(f.current.key, 'key-rotated-after-save');
});

test('account-scoped protocol and endpoint updates replace stale discovered routing fields without losing model metadata', async () => {
  const f = await fixture();
  const current = scopedAuth('anthropic');
  const existing = { name: 'Named model', api: { id: 'upstream-alias', npm: '@ai-sdk/anthropic', url: 'https://old.example.invalid/v1' }, limit: { context: 12000 }, capabilities: { toolcall: true } };
  const models = await f.plugin.provider.models({ npm: '@ai-sdk/anthropic', models: { 'one-model': existing } }, { auth: current });
  assert.equal(models['one-model'].api.npm, '@ai-sdk/anthropic');
  assert.equal(models['one-model'].api.url, current.metadata.endpoint);
  assert.equal(models['one-model'].api.id, 'upstream-alias');
  assert.deepEqual(models['one-model'].limit, existing.limit);
  assert.deepEqual(models['one-model'].capabilities, existing.capabilities);
  assert.equal(existing.api.npm, '@ai-sdk/anthropic');
  f.finish({ status: 'cancelled' });
  await f.flow.callback();
});

test('explicit host model declarations stay authoritative even with account-scoped settings', async () => {
  const f = await fixture();
  const explicit = { 'one-model': { api: { id: 'manual-alias', npm: '@ai-sdk/anthropic', url: 'https://manual.example.invalid/v1' } } };
  await f.plugin.config({ provider: { [PROVIDER_ID]: { models: explicit } } });
  assert.deepEqual(await f.plugin.provider.models({ models: explicit }, { auth: scopedAuth() }), explicit);
  f.finish({ status: 'cancelled' });
  await f.flow.callback();
});

test('scoped model-list check uses the same injected transport as the plugin and never generates a reply', async () => {
  let setup;
  const calls = [];
  const plugin = await _internal.createPlugin({}, {}, {
    store: { path: 'D:/test-only-config/profile.json', load: async () => null },
    startScheduler: () => ({ stop() {} }), installationId: 'test-installation', accountManager: {},
    readHostAuth: async () => ({}),
    startSetup: async (options) => {
      setup = options;
      return { url: 'http://127.0.0.1:1234/private/', finished: Promise.resolve({ status: 'cancelled' }), close: async () => {} };
    },
    fetchImpl: async (input, init) => {
      calls.push({ url: String(input), method: init.method });
      return Response.json({ data: [{ id: 'one-model' }] });
    },
  });
  const flow = await plugin.auth.methods.find((method) => method.type === 'oauth').authorize();
  const p = createDefaultProfile();
  p.upstream.baseUrl = auth().metadata.endpoint;
  p.upstream.apiKey = auth().key;
  const result = await setup.checkConnection(p);
  assert.equal(result.state, 'models-found');
  assert.deepEqual(calls, [{ url: `${auth().metadata.endpoint}/models`, method: 'GET' }]);
  await flow.callback();
});
