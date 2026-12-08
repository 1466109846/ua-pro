import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { test } from './harness.mjs';
import { tempDir } from './scratch.mjs';
import { createDefaultProfile, normalizeProfile, mergeProfileSecrets, redactProfile, ProfileValidationError } from '../src/profile.mjs';
import { buildHeaders, HeaderBuildError } from '../src/headers.mjs';
import { connectionProfile, createModelDiscovery, modelRecords, AUTH_MARKER } from '../src/connection.mjs';
import { createAccountProfileStore } from '../src/account-profile.mjs';
import { createTransport, inspectJsonBody } from '../src/transport.mjs';
import { createProfileStore } from '../src/store.mjs';
import { resolveProfilePath, parseSetupArgs, openBrowser } from '../src/runtime.mjs';
import { createConnectionDiagnostics } from '../src/diagnostics.mjs';
const raw = () => { const p = createDefaultProfile(); p.upstream.baseUrl = 'https://relay.example/v1'; p.upstream.apiKey = 'test-secret'; return p; };

test('connection keeps explicit account auth modes, handles defaults and preserves alias model IDs', () => {
  for (const mode of ['api-key', 'bearer', 'custom', 'none']) {
    const p = raw(); p.upstream.authorizationMode = mode; p.upstream.authorizationValue = 'Custom account-secret';
    const auth = { type: 'api', key: 'account-key', metadata: { baseURL: p.upstream.baseUrl, claudeProfile: redactProfile(p) } };
    auth.metadata.claudeProfile.upstream.authorizationValue = p.upstream.authorizationValue;
    const effective = connectionProfile(null, auth);
    assert.equal(effective.upstream.authorizationMode, mode); assert.equal(effective.upstream.apiKey, 'account-key');
    assert.equal(buildHeaders({ profile: effective }).get('authorization'), mode === 'custom' ? 'Custom account-secret' : mode === 'bearer' ? 'Bearer account-key' : null);
  }
  const seed = createDefaultProfile(); seed.headers.userAgent = 'global-agent'; seed.parameters.defaults = { max_tokens: 4096 }; seed.headers.extra = [{ name: 'x-global', value: 'explicit', enabled: true }];
  const auth = { type: 'api', key: 'account-key', metadata: { baseURL: 'https://other.example/api' } };
  const connected = connectionProfile(raw(), auth, {}, seed);
  assert.equal(connected.headers.userAgent, 'global-agent'); assert.equal(connected.parameters.defaults.max_tokens, 4096); assert.equal(connected.upstream.authorizationValue, '');
  const record = modelRecords(connected, ['alias'], { alias: { id: 'existing-id', name: 'Friendly', limit: { context: 42 }, api: { id: 'real-upstream-id' } } }).alias;
  assert.equal(record.id, 'existing-id'); assert.equal(record.api.id, 'real-upstream-id'); assert.equal(record.name, 'Friendly'); assert.equal(record.limit.context, 42);
  const store = createAccountProfileStore({ auth, defaults: seed, writeAuth: async () => {} });
  return store.load().then(p => assert.equal(p.headers.userAgent, 'global-agent'));
});

test('header context uses Claude session IDs, preserves request IDs and real Messages context', async () => {
  const { contextFromRequest } = await import('../src/transport.mjs');
  const context = contextFromRequest({ headers: new Headers({ 'x-claude-code-session-id': 'real-session', 'x-client-request-id': 'real-request' }), body: { model: 'claude-upstream', output_config: { effort: 'high' } }, now: () => 1234, uuid: () => 'generated' });
  assert.equal(context['session.id'], 'real-session'); assert.equal(context['request.id'], 'real-request'); assert.equal(context['model.id'], 'claude-upstream'); assert.equal(context['reasoning.effort'], 'high'); assert.equal(context.timestamp, 1234);
  const p = raw(); p.client.preset = 'none';
  assert.equal(buildHeaders({ profile: p, baseHeaders: { 'x-app': 'host', 'user-agent': 'host', 'x-client-request-id': 'real-request' }, context: { 'request.id': 'generated' } }).get('x-client-request-id'), 'real-request');
  let sent;
  await createModelDiscovery({ fetchImpl: async (_, init) => { sent = init; return Response.json({ data: [{ id: 'c' }] }); } })({ ...raw(), headers: { ...p.headers, sessionId: 'literal-session', clientRequestId: 'literal-request' } });
  assert.equal(sent.headers.has('x-claude-code-session-id'), false); assert.equal(sent.headers.has('x-client-request-id'), false);
});

test('key rotation drops scoped custom secret and headers copied from old credential', async () => {
  const p = raw(); p.upstream.authorizationMode = 'custom'; p.upstream.authorizationValue = 'Custom old-secret'; p.headers.extra = [{ name: 'x-service', value: 'old-scope', enabled: true }];
  assert.equal(connectionProfile(null, { type: 'api', key: 'new-key', metadata: { baseURL: 'https://other.example/v1', claudeProfile: p } }).upstream.authorizationValue, '');
  const auth = { type: 'api', key: 'test-secret', metadata: { baseURL: p.upstream.baseUrl, claudeProfile: { ...p, upstream: { ...p.upstream, apiKey: '' } } } };
  const store = createAccountProfileStore({ auth, writeAuth: async () => {} });
  const next = redactProfile(await store.load()); next.upstream.apiKey = 'rotated-key';
  await assert.rejects(store.prepareFromUi(next), ProfileValidationError);
  next.headers.extra = [];
  await assert.rejects(store.prepareFromUi(next), ProfileValidationError);
  const dedicated = raw(); dedicated.headers.userAgent = 'old-private-scope';
  const oldAuth = { type: 'api', key: 'test-secret', metadata: { baseURL: dedicated.upstream.baseUrl, claudeProfile: redactProfile(dedicated) } };
  const dedicatedStore = createAccountProfileStore({ auth: oldAuth, writeAuth: async () => {} });
  const draft = redactProfile(await dedicatedStore.load()); draft.upstream.apiKey = 'new-key';
  await assert.rejects(dedicatedStore.prepareFromUi(draft), ProfileValidationError);
});

test('unknown and malformed profile values have field errors and no input echo', () => {
  const cases = [null, [], { version: 2 }, { upstream: [] }, { upstream: { baseUrl: 3 } }, { ...raw(), models: 'bad' }, { ...raw(), models: [''] }, { ...raw(), models: [3] }, { ...raw(), models: ['bad\n'] }, { ...raw(), client: [] }, { ...raw(), client: { preset: 'bad' } }, { ...raw(), client: { version: '\n' } }, { ...raw(), headers: [] }, { ...raw(), headers: { acceptMode: 'bad' } }, { ...raw(), headers: { acceptMode: 'custom' } }, { ...raw(), headers: { extra: {} } }, { ...raw(), headers: { extra: [null] } }, { ...raw(), headers: { extra: [{ name: 'bad space', value: 'a' }] } }, { ...raw(), headers: { extra: [{ name: 'x-ok', value: 3 }] } }, { ...raw(), headers: { extra: [{ name: 'x-ok', value: 'ok', enabled: 'bad' }] } }];
  for (const p of cases) assert.throws(() => normalizeProfile(p), e => e instanceof ProfileValidationError && Object.keys(e.fields).length > 0);
  for (const auth of [{ authorizationMode: 'bad' }, { authorizationMode: 'custom', authorizationValue: '' }, { apiMode: 'responses' }, { apiKey: '\n' }]) assert.throws(() => normalizeProfile({ ...raw(), upstream: { ...raw().upstream, ...auth } }), ProfileValidationError);
  for (const template of ['{{bad}}', '{{session.id}', '}}bad{{', '{{{{session.id}}', 'bad\t', 'bad\u0100', 'bad\u{1F600}']) assert.throws(() => normalizeProfile({ ...raw(), headers: { userAgent: template } }), ProfileValidationError);
  assert.equal(normalizeProfile(createDefaultProfile(), { allowBlank: true }).upstream.apiKey, '');
  assert.deepEqual(redactProfile(null), createDefaultProfile());
});

test('unknown profile keys fail with fixed section paths and never echo malicious keys', () => {
  const secret = 'secret-value-never-echo';
  for (const section of ['profile', 'upstream', 'client', 'headers']) {
    const p = raw(); if (section === 'profile') p[secret] = 'value'; else p[section][secret] = 'value';
    assert.throws(() => normalizeProfile(p), error => error instanceof ProfileValidationError && Object.hasOwn(error.fields, section) && !JSON.stringify(error.fields).includes(secret));
  }
  const p = raw(); p.headers.extra = [{ name: 'x-test', value: 'safe', [secret]: 'value' }];
  assert.throws(() => normalizeProfile(p), error => error instanceof ProfileValidationError && !JSON.stringify(error.fields).includes(secret));
});

test('secret merge rejects target path carryover and supports blank or cleared values safely', () => {
  const p = raw(); p.headers.userAgent = 'private-service-agent';
  const next = redactProfile(p); next.upstream.baseUrl = 'https://relay.example/other'; next.upstream.apiKey = p.upstream.apiKey;
  assert.throws(() => mergeProfileSecrets(next, p), ProfileValidationError);
  next.upstream.apiKey = 'new-service-key'; assert.throws(() => mergeProfileSecrets(next, p), ProfileValidationError);
  next.headers.userAgent = ''; assert.equal(mergeProfileSecrets(next, p).upstream.apiKey, 'new-service-key');
  const publicCopy = redactProfile(p); publicCopy.upstream.authorizationMode = 'none';
  assert.equal(mergeProfileSecrets(publicCopy, p, ['apiKey']).upstream.apiKey, '');
  assert.throws(() => mergeProfileSecrets(publicCopy, p, null), ProfileValidationError);
  assert.throws(() => mergeProfileSecrets(null, p), ProfileValidationError);
});

test('headers reject injection from context, omit missing variables and honor null deletes', () => {
  const p = raw(); p.headers.extra = [{ name: 'user-agent', value: null, enabled: true }, { name: 'x-off', value: 'unused', enabled: false }, { name: 'x-missing', value: 'prefix-{{session.id}}', enabled: true }];
  const headers = buildHeaders({ profile: p });
  assert.equal(headers.has('user-agent'), false); assert.equal(headers.has('x-off'), false); assert.equal(headers.has('x-missing'), false);
  assert.throws(() => buildHeaders({ profile: p, context: { 'session.id': 'unsafe\nvalue' } }), HeaderBuildError);
  assert.throws(() => buildHeaders({ profile: null }), HeaderBuildError);
  assert.throws(() => buildHeaders({ profile: p, baseHeaders: { 'bad name': 'value' } }), HeaderBuildError);
  p.client.version = '9.1'; p.headers.extra = [];
  assert.match(buildHeaders({ profile: p }).get('user-agent'), /^claude-cli\/9\.1 /);
  p.client.preset = 'claude-cli'; assert.match(buildHeaders({ profile: p }).get('user-agent'), /external, cli/);
});

test('headers fill JSON content type without replacing caller and auto Accept respects caller', () => {
  const p = raw();
  assert.equal(buildHeaders({ profile: p }).get('content-type'), 'application/json');
  assert.equal(buildHeaders({ profile: p, baseHeaders: { 'content-type': 'application/custom' } }).get('content-type'), 'application/custom');
  p.headers.acceptMode = 'auto';
  assert.equal(buildHeaders({ profile: p, stream: true, baseHeaders: { accept: 'application/host' } }).get('accept'), 'application/host');
  assert.equal(buildHeaders({ profile: p, stream: true }).get('accept'), 'text/event-stream');
});

test('transport handles all byte ranges and rejects configured invalid or compressed JSON before fetch', async () => {
  const p = raw(); p.parameters = { defaults: { max_tokens: 1024 }, overrides: {}, remove: [] };
  let calls = 0; let sent;
  const transport = createTransport({ getProfile: async () => p, fetchImpl: async (_, init) => { calls++; sent = init; return new Response('ok'); } });
  const bytes = new TextEncoder().encode('xx{"model":"c","messages":[]}xx');
  for (const body of [bytes.slice(2, -2).buffer, new DataView(bytes.buffer, 2, bytes.length - 4), bytes.subarray(2, -2), new Blob(['{"model":"c","messages":[]}'])]) {
    await transport(new URL('https://relay.example/v1/messages'), { method: 'POST', body }); assert.equal(JSON.parse(sent.body).max_tokens, 1024);
  }
  for (const body of ['bad', new Uint8Array([255]), undefined, 3]) await assert.rejects(transport('https://relay.example/v1/messages', { method: 'POST', body }), TypeError);
  await assert.rejects(transport('https://relay.example/v1/messages', { method: 'POST', body: '{}', headers: { 'content-encoding': 'gzip' } }), /content-encoding/);
  assert.equal(calls, 4);
  for (const url of ['https://relay.example/v10/messages', 'https://relay.example/v1/messages#fragment', 'https://u:p@relay.example/v1/messages', 'invalid']) await assert.rejects(transport(url));
  await assert.rejects(createTransport({ getProfile: async () => null })('https://relay.example/v1/messages'));
  assert.deepEqual(await inspectJsonBody('', {}, 1), {});
  assert.deepEqual(await inspectJsonBody(null, { body: 'abc' }, 1), {});
  assert.deepEqual(await inspectJsonBody(null, { body: bytes.buffer }, 1), {});
});

test('concurrent native sessions sharing storage reject the stale write, even during async persistence', async t => {
  let auth = { type: 'api', key: 'key', metadata: { baseURL: 'https://relay.example/v1' } }; let writes = 0;
  const options = { auth, path: join(tempDir(t, 'core-auth'), 'plugin-auth.json'), readAuth: async () => structuredClone(auth), writeAuth: async value => { await new Promise(resolve => setTimeout(resolve, 5)); auth = value; writes++; } };
  const first = createAccountProfileStore(options); const second = createAccountProfileStore(options);
  const one = redactProfile(await first.load()); const two = redactProfile(await second.load()); one.headers.userAgent = 'one'; two.headers.userAgent = 'two';
  const results = await Promise.allSettled([first.saveFromUi(one), second.saveFromUi(two)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1); assert.equal(results.filter(result => result.status === 'rejected').length, 1); assert.equal(writes, 1);
});

test('native account saves are queued and failures never mutate session auth', async () => {
  const auth = { type: 'api', key: 'key', metadata: { baseURL: 'https://relay.example/v1' } };
  assert.throws(() => createAccountProfileStore({ auth: { type: 'api', key: AUTH_MARKER } }), ProfileValidationError);
  const unreadable = createAccountProfileStore({ auth, readAuth: async () => { throw new Error('private'); } });
  await assert.rejects(unreadable.prepareFromUi(raw()), /无法读取/);
  const store = createAccountProfileStore({ auth, writeAuth: async () => { throw new Error('private'); } });
  await assert.rejects(store.saveFromUi(redactProfile(await store.load())), /保存失败/);
  assert.deepEqual(store.getAuth(), auth);
});

test('discovery errors retain codes and only 401 expires auth, with body and pending bounds', async () => {
  for (const [status, code] of [[403, 'forbidden'], [404, 'unsupported-list'], [405, 'unsupported-list'], [429, 'rate-limited'], [503, 'upstream-error'], [400, 'http-error'], [201, 'invalid-response']]) {
    const discover = createModelDiscovery({ fetchImpl: async () => new Response('{}', { status }) });
    await assert.rejects(discover(raw(), { force: true, requireStatus200: true }), e => e.code === code && e.signIn === undefined && e.httpStatus === status);
  }
  const invalid = createModelDiscovery({ fetchImpl: async () => Response.json({ data: 'bad' }) }); await assert.rejects(invalid(raw()), e => e.code === 'invalid-shape');
  const network = createModelDiscovery({ fetchImpl: async () => { throw new Error('private-secret'); } }); await assert.rejects(network(raw()), e => e.code === 'network' && !e.message.includes('private-secret'));
  const streamed = createModelDiscovery({ fetchImpl: async () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(1048577)); c.close(); } })) }); await assert.rejects(streamed(raw()), e => e.code === 'too-large');
  const stalled = createModelDiscovery({ timeoutMs: 5, fetchImpl: async () => new Response(new ReadableStream({ pull() { return new Promise(() => {}); } })) }); await assert.rejects(stalled(raw()), e => e.code === 'timeout');
  const nullBody = createModelDiscovery({ fetchImpl: async () => new Response(null) }); await assert.rejects(nullBody(raw()), e => e.code === 'invalid-shape');
});

test('diagnostics maps every failure to safe fixed fields and checks explicit models too', async () => {
  for (const status of [401, 403, 404, 429, 503, 302, 400]) {
    const check = createConnectionDiagnostics({ fetchImpl: async () => new Response('private secret body', { status }) });
    const result = await check(raw()); assert.equal(result.checks.generation, 'not-tested'); assert.equal(result.httpStatus, status); assert.deepEqual(result.modelIds, []); assert.equal(JSON.stringify(result).includes('private secret'), false);
  }
  const p = raw(); p.models = ['manual']; let calls = 0;
  await createConnectionDiagnostics({ fetchImpl: async () => { calls++; return Response.json({ data: [{ id: 'discovered' }] }); } })(p); assert.equal(calls, 1);
  assert.equal((await createConnectionDiagnostics({ timeoutMs: 5, fetchImpl: async () => new Promise(() => {}) })(p)).code, 'timeout');
  await assert.rejects(createConnectionDiagnostics()(null), ProfileValidationError);
});

test('store errors preserve originals and standalone public defaults are unconfigured', async t => {
  const directory = tempDir(t, 'core-store'); const path = join(directory, 'profile.json');
  const store = createProfileStore(path); const info = await store.publicInfo(); assert.equal(info.configured, false); assert.equal(info.secrets.apiKey, false);
  assert.throws(() => createProfileStore('relative'));
  await mkdir(path); await assert.rejects(store.load(), /普通文件/);
  const denied = createProfileStore(path, { io: { lstat: async () => { throw Object.assign(new Error('private'), { code: 'EACCES' }); } } }); await assert.rejects(denied.load(), /权限/);
  const huge = createProfileStore(path, { io: { lstat: async () => ({ isFile: () => true, isSymbolicLink: () => false, size: 262145 }) } }); await assert.rejects(huge.load(), /过大/);
  const readDenied = createProfileStore(path, { io: { lstat: async () => ({ isFile: () => true, isSymbolicLink: () => false, size: 1 }), readFile: async () => { throw new Error(); } } }); await assert.rejects(readDenied.load(), /权限/);
});

test('runtime argument and browser launching rules stay local and never invoke shells', async () => {
  const absolute = resolveProfilePath({ env: {} });
  assert.equal(parseSetupArgs(['--config', absolute, '--port', '65535', '--help']).help, true);
  for (const args of [['--config'], ['--config', 'relative'], ['--port', '65536'], ['--port', '-1'], ['--port'], ['unknown']]) assert.throws(() => parseSetupArgs(args));
  await assert.rejects(openBrowser('https://relay.example/setup'));
  for (const platform of ['win32', 'darwin', 'linux']) {
    let invoked;
    assert.equal(await openBrowser('http://127.0.0.1:1234/setup', { platform, launch(command, args, options) { invoked = { command, args, options }; const child = new EventEmitter(); child.unref = () => {}; queueMicrotask(() => child.emit('spawn')); return child; } }), true);
    assert.equal(invoked.options.shell, false);
  }
  assert.equal(await openBrowser('http://127.0.0.1:1234/setup', { launch() { throw new Error(); } }), false);
  assert.equal(await openBrowser('http://127.0.0.1:1234/setup', { launch() { const child = new EventEmitter(); queueMicrotask(() => child.emit('error', new Error())); return child; } }), false);
});
