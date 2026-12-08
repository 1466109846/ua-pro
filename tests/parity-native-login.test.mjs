import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from './scratch-path.mjs';
import { _internal } from '../index.mjs';
const PROVIDER_ID = 'claude-code-ua';
import { createDefaultProfile } from '../src/profile.mjs';
const ClaudeProfilePlugin = (input, dependencies) => _internal.createPlugin(input, {}, dependencies);

const provider = { id: PROVIDER_ID, api: 'https://host-configured.example.invalid/v1', npm: '@ai-sdk/anthropic', models: {} };
const auth = { type: 'api', key: 'native-key', metadata: { endpoint: 'https://account.example.invalid/v1' } };
const store = { path: join(tmpdir(), 'native-login-profile.json'), load: async () => null };

async function plugin(options = {}, input = {}) {
  return ClaudeProfilePlugin(input, { store, startScheduler: () => ({ stop() {} }), installationId: 'test-installation', ...options });
}

test('native API login is first and only asks optional endpoint besides the host key prompt', async () => {
  const hooks = await plugin();
  const method = hooks.auth.methods[0];
  assert.equal(method.type, 'api');
  assert.deepEqual(method.prompts.map((prompt) => prompt.key), ['baseURL']);
  assert.equal(method.authorize, undefined);
  assert.equal(method.prompts[0].validate(''), undefined);
  assert.equal(method.prompts[0].validate('https://example.invalid/v1'), undefined);
  assert.ok(method.prompts[0].validate('sk-not-a-url'));
});

test('native key is usable without creating or saving a local profile', async () => {
  const calls = [];
  const hooks = await plugin({ fetchImpl: async (url, init) => { calls.push({ url, init }); return Response.json({ ok: true }); } });
  const options = await hooks.auth.loader(async () => auth, provider);
  assert.equal(options.baseURL, auth.metadata.endpoint);
  assert.equal(options.apiKey, auth.key);
  await options.fetch(`${options.baseURL}/messages`, { method: 'POST', body: '{"stream":true}' });
  assert.equal(calls[0].init.headers.get('x-api-key'), 'native-key');
  assert.match(calls[0].init.headers.get('User-Agent'), /^claude-cli\//);
});

test('native account rotation is read per request and concurrent accounts do not share credentials', async () => {
  const calls = [];
  const hooks = await plugin({ fetchImpl: async (url, init) => { calls.push(init.headers.get('x-api-key')); return Response.json({}); } });
  let key = 'account-a';
  const first = await hooks.auth.loader(async () => ({ ...auth, key }), provider);
  const second = await hooks.auth.loader(async () => ({ ...auth, key: 'account-b' }), provider);
  key = 'account-a-updated';
  await Promise.all([first.fetch(`${first.baseURL}/messages`), second.fetch(`${second.baseURL}/messages`)]);
  assert.deepEqual(calls.sort(), ['account-a-updated', 'account-b']);
});

test('config keeps explicit host provider overrides instead of replacing API and models', async () => {
  const hooks = await plugin();
  const config = { provider: { [PROVIDER_ID]: { name: 'Mine', api: provider.api, npm: '@ai-sdk/anthropic', models: { 'manual-host-model': { name: 'Chosen' } } } } };
  await hooks.config(config);
  assert.equal(config.provider[PROVIDER_ID].name, 'Mine');
  assert.equal(config.provider[PROVIDER_ID].api, provider.api);
  assert.equal(config.provider[PROVIDER_ID].npm, '@ai-sdk/anthropic');
  assert.ok(config.provider[PROVIDER_ID].models['manual-host-model']);
});

test('explicit host model lists are retained without automatic discovery replacing them', async () => {
  let fetched = false;
  const hooks = await plugin({ fetchImpl: async () => { fetched = true; throw new Error('must not fetch'); } });
  const config = { provider: { [PROVIDER_ID]: { api: provider.api, npm: '@ai-sdk/anthropic', models: { 'host-only': { name: 'User chosen' } } } } };
  await hooks.config(config);
  const normalized = { name: 'User chosen', api: { id: 'host-only', url: provider.api, npm: '@ai-sdk/anthropic' }, limit: { context: 200000 } };
  const models = await hooks.provider.models({ id: PROVIDER_ID, models: { 'host-only': normalized } }, { auth: { type: 'api', key: 'native-key' } });
  assert.deepEqual(models, { 'host-only': normalized });
  assert.equal(fetched, false);
});

test('first load does not force the advanced browser UI open', async () => {
  let opened = false;
  await plugin({ startSetup: async () => { opened = true; }, openBrowser: async () => { opened = true; } }, { magpie: { option: () => undefined } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(opened, false);
});

test('unconfigured registration does not write a fake signed-in account or declare any model', async () => {
  let writes = 0;
  const hooks = await plugin({}, { client: { auth: { set: async () => { writes++; } } } });
  const config = {};
  await hooks.config(config);
  assert.equal(writes, 0);
  assert.deepEqual(config.provider[PROVIDER_ID].models, {});
  assert.equal(config.provider[PROVIDER_ID].api, undefined);
});

test('generated legacy model routes follow a new native endpoint without overwriting unrelated explicit aliases', async () => {
  const saved = createDefaultProfile();
  saved.upstream.baseUrl = 'https://old-profile.example.invalid/v1';
  saved.upstream.apiKey = 'old-profile-key';
  saved.models = ['shared-model', 'custom-model'];
  const hooks = await plugin({ store: { ...store, load: async () => saved }, fetchImpl: async () => Response.json({ data: [{ id: 'shared-model' }, { id: 'custom-model' }] }) });
  const config = {};
  await hooks.config(config);
  const previous = config.provider[PROVIDER_ID].models;
  previous['shared-model'].api.id = 'alias-id';
  previous['shared-model'].limit = { context: 18000 };
  previous['custom-model'].api = { id: 'custom-alias', url: 'https://explicit-route.example.invalid/v1', npm: '@ai-sdk/anthropic' };
  const records = await hooks.provider.models({ models: previous }, { auth });
  assert.equal(records['shared-model'].api.url, auth.metadata.endpoint);
  assert.equal(records['shared-model'].provider.api, auth.metadata.endpoint);
  assert.equal(records['shared-model'].api.id, 'alias-id');
  assert.deepEqual(records['shared-model'].limit, { context: 18000 });
  assert.deepEqual(records['custom-model'].api, previous['custom-model'].api);
});

test('model listing auto-discovers native account models with the declared protocol', async () => {
  const hooks = await plugin({ fetchImpl: async () => Response.json({ data: [{ id: 'discovered-model' }] }) });
  const models = await hooks.provider.models(provider, { auth });
  assert.equal(models['discovered-model'].api.npm, '@ai-sdk/anthropic');
  assert.equal(models['discovered-model'].api.url, auth.metadata.endpoint);
});
