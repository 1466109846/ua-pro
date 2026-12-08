import test from 'node:test';
import assert from 'node:assert/strict';
import { builtinTemplates, transformRequest } from '../src/ua-transform.mjs';
const claude = () => builtinTemplates().find(t => t.id === 'builtin.claude-code');
const codex = () => builtinTemplates().find(t => t.id === 'builtin.codex');
const context = { credentialScope: 'offline-scope', sessionID: 'actual-session' };
const call = (template, init, input = 'https://unit.invalid/v1/messages') => transformRequest({ template, protocol: template.protocols[0], operation: template.operations[0], input, init, context });

test('text bytes views and Blob are bounded and decode same original body', async () => {
  const text = '{"messages":[],"system":"own"}';
  const bytes = new TextEncoder().encode(text);
  const larger = new Uint8Array(bytes.length + 4); larger.set(bytes, 2);
  for (const body of [text, bytes, bytes.buffer, new DataView(larger.buffer, 2, bytes.length), new Blob([text])]) {
    const out = await call(claude(), { method: 'POST', body });
    assert.equal(JSON.parse(out.init.body).system[1].text, 'own');
  }
  const small = claude(); small.limits.maxBodyBytes = 16;
  for (const body of ['x'.repeat(17), new Uint8Array(17), new Blob(['x'.repeat(17)])]) await assert.rejects(call(small, { body }), /body|正文/i);
});

test('Request clone leaves original body readable and init body null falls back to Request', async () => {
  const text = '{"messages":[],"system":"original"}';
  const input = new Request('https://unit.invalid/v1/messages', { method: 'POST', body: text });
  const out = await call(claude(), { body: null }, input);
  assert.equal(JSON.parse(out.init.body).system[1].text, 'original');
  assert.equal(input.bodyUsed, false);
  assert.equal(await input.text(), text);
});

test('unbounded init upload rejected for required completion; optional metadata inspection preserves it', async () => {
  const stream = new ReadableStream({ start(c) { c.close(); } });
  await assert.rejects(call(claude(), { body: stream }), /stream|流/i);
  const out = await call(codex(), { body: stream });
  assert.equal(out.init.body, stream);
});

test('required invalid JSON and unsupported system type fail safely; optional encoded metadata is untouched', async () => {
  for (const body of ['bad SECRET', '[]', '{"system":42}']) await assert.rejects(call(claude(), { body }), e => e.status === 400 && !e.message.includes('SECRET'));
  await assert.rejects(call(claude(), { body: '{}', headers: { 'content-encoding': 'gzip' } }), /compress|压缩/i);
  const body = new Uint8Array([1, 2, 3]);
  const out = await call(codex(), { body, headers: { 'content-encoding': 'gzip' } });
  assert.equal(out.init.body, body);
  assert.equal(out.init.headers.get('content-encoding'), 'gzip');
});

test('bounded clone deadline rejects even when the underlying read never settles', { timeout: 1500 }, async () => {
  const template = claude(); template.limits.bodyTimeoutMs = 20;
  let controller;
  const stream = new ReadableStream({ start(c) { controller = c; } });
  const input = new Request('https://unit.invalid/v1/messages', { method: 'POST', body: stream, duplex: 'half' });
  try { await assert.rejects(call(template, {}, input), /time|时限|超时/i); }
  finally { controller.close(); await input.body.cancel(); }
});

test('abort propagates during clone and does not leave half rewritten body', { timeout: 1500 }, async () => {
  const controller = new AbortController(); let streamController;
  const input = new Request('https://unit.invalid/v1/messages', { method: 'POST', body: new ReadableStream({ start(c) { streamController = c; } }), signal: controller.signal, duplex: 'half' });
  const pending = call(claude(), {}, input);
  setTimeout(() => controller.abort(), 10);
  try { await assert.rejects(pending, e => e.name === 'AbortError'); }
  finally { streamController.close(); await input.body.cancel(); }
});

test('required Blob deadline is bounded independently of Blob.text promise', { timeout: 1500 }, async () => {
  class SlowBlob extends Blob { text() { return new Promise(() => {}); } }
  const template = claude(); template.limits.bodyTimeoutMs = 20;
  await assert.rejects(call(template, { body: new SlowBlob(['{}']) }), /time|时限|超时/i);
});

test('optional metadata limits do not truncate body and template off disables baseline completion', async () => {
  const template = codex(); template.limits.maxMetadataBytes = 16;
  const original = '{"input":[],"client_metadata":{"session_id":"metadata-session"}}';
  const out = await call(template, { body: original });
  assert.equal(out.init.body, original);
  assert.equal(out.init.headers.get('session-id'), context.sessionID);
  const off = claude(); off.body.claudeCompatibility = 'off'; off.body.fastBeta = false; off.identity.mode = 'preserve'; off.identity.session = 'off'; off.headers = [];
  const untouched = await call(off, { body: 'non-json', headers: { 'user-agent': 'custom-client' } });
  assert.equal(untouched.init.body, 'non-json');
  assert.equal(untouched.init.headers.get('user-agent'), 'custom-client');
});
