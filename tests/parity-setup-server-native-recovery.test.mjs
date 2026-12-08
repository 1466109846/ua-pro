import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from './scratch-path.mjs';
import { join } from 'node:path';
import { _internal } from '../index.mjs';
const PROVIDER_ID = 'claude-code-ua';
import { startSetupServer } from '../src/setup-server.mjs';
import { createProfileStore } from '../src/store.mjs';

for (const methodIndex of [1, 2]) {
  test(`native authorization method ${methodIndex} returns promptly while its saved operation remains recoverable`, { timeout: 5000 }, async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'magpie-native-recovery-'));
    const store = createProfileStore(join(home, 'profile.json'));
    const slot = `${PROVIDER_ID}#recovery`;
    let current = {
      type: 'api', key: 'dummy-native-secret',
      metadata: { endpoint: 'https://native.example.invalid/v1', note: 'preserve' },
    };
    let session;
    t.after(async () => { await session?.close(); await rm(home, { recursive: true, force: true }); });
    const plugin = await _internal.createPlugin({
      directory: home,
      magpie: { account: () => slot },
      client: { auth: { set: async ({ body }) => { current = structuredClone(body); return { data: true }; } } },
    }, {}, {
      store, installationId: 'test-native-recovery', accountManager: {},
      startScheduler: () => {},
      readHostAuth: async () => ({ [slot]: structuredClone(current) }),
      fetchImpl: async () => { throw new Error('This test must not contact an upstream'); },
      startSetup: async (options) => {
        session = await startSetupServer({ ...options, shutdownDelayMs: 0, saveRecoveryGraceMs: 2000 });
        return session;
      },
    });
    const flow = await plugin.auth.methods[methodIndex].authorize();
    const info = await (await fetch(new URL('api/config', session.url))).json();
    info.profile.upstream.baseUrl = current.metadata.endpoint;
    info.profile.upstream.apiKey = current.key;
    const operationId = `native-method-${methodIndex}`;
    const saved = await fetch(new URL('api/save', session.url), {
      method: 'POST', headers: { Origin: session.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ operationId, profile: info.profile }),
    });
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).info.session.state, methodIndex === 1 ? 'active' : 'saved');
    if (methodIndex === 1) {
      // Unified management remains open after a backend compatibility save.
      const closed = await fetch(new URL('api/cancel', session.url), {
        method: 'POST', headers: { Origin: session.origin, 'Content-Type': 'application/json' }, body: '{}',
      });
      assert.equal(closed.status, 200);
    }
    let watchdog;
    try {
      const outcome = await Promise.race([
        flow.callback(),
        new Promise((resolve) => { watchdog = setTimeout(() => resolve({ type: 'still-waiting' }), 1000); }),
      ]);
      assert.deepEqual(outcome, { type: 'success' });
    } finally { clearTimeout(watchdog); }
    const status = await fetch(new URL(`api/save-status?operationId=${operationId}`, session.url));
    assert.equal(status.status, 200);
    const body = await status.json();
    assert.equal(body.state, 'saved');
    assert.equal(body.info.session.state, methodIndex === 1 ? 'cancelled' : 'saved');
    assert.ok(!JSON.stringify(body).includes('dummy-native-secret'));
    assert.equal(current.metadata.note, 'preserve');
  });
}
