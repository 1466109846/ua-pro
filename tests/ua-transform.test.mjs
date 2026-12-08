import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { builtinTemplates, validateTemplate, transformRequest } from '../src/ua-transform.mjs';

const baseline = (id, revision = 1) => builtinTemplates().find(t => t.id === id && t.revision === revision);
const claude = () => baseline('builtin.claude-code');
const codex = () => baseline('builtin.codex');
const context = { baseURL: 'https://unit.invalid', credentialScope: 'mock-scope-digest', sessionID: 'host-conversation', model: 'unit-model', platform: 'win32', arch: 'x64' };
const convert = (template, body, headers = {}, extra = {}) => transformRequest({ template, protocol: template.protocols[0], operation: template.operations[0], input: 'https://unit.invalid/v1/' + template.operations[0], init: { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) }, context, ...extra });
const bad = value => assert.throws(() => validateTemplate(value), e => e.status === 400 && typeof e.fields === 'object' && !JSON.stringify(e.fields).includes('SECRET'));

test('catalog returns complete independent fixed baseline revisions and original 14 header custom template', () => {
  const templates = builtinTemplates();
  assert.deepEqual(templates.map(t => `${t.id}@${t.revision}`).sort(), ['builtin.antigravity@1', 'builtin.claude-code@1', 'builtin.claude-code@2', 'builtin.codex@1', 'builtin.codex@2', 'custom.claude-vscode-2316@1']);
  for (const t of templates) assert.deepEqual(validateTemplate(t), t);
  assert.equal(codex().identity.version, '0.159.0');
  assert.equal(claude().identity.version, '2.1.296');
  const vscode = baseline('custom.claude-vscode-2316');
  const vscodeHeaders = JSON.parse(readFileSync(new URL('./fixtures/claude-vscode-headers.json', import.meta.url)));
  assert.deepEqual(Object.fromEntries(vscode.headers.map(h => [h.name, h.value])), vscodeHeaders);
  assert.equal(vscode.body.claudeCompatibility, 'off');
  templates[0].headers.length = 0;
  assert.ok(codex().headers.length);
});

const claude2 = () => baseline('builtin.claude-code', 2);
const sampledHeaders = JSON.parse(readFileSync(new URL('./fixtures/claude-code-2.1.329-print-headers.json', import.meta.url)));

test('Claude @2 uses the captured 2.1.329 Messages headers while keeping the body byte-for-byte', async () => {
  const body = ' {"model":"original-model", "messages":[], "system":"ours", "tools":[], "stream":false} ';
  const out = await convert(claude2(), body, {}, { context: {} });
  assert.equal(out.summary.revision, 2);
  assert.equal(claude2().identity.version, '2.1.329');
  assert.deepEqual(Object.fromEntries(out.init.headers), sampledHeaders);
  assert.equal(out.init.body, body);
  const withSession = await convert(claude2(), body);
  assert.equal(withSession.init.headers.get('x-claude-code-session-id'), context.sessionID);
  assert.equal(withSession.init.body, body);
});

test('Claude @2 preserves actual native headers, explicit beta, retries and existing session IDs', async () => {
  const nativeHeaders = { 'user-agent': 'claude-cli/2.1.310 (external, cli)', 'x-app': 'cli', 'anthropic-version': '2023-06-01', 'x-stainless-os': 'Linux', 'x-stainless-retry-count': '1', 'x-claude-code-session-id': 'incoming' };
  const native = await convert(claude2(), '{}', nativeHeaders);
  assert.deepEqual(Object.fromEntries(native.init.headers), nativeHeaders);
  const supplied = { accept: 'text/event-stream', 'anthropic-beta': 'caller-beta', 'anthropic-version': 'caller-version', 'x-stainless-timeout': '90', 'x-claude-code-session-id': 'original' };
  const thirdParty = await convert(claude2(), '{"speed":"fast"}', supplied);
  for (const [name, value] of Object.entries(supplied)) assert.equal(thirdParty.init.headers.get(name), value);
  assert.equal(thirdParty.init.body, '{"speed":"fast"}');
  const count = await convert(claude2(), '{"messages":[]}', {}, { operation: 'count_tokens' });
  assert.equal(count.init.body, '{"messages":[]}');
  assert.equal(count.init.headers.has('anthropic-beta'), false);
  assert.equal(count.init.headers.has('x-claude-code-session-id'), false);
  assert.equal(count.init.headers.has('x-stainless-timeout'), false);
});

test('validator rejects unknown fields, unsafe detectors, secrets, framing and bad variables without reflecting values', () => {
  for (const name of ['authorization', 'X-Api-Key', 'cookie', 'x-goog-api-key', 'content-length', 'x-magpie-context', 'x-anthropic-billing-header', 'x-openai-actor-authorization']) {
    const t = claude(); t.headers.push({ name, action: 'set', value: 'SECRET', enabled: true, when: 'always' }); bad(t);
  }
  for (const edit of [t => { t.SECRET = true; }, t => { t.identity.detector = 'regexp'; }, t => { t.body.unknown = true; }, t => { t.headers[0].action = 'execute'; }, t => { t.headers[0].value = '{{SECRET}}'; }, t => { t.headers[0].value = 'SECRET\r\nx: yes'; }, t => { t.limits.bodyTimeoutMs = 0; }, t => { t.operations = ['responses']; }]) {
    const t = claude(); edit(t); bad(t);
  }
});

test('parameter rules protect business and billing fields but accept ordinary nested JSON', () => {
  for (const field of ['model', 'messages', 'stream', 'tools', 'tool_choice', 'input', 'contents', 'billing', 'x-anthropic-billing-header']) {
    const t = codex(); t.body.parameters.overrides[field] = 'SECRET'; bad(t);
    const r = codex(); r.body.parameters.remove.push(field + '.nested'); bad(r);
  }
  const t = codex(); t.body.parameters.defaults = { reasoning: { effort: 'high' }, metadata: { project: 'ok' } };
  assert.deepEqual(validateTemplate(t).body.parameters.defaults, t.body.parameters.defaults);
});

test('identity decision uses original merged request headers before configured UA', async () => {
  const t = claude(); t.headers.push({ name: 'user-agent', action: 'set', value: 'claude-cli/8.9.10', enabled: true, when: 'always' });
  const out = await convert(t, { model: 'unit', messages: [], system: 'user text' }, { 'user-agent': 'magpie/1.0' });
  assert.equal(out.summary.callerIdentity, 'unknown');
  assert.equal(out.summary.sourceAvailability.userAgent, 'unknown');
  assert.equal(JSON.parse(out.init.body).system[0].text, "You are Claude Code, Anthropic's official CLI for Claude.");
  const request = new Request('https://unit.invalid/v1/messages', { method: 'POST', headers: { 'user-agent': 'claude-cli/2.2.3' }, body: '{"messages":[]}' });
  const overridden = await transformRequest({ template: claude(), protocol: 'anthropic', operation: 'messages', input: request, init: { headers: { 'user-agent': 'third-party' } }, context });
  assert.equal(overridden.summary.callerIdentity, 'third-party');
  assert.ok(JSON.parse(overridden.init.body).system);
});

test('native Claude keeps body byte for byte; missing empty headers follow reference and fast is appended once', async () => {
  const original = ' {"messages":[], "speed":"fast","system":"user", "metadata":{"user_id":"unusual"}} ';
  const out = await convert(claude(), original, { 'user-agent': 'claude-cli/2.2.3 (external, cli)', 'x-app': '', 'anthropic-beta': 'custom', 'anthropic-version': '' });
  assert.equal(out.init.body, original);
  assert.equal(out.init.headers.get('user-agent'), 'claude-cli/2.2.3 (external, cli)');
  assert.equal(out.init.headers.get('x-app'), '');
  assert.equal(out.init.headers.get('anthropic-version'), '');
  assert.equal(out.init.headers.get('anthropic-beta'), 'custom,fast-mode-2026-02-01');
  const again = await convert(claude(), original, out.init.headers);
  assert.equal(again.init.headers.get('anthropic-beta'), out.init.headers.get('anthropic-beta'));
});

test('third-party Claude adds only conditional identity and retains system blocks metadata and all business fields', async () => {
  const payload = { model: 'chosen', messages: [{ role: 'user', content: 'SECRET_BODY' }], tools: [], stream: true, system: [{ type: 'text', text: 'own', cache_control: { type: 'ephemeral' } }], metadata: { project: 'own' }, speed: 'fast' };
  const out = await convert(claude(), payload, { 'x-app': '', 'anthropic-version': '', 'anthropic-beta': '' });
  const body = JSON.parse(out.init.body);
  assert.deepEqual(body.system.slice(1), payload.system);
  assert.equal(body.metadata.project, 'own');
  assert.equal(JSON.parse(body.metadata.user_id).session_id.length, 36);
  for (const field of ['model', 'messages', 'tools', 'stream', 'speed']) assert.deepEqual(body[field], payload[field]);
  assert.equal(Object.hasOwn(body, 'max_tokens'), false);
  assert.equal(out.init.headers.get('x-app'), 'cli');
  assert.equal(out.init.headers.get('anthropic-version'), '2023-06-01');
  assert.equal(out.init.headers.get('anthropic-beta'), 'claude-code-20250219,fast-mode-2026-02-01');
  assert.equal(JSON.stringify(out.summary).includes('SECRET_BODY'), false);
});

test('Claude completion preserves already valid identity and respects editable identityprompt', async () => {
  const payload = { system: [{ type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." }], metadata: { user_id: JSON.stringify({ DEVICE_ID: 'd', SESSION_ID: 's', account_uuid: null }) }, messages: [] };
  const original = JSON.stringify(payload, null, 2);
  assert.equal((await convert(claude(), original)).init.body, original);
  const t = claude(); t.body.identityprompt = 'Custom compatible identity';
  assert.equal(JSON.parse((await convert(t, { messages: [] })).init.body).system[0].text, 'Custom compatible identity');
});

test('count_tokens is header-only, and templates apply across undeclared protocols', async () => {
  const original = '{"messages":[],"system":"unchanged","speed":"fast"}';
  const out = await convert(claude(), original, {}, { operation: 'count_tokens' });
  assert.equal(out.init.body, original);
  assert.equal(out.init.headers.has('anthropic-beta'), false);
  const crossA = await convert(claude(), '{}', {}, { protocol: 'responses', operation: 'responses' });
  assert.ok(crossA.summary.changes.some(c => c.rule === 'cross-protocol'));
  const crossB = await convert(codex(), '{}', {}, { protocol: 'chat-completions', operation: 'chat/completions' });
  assert.ok(crossB.summary.changes.some(c => c.rule === 'cross-protocol'));
  assert.match(crossB.init.headers.get('user-agent'), /^codex_cli_rs\//);
  await assert.rejects(convert(codex(), '{}', {}, { protocol: 'responses', operation: 'messages' }), e => e.status === 400);
});

test('Codex promotes bounded metadata without body mutation or native classification pollution', async () => {
  const payload = { model: 'real-model', input: [], client_metadata: { session_id: 'metadata-session', thread_id: 'thread', 'x-codex-test': 'ok', authorization: 'SECRET', 'x-codex-bad': 'bad\nvalue' } };
  const original = JSON.stringify(payload, null, 2);
  const out = await convert(codex(), original, { 'user-agent': 'other', version: '0.160.1' });
  assert.equal(out.init.body, original);
  assert.equal(out.init.headers.get('session-id'), 'metadata-session');
  assert.equal(out.init.headers.get('thread-id'), 'thread');
  assert.equal(out.init.headers.get('x-codex-test'), 'ok');
  assert.equal(out.init.headers.has('x-codex-bad'), false);
  assert.equal(out.init.headers.has('authorization'), false);
  assert.match(out.init.headers.get('user-agent'), /^codex_cli_rs\/0\.160\.1 \(Windows; x86_64\)/);
  assert.equal(out.summary.callerIdentity, 'third-party');
});

test('native Codex official-family and trailer heuristic keeps supplied UA and avoids invented identity', async () => {
  for (const ua of ['codex_cli_rs/0.159.0', 'alternate/0.159.0 (codex_cli_rs; 0.159.0)', 'codex app/0.159.0']) {
    const out = await convert(codex(), '{}', { 'user-agent': ua });
    assert.equal(out.summary.callerIdentity, 'native');
    assert.equal(out.init.headers.get('user-agent'), ua);
    assert.equal(out.init.headers.has('x-codex-installation-id'), false);
  }
  for (const ua of ['codex_cli_rs/no-version', 'codex-generic/0.159.0', 'claude-cli/2.1.0']) assert.notEqual((await convert(codex(), '{}', { 'user-agent': ua })).summary.callerIdentity, 'native');
});

test('stable account identity isolates credentials; real host session wins fallback; unknown summary is explicit', async () => {
  const a = await convert(codex(), { input: [] });
  const b = await convert(codex(), { input: [] });
  assert.equal(a.init.headers.get('session-id'), context.sessionID);
  assert.equal(a.init.headers.get('x-codex-installation-id'), b.init.headers.get('x-codex-installation-id'));
  const other = await convert(codex(), {}, {}, { context: { ...context, credentialScope: 'different-digest' } });
  assert.notEqual(a.init.headers.get('x-codex-installation-id'), other.init.headers.get('x-codex-installation-id'));
  const missing = await convert(codex(), { model: 'from-body' }, {}, { context: {} });
  assert.equal(missing.summary.sourceAvailability.session, 'unknown');
  assert.ok(missing.summary.changes.some(c => c.rule.includes('fallback')));
  assert.equal(JSON.stringify(a.summary).includes(context.credentialScope), false);
});

test('header actions distinguish missing empty deletion preserve and native conditions', async () => {
  const t = baseline('custom.claude-vscode-2316');
  t.headers = [
    { name: 'x-missing', action: 'set-if-missing', value: 'new', enabled: true, when: 'always' },
    { name: 'x-empty', action: 'set-if-empty', value: '{{session.id}}', enabled: true, when: 'always' },
    { name: 'x-delete', action: 'set', value: null, enabled: true, when: 'always' },
    { name: 'x-keep', action: 'preserve', enabled: true, when: 'always' },
    { name: 'x-native', action: 'set', value: 'yes', enabled: true, when: 'native' },
    { name: 'x-third', action: 'set', value: 'yes', enabled: true, when: 'third-party' },
    { name: 'x-optional', action: 'set', value: '{{request.id}}', enabled: true, when: 'always' },
  ];
  const out = await convert(t, '{}', { 'X-Missing': '', 'x-empty': '', 'x-delete': 'remove', 'x-keep': 'keep' });
  assert.equal(out.init.headers.get('x-missing'), '');
  assert.equal(out.init.headers.get('x-empty'), context.sessionID);
  assert.equal(out.init.headers.has('x-delete'), false);
  assert.equal(out.init.headers.get('x-keep'), 'keep');
  assert.equal(out.init.headers.has('x-native'), false);
  assert.equal(out.init.headers.get('x-third'), 'yes');
  assert.equal(out.init.headers.has('x-optional'), false);
});

test('non-Messages parameters deep merge JSON without requiring max_tokens; Messages retains own validation', async () => {
  const t = codex(); t.body.parameters = { defaults: { reasoning: { effort: 'high' }, metadata: { a: 1 } }, overrides: { metadata: { b: 2 } }, remove: ['debug.child'] };
  const out = await convert(t, { input: [], reasoning: { effort: 'low' }, debug: { child: true, keep: true } });
  const body = JSON.parse(out.init.body);
  assert.equal(body.reasoning.effort, 'low');
  assert.deepEqual(body.metadata, { a: 1, b: 2 });
  assert.deepEqual(body.debug, { keep: true });
  assert.equal(Object.hasOwn(body, 'max_tokens'), false);
  const c = claude(); c.body.parameters.overrides = { temperature: 3 };
  await assert.rejects(convert(c, { max_tokens: 10, messages: [] }), e => e.status === 400 && !e.message.includes('SECRET'));
});

test('passthrough and final cleanup strip credentials framing private and connection-nominated headers while keeping stream signal', async () => {
  const body = new ReadableStream({ start(c) { c.close(); } });
  const controller = new AbortController();
  const headers = { authorization: 'Bearer SECRET', cookie: 'secret=SECRET', 'x-api-key': 'SECRET', 'x-goog-api-key': 'SECRET', host: 'bad', 'content-length': '99', connection: 'x-private', 'x-private': 'SECRET', 'x-magpie-context': 'SECRET', 'content-encoding': 'gzip', digest: 'unchanged' };
  const out = await transformRequest({ template: null, protocol: 'gemini', operation: 'generateContent', input: 'https://unit.invalid/models/a:generateContent', init: { headers, body, signal: controller.signal, duplex: 'half' } });
  assert.equal(out.init.body, body);
  assert.equal(out.init.signal, controller.signal);
  assert.ok(out.init.headers instanceof Headers);
  for (const name of ['authorization', 'cookie', 'x-api-key', 'x-goog-api-key', 'host', 'content-length', 'connection', 'x-private', 'x-magpie-context']) assert.equal(out.init.headers.has(name), false);
  assert.equal(out.init.headers.get('content-encoding'), 'gzip');
  assert.equal(out.init.headers.get('digest'), 'unchanged');
});

test('body rewrite clears digest and encoding but leaves user billing metadata untouched', async () => {
  const payload = { messages: [], metadata: { billing: { legitimate: true } }, billing: { passthrough: true } };
  const out = await convert(claude(), payload, { digest: 'old', 'content-md5': 'old', 'content-encoding': 'identity', 'content-digest': 'old' });
  for (const name of ['digest', 'content-md5', 'content-encoding', 'content-digest']) assert.equal(out.init.headers.has(name), false);
  assert.deepEqual(JSON.parse(out.init.body).billing, payload.billing);
  assert.deepEqual(JSON.parse(out.init.body).metadata.billing, payload.metadata.billing);
});

test('existing billing fields and actual system blocks survive identity and parent parameter edits', async () => {
  const remove = claude(); remove.body.parameters.remove = ['system'];
  const body = { messages: [], max_tokens: 20, system: [{ type: 'text', text: 'x-anthropic-billing-header: existing-user-value;', cache_control: { type: 'ephemeral' } }] };
  await assert.rejects(convert(remove, body), e => e.status === 400 && !e.message.includes('existing-user-value'));
  const parent = codex(); parent.body.parameters.overrides = { metadata: null };
  await assert.rejects(convert(parent, { metadata: { billing: { legitimate: true } } }), e => e.status === 400);
  const kept = JSON.parse((await convert(claude(), body)).init.body);
  assert.deepEqual(kept.system[1], body.system[0]);
  const billingString = 'x-anthropic-billing-header: original;';
  const normalized = JSON.parse((await convert(claude(), { messages: [], system: billingString })).init.body);
  assert.equal(normalized.system[1].text, billingString);
  const explicit = claude(); explicit.body.parameters.overrides.system = 'User explicitly replaced their prompt mentioning x-anthropic-billing-header: example';
  const replaced = JSON.parse((await convert(explicit, { messages: [], max_tokens: 10, system: 'ordinary prompt' })).init.body);
  assert.equal(replaced.system, explicit.body.parameters.overrides.system);
});

test('archived governance is accepted and does not disable an already bound template', async () => {
  const t = claude(); t.archived = true;
  assert.equal(validateTemplate(t).archived, true);
  assert.ok(JSON.parse((await convert(t, { messages: [] })).init.body).system);
  t.archived = 'yes'; bad(t);
});

test('invalid null configuration and dangerous JSON object shapes are rejected', () => {
  for (const edit of [t => { t.identity = null; }, t => { t.body = null; }, t => { t.limits = null; }, t => { t.body.parameters = null; }, t => { t.body.parameters.defaults = null; }, t => { t.headers[0].enabled = null; }, t => { t.body.parameters.overrides = JSON.parse('{"__proto__":{"polluted":true}}'); }]) {
    const t = codex(); edit(t); bad(t);
  }
});

test('custom conditional headers apply to count_tokens and can be scoped to fixed operations', async () => {
  const t = baseline('custom.claude-vscode-2316');
  t.headers = [
    { name: 'x-third', action: 'set', value: 'yes', enabled: true, when: 'third-party' },
    { name: 'x-inference', action: 'set', value: 'yes', enabled: true, when: 'third-party', operations: ['messages'] },
  ];
  const out = await convert(t, '{"messages":[]}', {}, { operation: 'count_tokens' });
  assert.equal(out.init.headers.get('x-third'), 'yes');
  assert.equal(out.init.headers.has('x-inference'), false);
});

test('header variable reads real body model when no compatibility parsing is enabled and does not reinterpret braces', async () => {
  const t = baseline('custom.claude-vscode-2316');
  t.headers = [{ name: 'x-model', action: 'set', value: '{{model.id}}', enabled: true, when: 'always' }];
  const out = await convert(t, { model: '{{literal-model}}', messages: [] }, {}, { context: {} });
  assert.equal(out.init.headers.get('x-model'), '{{literal-model}}');
});
