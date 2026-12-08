import test from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startSetupServer } from '../src/setup-server.mjs';
import { createProfileStore } from '../src/store.mjs';
import { createPlugin, PROVIDER_ID } from '../src/plugin.mjs';
import { tempDir } from './scratch.mjs';

const retiredFiles = [
  'ui/index.html', 'ui/app.js', 'ui/styles.css', 'ui/connection-input.js',
  'scripts/ui-fixture.mjs', 'scripts/ui-check.py',
  'tests/parity-ui-profile.test.mjs', 'tests/parity-ui-import.test.mjs',
];

test('retired Claude frontend files have been removed', async () => {
  for (const path of retiredFiles) {
    await assert.rejects(access(new URL(`../${path}`, import.meta.url)), { code: 'ENOENT' }, path);
  }
});

for (const proDefault of [undefined, false, true]) {
  test(`root serves UA PRO with deprecated proDefault=${proDefault}`, async (t) => {
    const session = await startSetupServer({ proDefault, timeoutMs: 10000 });
    t.after(() => session.close());
    const response = await fetch(session.url);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /id="pro-shell"/);
    assert.doesNotMatch(html, /\.\/legacy|旧版 Claude 配置|profile-form/);
    assert.match(html, /href="\.\/accounts"/);
    assert.match(html, /src="\.\/ui\/pro.js"/);
    const state = await fetch(new URL('api/pro/state', session.url));
    assert.equal(state.status, 503);
    assert.match((await state.json()).error, /尚未初始化/);
  });
}

test('legacy bookmarks redirect inside the same capability and old assets are unavailable', async (t) => {
  const session = await startSetupServer({ timeoutMs: 10000 });
  t.after(() => session.close());
  for (const method of ['GET', 'HEAD']) {
    const response = await fetch(new URL('legacy', session.url), { method, redirect: 'manual' });
    assert.equal(response.status, 308);
    assert.equal(new URL(response.headers.get('location'), session.url).href, new URL('pro', session.url).href);
    assert.equal(await response.text(), '');
  }
  assert.equal((await fetch(new URL('legacy', session.url), { method: 'POST', redirect: 'manual' })).status, 405);
  assert.equal((await fetch(`${session.origin}/legacy`, { redirect: 'manual' })).status, 404);
  for (const path of ['index.html', 'app.js', 'styles.css', 'connection-input.js']) {
    assert.equal((await fetch(new URL(path, session.url))).status, 404, path);
  }
});

test('UA PRO dependencies and the accounts page remain available', async (t) => {
  const session = await startSetupServer({ timeoutMs: 10000 });
  t.after(() => session.close());
  for (const path of ['pro', 'pro.js', 'ui/pro.js', 'pro.css', 'theme.js', 'icon.svg', 'accounts', 'accounts.js', 'accounts.css', 'lib/ua-protocol.mjs', 'lib/ua-test-plan.mjs']) {
    const response = await fetch(new URL(path, session.url));
    assert.equal(response.status, 200, path);
    assert.ok((await response.text()).length > 0, path);
  }
});

test('legacy plugin opens unified management without creating or replacing host credentials', async (t) => {
  const directory = tempDir(t, 'single-ui');
  const store = createProfileStore(join(directory, 'profile.json'));
  const profile = { upstream: { baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture-key', authorizationMode: 'api-key' }, models: ['claude-fixture'] };
  await store.saveFromUi(profile);
  const before = await readFile(store.path, 'utf8');
  let started;
  let session;
  let writes = 0;
  const hooks = await createPlugin({ directory, client: { auth: { set: async () => { writes++; } } } }, {}, {
    store, readHostAuth: async () => ({}),
    startSetup: async (options) => { started = options; session = await startSetupServer({ ...options, timeoutMs: 10000 }); return session; },
  });
  assert.match(hooks.auth.methods[1].label, /UA PRO/);
  const authorization = await hooks.auth.methods[1].authorize();
  t.after(() => session?.close());
  const sessionClose = async () => {
    await fetch(new URL('api/cancel', authorization.url), { method: 'POST', headers: { Origin: new URL(authorization.url).origin, 'Content-Type': 'application/json' }, body: '{}' }).catch(() => {});
  };
  assert.equal(started.finishOnSave, false);
  assert.ok(started.uaService);
  assert.match(await (await fetch(authorization.url)).text(), /id="pro-shell"/);
  const preview = await started.uaService.execute('migration/preview', {});
  assert.equal(preview.available, true);
  await started.uaService.execute('migration/apply', { fingerprint: preview.fingerprint });
  assert.equal((await started.uaService.state()).connections.length, 1);
  assert.equal(await readFile(store.path, 'utf8'), before);
  const done = authorization.callback();
  await sessionClose();
  const result = await done;
  assert.equal(result.type, 'failed');
  assert.match(result.error, /UA PRO/);
  assert.equal(writes, 0);
});

test('retired first-load option cannot launch an editor or create host keys', async (t) => {
  let opened = 0;
  let writes = 0;
  const directory = tempDir(t, 'single-first-load');
  await createPlugin({ directory, magpie: { option: () => true }, client: { auth: { set: async () => { writes++; } } } }, {}, {
    store: createProfileStore(join(directory, 'profile.json')),
    startScheduler: () => {}, readHostAuth: async () => ({}),
    startSetup: async () => { opened++; throw new Error('unexpected first-load editor'); },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opened, 0);
  assert.equal(writes, 0);
  assert.equal(PROVIDER_ID, 'claude-code-ua');
});
