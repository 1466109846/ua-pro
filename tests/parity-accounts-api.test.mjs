import test from 'node:test';
import assert from 'node:assert/strict';
import { startSetupServer } from '../src/setup-server.mjs';

async function fixture(t, managerOverrides = {}, serverOptions = {}) {
  const calls = [];
  const account = { id: 'one', name: 'Test', accessToken: '', cookie: '', secrets: { accessToken: true, cookie: false } };
  const manager = {
    list: async () => ({ accounts: [account], totals: {} }),
    save: async (...args) => { calls.push(['save', ...args]); return account; },
    remove: async (id) => { calls.push(['remove', id]); return { removed: true }; },
    refresh: async (id) => { calls.push(['refresh', id]); return account; },
    refreshAll: async () => { calls.push(['refreshAll']); return manager.list(); },
    checkin: async (id) => { calls.push(['checkin', id]); return account; },
    checkinAll: async () => { calls.push(['checkinAll']); return manager.list(); },
    ...managerOverrides,
  };
  const profile = { version: 1 };
  const server = await startSetupServer({ store: { load: async () => profile, publicInfo: async () => ({ profile }) }, accountManager: manager, ...serverOptions });
  t.after(() => server.close());
  const post = (path, body, headers = {}) => fetch(new URL(path, server.url), { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: server.origin, ...headers }, body: JSON.stringify(body) });
  return { server, calls, account, post };
}

test('account endpoints list only public account data and serve a separate control page', async (t) => {
  const { server } = await fixture(t);
  const response = await fetch(new URL('api/accounts', server.url));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).accounts[0].accessToken, '');
  for (const file of ['accounts', 'accounts.js', 'accounts.css']) {
    assert.equal((await fetch(new URL(file, server.url))).status, 200);
  }
});

test('account mutations require the same origin and valid JSON', async (t) => {
  const { post, calls } = await fixture(t);
  assert.equal((await post('api/accounts/save', { account: {} }, { Origin: 'https://foreign.example.invalid' })).status, 403);
  assert.equal((await post('api/accounts/save', { account: {} }, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post('api/accounts/save', {})).status, 400);
  assert.equal((await post('api/accounts/remove', {})).status, 400);
  assert.deepEqual(calls, []);
});

test('saving an account preserves the management session for editing more accounts', async (t) => {
  const { server, post, calls } = await fixture(t);
  assert.equal((await post('api/accounts/save', { account: { name: 'new' }, clearSecrets: ['cookie'] })).status, 200);
  assert.deepEqual(calls[0], ['save', { name: 'new' }, ['cookie']]);
  assert.equal((await fetch(new URL('api/accounts', server.url))).status, 200);
  assert.equal((await post('api/accounts/save', { account: { name: 'second' } })).status, 200);
});

test('single and all account actions dispatch independently', async (t) => {
  const { post, calls } = await fixture(t);
  for (const action of ['refresh', 'checkin']) {
    assert.equal((await post(`api/accounts/${action}`, { id: 'one' })).status, 200);
    assert.equal((await post(`api/accounts/${action}`, {})).status, 200);
  }
  assert.equal((await post('api/accounts/remove', { id: 'one' })).status, 200);
  assert.deepEqual(calls, [['refresh', 'one'], ['refreshAll'], ['checkin', 'one'], ['checkinAll'], ['remove', 'one']]);
});

test('account validation errors do not leak arbitrary exception details', async (t) => {
  const { post } = await fixture(t, { save: async () => { const e = new Error('secret-test-token'); e.name = 'AccountValidationError'; e.fields = { siteUrl: '填写站点地址' }; e.status = 400; throw e; } });
  const response = await post('api/accounts/save', { account: {} });
  assert.equal(response.status, 400);
  const data = await response.json();
  assert.deepEqual(data.fields, { siteUrl: '填写站点地址' });
  assert.ok(!JSON.stringify(data).includes('secret-test-token'));
});

test('only a host-scoped management session can select and persist a binding', async (t) => {
  const binding = { account: 'claude-code-ua#one', selected: null, changed: false };
  const { server, post } = await fixture(t, { get: async id => { if (id !== 'one') throw Object.assign(new Error(), { status: 404 }); return { id }; } }, { hostBinding: binding });
  const data = await (await fetch(new URL('api/accounts', server.url))).json();
  assert.equal(data.binding.account, 'claude-code-ua#one');
  assert.equal((await post('api/accounts/bind', { id: 'one' })).status, 200);
  assert.equal(binding.selected, 'one');
  assert.equal(binding.changed, true);
  assert.equal((await post('api/accounts/bind', { id: 'missing' })).status, 404);
});

test('standalone setup cannot mutate a host account binding', async (t) => {
  const { post } = await fixture(t);
  assert.equal((await post('api/accounts/bind', { id: 'one' })).status, 409);
});

test('completion closes account management without requiring a routing profile save', async (t) => {
  const { server, post } = await fixture(t);
  assert.equal((await post('api/accounts/done', {})).status, 200);
  assert.equal((await server.finished).status, 'managed');
});
