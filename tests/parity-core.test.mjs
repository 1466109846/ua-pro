import assert from 'node:assert/strict';
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from './harness.mjs';
import { tempDir } from './scratch.mjs';
import { createDefaultProfile, normalizeProfile, redactProfile, mergeProfileSecrets, ProfileValidationError, CLIENT_PRESETS, DEFAULT_METADATA_TEMPLATES, VARIABLE_DEFINITIONS } from '../src/profile.mjs';
import { buildHeaders } from '../src/headers.mjs';
import { AUTH_MARKER, connectionProfile, modelRecords, createModelDiscovery } from '../src/connection.mjs';
import { createAccountProfileStore } from '../src/account-profile.mjs';
import { createTransport, contextFromRequest } from '../src/transport.mjs';
import { createProfileStore } from '../src/store.mjs';
import { resolveProfilePath, parseSetupArgs } from '../src/runtime.mjs';
import { createConnectionDiagnostics } from '../src/diagnostics.mjs';

const fixture = JSON.parse(await readFile(new URL('./fixtures/claude-vscode-headers.json', import.meta.url), 'utf8'));
const raw = () => ({ ...createDefaultProfile(), upstream: { ...createDefaultProfile().upstream, baseUrl: 'https://relay.example/v1', apiKey: 'test-secret' } });
const profile = () => normalizeProfile(raw());

test('Claude profile defaults, presets and parameters contain no Codex identity', () => {
  const p = profile();
  assert.equal(createDefaultProfile().upstream.baseUrl, '');
  assert.equal(p.upstream.apiMode, 'anthropic');
  assert.equal(p.upstream.authorizationMode, 'api-key');
  assert.deepEqual(p.parameters, { defaults: {}, overrides: {}, remove: [] });
  assert.deepEqual(DEFAULT_METADATA_TEMPLATES, {});
  assert.deepEqual(Object.keys(CLIENT_PRESETS['claude-vscode'].headers).sort(), Object.keys(fixture).sort());
  assert.deepEqual(CLIENT_PRESETS['claude-vscode'].headers, fixture);
  assert.equal(VARIABLE_DEFINITIONS.some(v => /installation|device|actor/.test(v.name)), false);
});

test('normalization rejects unsafe URLs, secrets, templates, extras and protected body fields', () => {
  for (const baseUrl of ['http://remote.example/v1', 'https://user:pass@relay.example/v1', 'https://relay.example/v1?key=x', 'https://relay.example/v1/messages']) {
    const p = raw(); p.upstream.baseUrl = baseUrl;
    assert.throws(() => normalizeProfile(p), ProfileValidationError);
  }
  for (const name of ['authorization', 'X-Api-Key', 'content-length', 'cookie', 'x-magpie-private', 'x-openai-actor-authorization']) {
    const p = raw(); p.headers.extra = [{ name, value: 'bad' }];
    assert.throws(() => normalizeProfile(p), ProfileValidationError);
  }
  const p = raw(); p.headers.userAgent = 'bad\r\nsecret';
  assert.throws(() => normalizeProfile(p), ProfileValidationError);
  p.headers.userAgent = '{{installation.id}}';
  assert.throws(() => normalizeProfile(p), ProfileValidationError);
  p.headers.userAgent = ''; p.parameters.overrides.model = 'other';
  assert.throws(() => normalizeProfile(p), ProfileValidationError);
});

test('headers force all 14 preset values, then honor explicit fields and extras', () => {
  const p = profile();
  let headers = buildHeaders({ profile: p, baseHeaders: { 'user-agent': 'host', 'x-app': 'host', 'authorization': 'old', 'cookie': 'private', 'x-magpie-token': 'private' } });
  for (const [key, value] of Object.entries(fixture)) assert.equal(headers.get(key), value, key);
  assert.equal(headers.get('x-api-key'), 'test-secret');
  for (const key of ['authorization', 'cookie', 'x-magpie-token', 'x-codex-turn-metadata']) assert.equal(headers.has(key), false);
  p.headers.userAgent = 'explicit'; p.headers.anthropicVersion = '2024-01-01';
  p.headers.extra = [{ name: 'User-Agent', value: 'last', enabled: true }, { name: 'x-any', value: '{{session.id}}', enabled: true }];
  headers = buildHeaders({ profile: p, context: { 'session.id': 'host-session', 'request.id': 'request-only' } });
  assert.equal(headers.get('user-agent'), 'last');
  assert.equal(headers.get('anthropic-version'), '2024-01-01');
  assert.equal(headers.get('x-claude-code-session-id'), 'host-session');
  assert.equal(headers.get('x-client-request-id'), 'request-only');
  assert.equal(headers.get('x-any'), 'host-session');
  p.client.preset = 'none'; p.headers.extra = []; p.headers.userAgent = '';
  headers = buildHeaders({ profile: p });
  assert.equal(headers.has('user-agent'), false);
  assert.equal(headers.has('x-app'), false);
});

test('authorization modes and accept settings select only configured credentials', () => {
  const p = profile();
  for (const mode of ['api-key', 'bearer', 'custom', 'none']) {
    p.upstream.authorizationMode = mode; p.upstream.authorizationValue = 'Custom value';
    const h = buildHeaders({ profile: p, baseHeaders: { authorization: 'incoming', 'x-api-key': 'incoming' } });
    assert.equal(h.get('x-api-key'), mode === 'api-key' ? 'test-secret' : null);
    assert.equal(h.get('authorization'), mode === 'bearer' ? 'Bearer test-secret' : mode === 'custom' ? 'Custom value' : null);
  }
  for (const [mode, expected] of [['auto', 'text/event-stream'], ['sse', 'text/event-stream'], ['custom', 'text/plain']]) {
    p.headers.acceptMode = mode; p.headers.acceptValue = 'text/plain';
    assert.equal(buildHeaders({ profile: p, stream: true }).get('accept'), expected);
  }
});

test('secret merging redacts output and refuses retained service headers on endpoint changes', () => {
  const p = profile(); p.headers.extra = [{ name: 'x-service', value: 'private-value', enabled: true }];
  const redacted = redactProfile(p);
  assert.equal(redacted.upstream.apiKey, '');
  assert.equal(mergeProfileSecrets(redacted, p).upstream.apiKey, 'test-secret');
  const other = structuredClone(redacted); other.upstream.baseUrl = 'https://other.example/v1'; other.upstream.apiKey = 'new-secret';
  assert.throws(() => mergeProfileSecrets(other, p), ProfileValidationError);
  other.headers = createDefaultProfile().headers;
  assert.equal(mergeProfileSecrets(other, p).upstream.apiKey, 'new-secret');
  assert.throws(() => mergeProfileSecrets(redacted, p, ['unknown']), ProfileValidationError);
});

test('native account connection uses local key and isolates changed endpoint or key', () => {
  const p = profile(); p.headers.extra = [{ name: 'x-old', value: 'private', enabled: true }];
  const next = connectionProfile(p, { type: 'api', key: 'new-key', metadata: { baseURL: 'https://other.example/v1' } });
  assert.equal(next.upstream.apiKey, 'new-key');
  assert.equal(next.upstream.authorizationMode, 'api-key');
  assert.deepEqual(next.headers.extra, []);
  assert.deepEqual(connectionProfile(p, { type: 'api', key: 'new-key', metadata: { baseURL: p.upstream.baseUrl } }).headers.extra, []);
  assert.equal(connectionProfile(p, { type: 'api', key: AUTH_MARKER }).upstream.apiKey, 'test-secret');
});

test('native profile saves metadata, strips duplicate key and rejects stale concurrent sessions', async () => {
  let auth = { type: 'api', key: 'native-key', metadata: { baseURL: 'https://relay.example/v1', unrelated: 'kept' } };
  const options = { auth, readAuth: async () => structuredClone(auth), writeAuth: async value => { auth = value; } };
  const first = createAccountProfileStore(options); const stale = createAccountProfileStore(options);
  const p = await first.load(); p.headers.userAgent = 'account-agent';
  await first.saveFromUi(redactProfile(p));
  assert.equal(auth.metadata.baseURL, p.upstream.baseUrl);
  assert.equal(auth.metadata.claudeProfile.upstream.apiKey, '');
  assert.equal(auth.metadata.unrelated, 'kept');
  await assert.rejects(stale.saveFromUi(redactProfile(await stale.load())), /变化/);
  assert.equal((await first.publicInfo()).secrets.apiKey, true);
  assert.equal((await first.load()).headers.userAgent, 'account-agent');
});

test('transport returns original response and preserves raw body and abort signal', async () => {
  const response = new Response('data: hello\n\n', { headers: { 'content-type': 'text/event-stream' } });
  const controller = new AbortController(); const bytes = new TextEncoder().encode('{ "model":"c", "stream":true }');
  let sent;
  const transport = createTransport({ getProfile: async () => profile(), uuid: () => 'request-id', fetchImpl: async (url, init) => { sent = init; return response; } });
  assert.equal(await transport('https://relay.example/v1/messages', { method: 'POST', body: bytes, signal: controller.signal }), response);
  assert.equal(sent.body, bytes); assert.equal(sent.signal, controller.signal); assert.equal(sent.redirect, 'manual');
  assert.equal(sent.headers.get('x-client-request-id'), 'request-id');
  assert.equal(sent.headers.has('x-claude-code-session-id'), false);
  await assert.rejects(transport('https://other.example/v1/messages'), /上游/);
  const failure = new DOMException('cancel', 'AbortError');
  const aborted = createTransport({ getProfile: async () => profile(), fetchImpl: async () => { throw failure; } });
  await assert.rejects(aborted('https://relay.example/v1/messages'), e => e === failure);
  assert.deepEqual(contextFromRequest({ uuid: () => 'r', now: () => 1234 }), { 'request.id': 'r', timestamp: 1234 });
});

test('Messages overrides apply only to exact messages POST, keeping protected payload data', async () => {
  const p = profile(); p.parameters = { defaults: { max_tokens: 2048 }, overrides: { temperature: 0.2 }, remove: ['metadata.trace'] };
  const original = '{ "model":"claude", "messages":[{"role":"user","content":"hi"}], "stream":true, "metadata":{"trace":"x"} }';
  let sent;
  const transport = createTransport({ getProfile: async () => p, fetchImpl: async (url, init) => { sent = init; return new Response('ok'); } });
  await transport('https://relay.example/v1/messages?beta=true', { method: 'POST', body: original });
  const body = JSON.parse(sent.body); assert.equal(body.model, 'claude'); assert.equal(body.stream, true); assert.equal(body.max_tokens, 2048); assert.equal(body.temperature, 0.2); assert.deepEqual(body.metadata, {});
  await transport('https://relay.example/v1/other', { method: 'POST', body: original }); assert.equal(sent.body, original);
  const request = new Request('https://relay.example/v1/messages', { method: 'POST', body: original });
  await transport(request); assert.equal(JSON.parse(sent.body).max_tokens, 2048); assert.equal(request.bodyUsed, false);
});

test('model discovery deduplicates inflight, caches credentials, expires and preserves limits', async () => {
  let calls = 0; let time = 0;
  const discover = createModelDiscovery({ now: () => time, fetchImpl: async (url, init) => {
    calls++; assert.equal(url, 'https://relay.example/v1/models'); assert.equal(init.redirect, 'manual');
    return Response.json({ data: [{ id: 'claude-test', display_name: 'Claude Test', limit: { context: 100000, output: 4096 } }] });
  } });
  const [a, b] = await Promise.all([discover(profile()), discover(profile())]);
  assert.deepEqual(a, b); assert.equal(calls, 1); assert.equal(a['claude-test'].api.npm, '@ai-sdk/anthropic'); assert.equal(a['claude-test'].limit.context, 100000);
  await discover(profile()); assert.equal(calls, 1);
  time = 60001; await discover(profile()); assert.equal(calls, 2);
  const p = profile(); p.models = ['manual']; await discover(p); assert.equal(calls, 2);
  const records = modelRecords(p, p.models, { manual: { limit: { context: 123 }, api: { npm: 'wrong', url: 'https://wrong.example' } } });
  assert.equal(records.manual.limit.context, 123); assert.equal(records.manual.api.npm, 'wrong'); assert.equal(records.manual.api.url, 'https://wrong.example');
});

test('model discovery bounds invalid, redirect, error and hanging responses', async () => {
  for (const [response, code] of [[new Response('', { status: 302 }), 'redirect'], [new Response('', { status: 401 }), 'unauthorized'], [Response.json({ data: [] }), 'empty-model-list'], [new Response('bad'), 'invalid-json'], [new Response('', { headers: { 'content-length': '1048577' } }), 'too-large']]) {
    const discover = createModelDiscovery({ fetchImpl: async () => response });
    await assert.rejects(discover(profile()), e => e.code === code);
  }
  await assert.rejects(createModelDiscovery({ timeoutMs: 10, fetchImpl: () => new Promise(() => {}) })(profile()), e => e.code === 'timeout');
});

test('diagnostics never generates and never echoes credentials', async () => {
  const check = createConnectionDiagnostics({ fetchImpl: async (url, init) => { assert.equal(init.method, 'GET'); return Response.json({ data: [{ id: 'claude' }] }); } });
  const result = await check(profile()); assert.equal(result.state, 'models-found'); assert.equal(result.checks.generation, 'not-tested');
  const echoed = createConnectionDiagnostics({ fetchImpl: async () => Response.json({ data: [{ id: 'test-secret' }] }) });
  assert.equal((await echoed(profile())).code, 'invalid-response');
});

test('profile store writes atomically, redacts, retains secrets, and preserves corrupt originals', async t => {
  const directory = tempDir(t, 'parity-core'); const path = join(directory, 'profile.json'); const store = createProfileStore(path);
  assert.equal(await store.load(), null);
  await store.save(profile());
  assert.equal((await store.publicInfo()).profile.upstream.apiKey, '');
  await store.saveFromUi(redactProfile(profile())); assert.equal((await store.load()).upstream.apiKey, 'test-secret');
  await writeFile(path, '{broken'); await assert.rejects(store.save(profile()), /原文件未被修改/); assert.equal(await readFile(path, 'utf8'), '{broken');
  assert.deepEqual((await readdir(directory)).sort(), ['profile.json']);
});

test('runtime paths use Claude env and explicit absolute paths only', () => {
  const expected = new URL('../runtime/profile.json', import.meta.url);
  assert.equal(resolveProfilePath({ env: {} }).replaceAll('\\', '/'), decodeURIComponent(expected.pathname).replace(/^\/(?:([A-Za-z]:))/, '$1'));
  const path = resolveProfilePath({ env: {} });
  assert.equal(resolveProfilePath({ env: { MAGPIE_CLAUDE_PROFILE_FILE: path } }), path);
  assert.throws(() => resolveProfilePath({ configPath: 'relative.json' }));
  assert.equal(parseSetupArgs(['--no-open', '--port', '0']).open, false);
});
