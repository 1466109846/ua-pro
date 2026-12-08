import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from './scratch-path.mjs';
import { _internal } from '../index.mjs';
const ClaudeProfilePlugin = (input, dependencies) => _internal.createPlugin(input, {}, dependencies);

function fixture(extra = {}) {
  const accounts = [
    { id: 'one', name: 'First', unit: 'USD', enabled: true, checkinEnabled: true, snapshot: { remaining: 4, used: 6, deltaBalance: -1, deltaUsed: 1, at: '2026-11-06T00:00:00Z' }, status: { stale: false }, checkin: { state: 'success', reward: 0.5 } },
    { id: 'two', name: 'Second', unit: 'credits', enabled: true, checkinEnabled: true, snapshot: { remaining: 10, used: 2, deltaBalance: 3, deltaUsed: 2, at: '2026-11-06T00:00:00Z' }, status: { stale: true, error: '临时不可用' }, checkin: { state: 'error', message: '需要有效凭据' } },
  ];
  let refreshes = 0; let checkins = 0;
  const manager = {
    list: async () => ({ accounts, totals: {} }),
    get: async id => accounts.find(account => account.id === id),
    refresh: async id => { refreshes++; return manager.get(id); },
    checkin: async id => { checkins++; return manager.get(id); },
    ...extra,
  };
  const store = { path: join(tmpdir(), 'isolated-accounts-host', 'profile.json'), load: async () => null };
  return { manager, store, counts: () => ({ refreshes, checkins }) };
}
const bound = id => async () => ({ metadata: { newApiAccountId: id } });

test('host manual checkin remains available when the bound account owns a daily timer', async () => {
  const { manager, store, counts } = fixture({ get: async () => ({ name: 'First', unit: 'USD', enabled: true, checkinEnabled: true, checkin: { state: 'success', reward: 0.5 }, schedule: { enabled: true, time: '09:30', timeZone: 'UTC' } }) });
  const plugin = await ClaudeProfilePlugin({}, { store, accountManager: manager, startScheduler: () => ({ stop() {} }), installationId: 'test-id' });
  const result = await plugin.auth.checkin(bound('one'));
  assert.equal(result.outcome, 'claimed');
  assert.equal(counts().checkins, 1);
});

function accountFixture(overrides = {}) {
  const slot = overrides.slot ?? 'claude-code-ua#slot';
  let auths = overrides.auth === null ? {} : { [slot]: structuredClone(overrides.auth ?? {
    type: 'api', key: 'native-real-key', label: 'keep-label', customField: 'preserve',
    metadata: { endpoint: 'https://native.example.invalid/v1', newApiAccountId: 'site-account-a', note: 'keep-this' },
  }) };
  const writes = [];
  let binding;
  let setupOptions;
  const client = overrides.noClient ? undefined : {
    auth: {
      set: async ({ path, body }) => {
        writes.push({ path, body: structuredClone(body) });
        auths[path.id] = structuredClone(body);
        return { data: true };
      },
    },
  };
  return {
    slot,
    client,
    writes,
    get auths() { return auths; },
    set auths(value) { auths = value; },
    replaceAuth(value) { auths = value; },
    setBinding(value) { binding = value; },
    async plugin(manager, store) {
      return ClaudeProfilePlugin(
        { magpie: { account: () => slot }, ...(client ? { client } : {}) },
        {
          store, startScheduler: () => ({ stop() {} }), installationId: 'test-id', accountManager: manager,
          readHostAuth: async () => structuredClone(auths),
          startSetup: async (options) => {
            setupOptions = options;
            binding = options.hostBinding;
            return { url: 'http://127.0.0.1:1234/test/', finished: Promise.resolve({ status: 'managed' }), close: async () => {} };
          },
        },
      );
    },
    binding() { return binding; },
    setupOptions() { return setupOptions; },
  };
}

async function accountsFlow(t, overrides = {}) {
  const { manager, store } = fixture();
  const state = accountFixture(overrides);
  const plugin = await state.plugin(manager, store);
  const flow = await plugin.auth.methods.find(entry => entry.label.includes('账号')).authorize();
  return { flow, manager, ...state };
}

test('Magpie account management login opens its page and preserves native auth without rewriting', async (t) => {
  const { flow, manager, auths, writes, slot, setupOptions } = await accountsFlow(t);
  assert.equal(flow.url, 'http://127.0.0.1:1234/test/accounts');
  assert.equal(setupOptions().accountManager, manager);
  assert.deepEqual(await flow.callback(), { type: 'success' });
  assert.equal(writes.length, 0);
  assert.equal(auths[slot].key, 'native-real-key');
  assert.equal(auths[slot].customField, 'preserve');
});

test('management callback writes the binding to the captured slot, verifies it and returns no key', async (t) => {
  const { flow, auths, writes, slot, binding, auths: initial } = await accountsFlow(t);
  const before = structuredClone(initial[slot]);
  binding().changed = true;
  binding().selected = 'two';
  assert.deepEqual(await flow.callback(), { type: 'success' });
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].path, { id: slot });
  assert.deepEqual(writes[0].body, { ...before, metadata: { ...before.metadata, newApiAccountId: 'two' } });
  assert.deepEqual(auths[slot], writes[0].body);
  assert.equal(auths[slot].key, 'native-real-key');
  assert.equal(auths[slot].customField, 'preserve');
});

test('management callback refuses to overwrite key or metadata changed while the page was open', async (t) => {
  const { flow, auths, writes, slot, binding } = await accountsFlow(t);
  auths[slot] = { ...auths[slot], key: 'rotated-elsewhere', metadata: { ...auths[slot].metadata, newApiAccountId: 'elsewhere' } };
  binding().changed = true;
  binding().selected = 'two';
  const outcome = await flow.callback();
  assert.equal(outcome.type, 'failed');
  assert.equal(writes.length, 0);
  assert.equal(auths[slot].key, 'rotated-elsewhere');
  assert.equal(auths[slot].metadata.newApiAccountId, 'elsewhere');
});

test('management binding fails rather than pretending to save without host auth write support', async (t) => {
  const { flow, auths, slot, binding } = await accountsFlow(t, { noClient: true });
  const before = structuredClone(auths[slot]);
  binding().changed = true;
  binding().selected = 'two';
  const outcome = await flow.callback();
  assert.equal(outcome.type, 'failed');
  assert.deepEqual(auths[slot], before);
});

test('Magpie usage reports only its bound balance with consumption deltas', async () => {
  const { manager, store, counts } = fixture();
  const plugin = await ClaudeProfilePlugin({}, { store, startScheduler: () => ({ stop() {} }), installationId: 'test-id', accountManager: manager });
  const usage = await plugin.auth.usage(bound('two'), {});
  assert.equal(counts().refreshes, 1);
  const text = JSON.stringify(usage);
  assert.doesNotMatch(text, /First/);
  assert.match(text, /Second/);
  assert.match(text, /credits/);
  assert.match(text, /缓存/);
  assert.match(text, /增量/);
  assert.equal(usage.signIn, 'kept');
});

test('Magpie checkin reports a failed binding without operating another account', async () => {
  const { manager, store, counts } = fixture();
  const plugin = await ClaudeProfilePlugin({}, { store, startScheduler: () => ({ stop() {} }), installationId: 'test-id', accountManager: manager });
  const result = await plugin.auth.checkin(bound('two'), {});
  assert.equal(counts().checkins, 1);
  assert.doesNotMatch(result.message, /First/);
  assert.match(result.message, /Second/);
  assert.equal(result.outcome, 'failed');
});

test('Magpie checkin differentiates claimed, already, captcha and inactive accounts', async () => {
  for (const [state, expected] of [['success', 'claimed'], ['already', 'done'], ['requires_verification', 'captcha'], ['disabled', 'inactive']]) {
    const { manager, store } = fixture({ checkin: async () => ({ name: 'One', enabled: true, checkinEnabled: true, unit: 'USD', checkin: { state, reward: null } }) });
    const plugin = await ClaudeProfilePlugin({}, { store, startScheduler: () => ({ stop() {} }), installationId: 'test-id', accountManager: manager });
    assert.equal((await plugin.auth.checkin(bound('one'))).outcome, expected);
  }
  const { manager, store } = fixture();
  const plugin = await ClaudeProfilePlugin({}, { store, startScheduler: () => ({ stop() {} }), installationId: 'test-id', accountManager: manager });
  assert.equal((await plugin.auth.checkin()).outcome, 'inactive');
  assert.match((await plugin.auth.usage()).windows[0].display, /未绑定/);
});
