import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import {
  accountValues, accountPayload, accountFieldErrors, normalizedAccountDraft, accountDraftDirty,
  secretIntent, switchAccountSiteType, normalizeSub2apiTemplate, sub2apiTemplateHint,
  effectiveCheckinProtocol, checkinProtocolHint, accountSummary, bulkEligibility, requestAccountAction,
} from '../ui/accounts.js';
import { connectionAccountErrors, operationFieldTarget } from '../ui/pro.js';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const common = { name: '自己的站点', siteType: 'sub2api', siteUrl: 'https://api.example.invalid/deployment', username: 'alice@example.invalid' };
const draft = overrides => ({ ...accountValues(common), ...overrides });

// Execute the real form readers/visibility functions without mounting unrelated PRO panels.
function localFunction(source, name, nextName) {
  const start = source.indexOf(`  function ${name}(`);
  const end = source.indexOf(`  function ${nextName}(`, start);
  assert.ok(start >= 0 && end > start, `${name} is wired in the page controller`);
  return source.slice(start, end);
}
function controls(initial = {}) {
  const nodes = new Map(Object.entries(initial).map(([id, value]) => [id, { value, hidden: false, required: false }]));
  return id => {
    if (!nodes.has(id)) nodes.set(id, { value: '', hidden: false, required: false });
    return nodes.get(id);
  };
}

test('Sub2API editor values retain its identity and defaults while never echoing either token', () => {
  for (const template of ['panel', 'custom', 'redeem']) {
    const values = accountValues({
      ...common, id: 'saved', revision: 'r7', sub2apiTemplate: template,
      sub2apiLoginUrl: 'https://www.example.invalid/login',
      userId: '42', authMode: 'cookie', quotaPerUnit: 500000,
      accessToken: 'private-web-token', refreshToken: 'private-refresh-token',
      secrets: { accessToken: true, refreshToken: true },
    });
    assert.equal(values.siteType, 'sub2api');
    assert.equal(values.username, common.username);
    assert.equal(values.sub2apiTemplate, template);
    assert.equal(values.sub2apiLoginUrl, 'https://www.example.invalid/login');
    assert.equal(values.userId, '');
    assert.equal(values.authMode, 'token');
    assert.equal(values.quotaPerUnit, 1000000);
    assert.equal(values.unit, template === 'redeem' ? 'CNY' : 'credits');
    assert.equal(values.accessToken, '');
    assert.equal(values.refreshToken, '');
    assert.equal(values.clearRefreshToken, false);
    assert.equal(values.revision, 'r7');
    assert.doesNotMatch(JSON.stringify(values), /private-/);
  }
  assert.equal(accountValues({ ...common, sub2apiTemplate: 'redeem', unit: 'points' }).unit, 'points');
  assert.equal(normalizeSub2apiTemplate(undefined), 'panel');
  assert.equal(normalizeSub2apiTemplate('sign_in'), 'panel');
});

test('Sub2API payload retains the API root, template, login hint, username, proxy, unit and schedule', () => {
  const payload = accountPayload(draft({
    id: 'saved', revision: 'r7', username: ' alice@example.invalid ',
    sub2apiTemplate: 'custom', sub2apiLoginUrl: ' https://www.example.invalid/login ',
    authMode: 'cookie', userId: 'not-numeric', checkinProtocol: 'sign_in',
    accessToken: 'web-jwt', refreshToken: 'refresh-value', cookie: 'session=wrong-family', password: 'wrong-family',
    proxyUrl: ' http://127.0.0.1:7890 ', quotaPerUnit: 500000, unit: '积分',
    scheduleEnabled: true, scheduleTime: '10:20', scheduleTimeZone: 'Asia/Shanghai',
  }));
  assert.equal(payload.account.siteType, 'sub2api');
  assert.equal(payload.account.siteUrl, common.siteUrl);
  assert.equal(payload.account.sub2apiTemplate, 'custom');
  assert.equal(payload.account.sub2apiLoginUrl, 'https://www.example.invalid/login');
  assert.equal(payload.account.username, common.username);
  assert.equal(payload.account.authMode, 'token');
  assert.equal(payload.account.userId, '');
  assert.equal(payload.account.quotaPerUnit, 1000000);
  assert.equal(payload.account.unit, '积分');
  assert.equal(payload.account.proxyUrl, 'http://127.0.0.1:7890');
  assert.equal(payload.account.revision, 'r7');
  assert.equal(payload.account.accessToken, 'web-jwt');
  assert.equal(payload.account.refreshToken, 'refresh-value');
  assert.deepEqual(payload.account.schedule, { enabled: true, time: '10:20', timeZone: 'Asia/Shanghai' });
  for (const key of ['checkinProtocol', 'cookie', 'password', 'clearRefreshToken']) assert.equal(key in payload.account, false, key);
  assert.deepEqual(payload.clearSecrets, []);
  assert.equal(accountPayload(draft({ unit: '', sub2apiTemplate: 'redeem' })).account.unit, 'CNY');
});

test('NewAPI and AgentRouter payloads omit Sub2API-only fields and keep their distinct normalizers', () => {
  for (const siteType of ['newapi', 'agentrouter']) {
    const values = accountValues({ name: 'legacy', siteType, userId: '7' });
    const clean = accountPayload(values);
    const withExtras = accountPayload({ ...values, sub2apiTemplate: 'redeem', sub2apiLoginUrl: 'https://www.example.invalid/login', refreshToken: 'must-not-send', clearRefreshToken: true });
    assert.deepEqual(withExtras, clean);
    assert.equal(clean.account.quotaPerUnit, 500000);
    assert.equal(clean.account.unit, 'USD');
    assert.equal('checkinProtocol' in clean.account, siteType === 'newapi');
  }
  const fallback = normalizedAccountDraft({ siteType: 'unknown', checkinProtocol: 'sign_in' });
  assert.equal(fallback.siteType, 'newapi');
  assert.equal(fallback.checkinProtocol, 'sign_in');
  assert.equal(effectiveCheckinProtocol('sub2api', 'sign_in', 'https://anyrouter.top'), 'sub2api');
  assert.equal(effectiveCheckinProtocol('newapi', 'sign_in', 'https://anyrouter.top'), 'anyrouter');
  assert.equal(effectiveCheckinProtocol('agentrouter', 'sign_in', 'https://anyrouter.top'), 'login');
});

test('both tokens support preserve, explicit clear and replacement even with a stale clear checkbox', () => {
  const values = draft({ id: 'saved' });
  const kept = accountPayload(values);
  assert.deepEqual(kept.clearSecrets, []);
  assert.equal(kept.account.accessToken, '');
  assert.equal(kept.account.refreshToken, '');
  const cleared = accountPayload({ ...values, clearAccessToken: true, clearRefreshToken: true, clearCookie: true, clearPassword: true });
  assert.deepEqual(cleared.clearSecrets, ['accessToken', 'refreshToken']);
  assert.equal(cleared.account.refreshToken, '');
  const replaced = accountPayload({ ...values, clearAccessToken: true, clearRefreshToken: true, accessToken: 'new-web-jwt', refreshToken: 'new-refresh-token' });
  assert.deepEqual(replaced.clearSecrets, []);
  assert.equal(replaced.account.refreshToken, 'new-refresh-token');
  assert.equal(secretIntent(values, 'refreshToken', 'clearRefreshToken', true), 'keep');
  assert.equal(secretIntent({ ...values, clearRefreshToken: true }, 'refreshToken', 'clearRefreshToken', true), 'clear');
});

test('dirty intent tracks template, login hint, identifier, unit and Refresh Token without plaintext', () => {
  const values = draft({ id: 'saved' });
  const secrets = { accessToken: true, refreshToken: true };
  const baseline = normalizedAccountDraft(values, secrets);
  assert.equal(baseline.refreshToken, 'keep');
  for (const change of [
    { sub2apiTemplate: 'custom' }, { sub2apiLoginUrl: 'https://www.example.invalid/login' },
    { username: 'bob' }, { unit: 'points' }, { refreshToken: 'private-replacement' }, { clearRefreshToken: true },
  ]) assert.equal(accountDraftDirty(baseline, normalizedAccountDraft({ ...values, ...change }, secrets)), true);
  const replaced = normalizedAccountDraft({ ...values, accessToken: 'private-access', refreshToken: 'private-replacement' }, secrets);
  assert.equal(replaced.refreshToken, 'replace');
  assert.doesNotMatch(JSON.stringify(replaced), /private-/);
  assert.equal(accountDraftDirty(baseline, normalizedAccountDraft({ ...values, username: ` ${values.username} ` }, secrets)), false);
});

test('Sub2API requires a stable username and new-account Web Token, accepts saved/cleared tokens and ignores numeric ID', () => {
  const values = draft({ userId: 'not-a-numeric-id', accessToken: 'web-jwt' });
  assert.deepEqual(accountFieldErrors(values), {});
  assert.deepEqual(connectionAccountErrors(values), {});
  assert.ok(accountFieldErrors({ ...values, username: ' ' }).username);
  assert.ok(connectionAccountErrors({ ...values, accessToken: '' }).accessToken);
  assert.ok(accountFieldErrors({ ...values, accessToken: '', clearAccessToken: true }).accessToken, 'new accounts cannot bypass the token requirement');
  assert.deepEqual(accountFieldErrors(draft({ id: 'saved' }), { accessToken: true, refreshToken: true }), {});
  assert.deepEqual(accountFieldErrors(draft({ id: 'saved', clearAccessToken: true })), {});
  assert.ok(accountFieldErrors({ ...values, sub2apiTemplate: 'sign_in' }).sub2apiTemplate);
  assert.ok(accountFieldErrors({ ...values, sub2apiLoginUrl: 'javascript:alert(1)' }).sub2apiLoginUrl);
  assert.deepEqual(accountFieldErrors({ ...values, sub2apiLoginUrl: 'https://www.example.invalid/login?next=home' }), {});
  assert.ok(accountFieldErrors({ ...values, siteType: 'newapi' }).userId);
  assert.ok(accountFieldErrors({ ...values, siteType: 'agentrouter', userId: '' }).password);
});

test('site-family switching clears incompatible typed and stored credentials in both directions', () => {
  const legacy = { ...accountValues({ siteType: 'newapi', id: 'saved', userId: '7' }), accessToken: 'old-pat', cookie: 'session=old', password: 'old-login', username: 'old-user' };
  const switched = switchAccountSiteType(legacy, 'sub2api');
  for (const key of ['accessToken', 'refreshToken', 'cookie', 'password', 'username', 'userId']) assert.equal(switched[key], '', key);
  assert.equal(switched.authMode, 'token');
  assert.equal(switched.quotaPerUnit, 1000000);
  assert.equal(switched.unit, 'credits');
  assert.deepEqual(accountPayload(switched).clearSecrets, ['accessToken', 'refreshToken']);
  const back = switchAccountSiteType({ ...switched, accessToken: 'web-jwt', refreshToken: 'refresh', username: 'alice' }, 'newapi');
  assert.equal(back.accessToken, '');
  assert.equal(back.refreshToken, '');
  assert.equal(back.username, '');
  assert.equal(back.quotaPerUnit, 500000);
  assert.equal(back.unit, 'USD');
  assert.equal('refreshToken' in accountPayload(back).account, false);
  const fresh = switchAccountSiteType(accountValues({}), 'sub2api');
  assert.equal(fresh.clearAccessToken, false);
  assert.ok(accountFieldErrors({ ...fresh, name: common.name, siteUrl: common.siteUrl, username: common.username }).accessToken);
});

test('account save receipt must confirm Refresh Token replacements and clears', async () => {
  const response = data => async () => ({ ok: true, json: async () => data });
  const replace = accountPayload(draft({ id: 'saved', refreshToken: 'new-refresh' }));
  assert.equal((await requestAccountAction(response({ account: { secrets: { refreshToken: true } } }), 'save', replace)).unknown, true);
  assert.equal((await requestAccountAction(response({ account: { secrets: { refreshToken: true } }, secretChanges: { refreshToken: 'replaced' } }), 'save', replace)).ok, true);
  const clear = accountPayload(draft({ id: 'saved', clearRefreshToken: true }));
  assert.equal((await requestAccountAction(response({ account: { secrets: { refreshToken: true } }, secretChanges: { refreshToken: 'cleared' } }), 'save', clear)).unknown, true);
  assert.equal((await requestAccountAction(response({ account: { secrets: { refreshToken: false } }, secretChanges: { refreshToken: 'cleared' } }), 'save', clear)).ok, true);
});

test('Sub2API shows wallet balances, preserves fractional rewards and enables bulk balance refresh', () => {
  const account = { ...common, enabled: true, checkinEnabled: true, unit: 'credits', checkin: { state: 'success', reward: 0.123456 }, snapshot: { remaining: 999, used: 1 } };
  const view = accountSummary({ ...account, snapshot: { remaining: 999, used: null, requestCount: null, deltaBalance: -1, deltaUsed: null, deltaRequests: null } });
  assert.equal(view.reward, '0.123456 credits');
  assert.notEqual(view.remaining, '—');
  assert.equal(view.used, '未知');
  assert.equal(view.deltaRequests, '未知');
  assert.equal(bulkEligibility([account]).refresh, true);
  for (const [v, s] of [[6.123456, '6.123456 credits'], [0.000001, '0.000001 credits'], [-1.5, '-1.50 credits']]) assert.equal(accountSummary({ ...account, snapshot: { remaining: v } }).remaining, s);
  assert.equal(accountPayload(draft({})).account.sub2apiBalancePath, 'auto');
  assert.equal(accountPayload(draft({ sub2apiBalancePath: '/api/v1/auth/me' })).account.sub2apiBalancePath, '/api/v1/auth/me');
  assert.equal(accountValues({ ...common, sub2apiBalancePath: '/api/v1/users/profile' }).sub2apiBalancePath, '/api/v1/users/profile');
  assert.equal(bulkEligibility([account, { siteType: 'newapi', enabled: true }]).refresh, true);
  assert.equal(bulkEligibility([account], [{ enabled: true }]).refresh, true);
  assert.equal(bulkEligibility([{ ...account, checkinEnabled: false }]).checkin, false);
});

test('template hints describe routes and examples without changing user-supplied API roots', () => {
  for (const [template, route, example] of [
    ['panel', '/api/v1/user/checkin', 'Xingchi'],
    ['custom', '/api/checkin', 'ChatflowsAI'],
    ['redeem', '/api/v1/redeem/checkin', 'Apifuli'],
  ]) {
    assert.ok(sub2apiTemplateHint(template).includes(route));
    assert.ok(sub2apiTemplateHint(template).includes(example));
    assert.equal(accountPayload(draft({ sub2apiTemplate: template })).account.siteUrl, common.siteUrl);
  }
  const hint = checkinProtocolHint({ siteType: 'sub2api', sub2apiTemplate: 'redeem', siteUrl: 'https://anyrouter.top' });
  assert.match(hint, /查询余额与签到/);
  assert.match(hint, /Web Token/);
  assert.doesNotMatch(hint, /nap_|月历|session/);
});

test('the real inline form reader uses separate username and refresh token fields for all templates', async () => {
  const js = await read('ui/pro.js');
  const source = localFunction(js, 'connectionAccountFormValues', 'updateConnectionAccountDirty');
  for (const template of ['panel', 'custom', 'redeem']) {
    const $ = controls({
      'ca-site-type': 'sub2api', 'ca-sub2api-template': template, 'ca-name': common.name,
      'ca-site': common.siteUrl, 'ca-username': common.username, 'ca-credential': 'web-jwt',
      'ca-refresh-token': 'refresh-value', 'ca-auth-mode': 'cookie', 'ca-user-id': '99',
      'ca-password': 'wrong-family', 'ca-sub2api-login-url': 'https://www.example.invalid/login',
    });
    const values = runInNewContext(`${source}\nconnectionAccountFormValues()`, { $, accountValues, normalizeSub2apiTemplate, normalizeCheckinProtocol: value => value });
    const payload = accountPayload(values).account;
    assert.equal(payload.siteType, 'sub2api');
    assert.equal(payload.sub2apiTemplate, template);
    assert.equal(payload.username, common.username);
    assert.equal(payload.refreshToken, 'refresh-value');
    assert.equal(payload.accessToken, 'web-jwt');
    assert.equal(payload.authMode, 'token');
    assert.equal(payload.userId, '');
    assert.equal(payload.unit, template === 'redeem' ? 'CNY' : 'credits');
    assert.equal(payload.quotaPerUnit, 1000000);
    assert.equal('checkinProtocol' in payload, false);
    assert.equal('cookie' in payload, false);
    assert.equal('password' in payload, false);
  }
});

test('both form visibility functions hide NewAPI controls and expose stable identity and optional refresh token', async () => {
  const accounts = await read('ui/accounts.js');
  const get = controls({ 'site-type': 'sub2api', 'sub2api-template': 'custom', 'auth-mode': 'cookie', 'user-id': '7', 'quota-per-unit': '500000' });
  const main = localFunction(accounts, 'credentialFields', 'changeSiteType');
  runInNewContext(`${main}\ncredentialFields()`, { get, editing: { secrets: { cookie: true } }, sub2apiTemplateHint, updateCheckinProtocolHint() {}, secretFields() {} });
  for (const id of ['checkin-protocol-field', 'user-id-field', 'auth-mode-field', 'quota-per-unit-field', 'cookie-field', 'agentrouter-fields']) assert.equal(get(id).hidden, true, id);
  for (const id of ['sub2api-fields', 'username-field', 'token-field', 'refresh-token-field']) assert.equal(get(id).hidden, false, id);
  assert.equal(get('auth-mode').value, 'token');
  assert.equal(get('user-id').required, false);
  assert.equal(get('agent-username').required, true);
  assert.equal(get('quota-per-unit').value, '1000000');
  assert.match(get('token-label').textContent, /Web Token/);

  const pro = await read('ui/pro.js');
  const $ = controls({ 'ca-site-type': 'sub2api', 'ca-auth-mode': 'cookie', 'ca-user-id': '7' });
  const inline = localFunction(pro, 'toggleConnectionAccountType', 'fillConnectionAccountForm');
  runInNewContext(`${inline}\ntoggleConnectionAccountType()`, { $, text: (id, value) => { $(id).textContent = value; }, updateConnectionAccountAuth() {}, updateConnectionCheckinProtocol() {} });
  for (const id of ['ca-agentrouter-fields', 'ca-user-id-field', 'ca-auth-mode-field']) assert.equal($(id).hidden, true, id);
  for (const id of ['ca-username-field', 'ca-sub2api-fields', 'ca-refresh-token-field']) assert.equal($(id).hidden, false, id);
  assert.equal($('ca-auth-mode').value, 'token');
  assert.equal($('ca-user-id').required, false);
  assert.equal($('ca-username').required, true);
});

test('both forms wire template/login/refresh fields, mask tokens, clear secrets on close and keep PRO same-site readonly', async () => {
  const accounts = await read('ui/accounts.js');
  const html = await read('ui/accounts.html');
  const pro = await read('ui/pro.js');
  const proHtml = await read('ui/pro.html');
  for (const [markup, prefix] of [[html, ''], [proHtml, 'ca-']]) {
    for (const field of ['sub2api-template', 'sub2api-login-url', 'refresh-token']) assert.ok(markup.includes(`id="${prefix}${field}"`));
    assert.match(markup, /value="sub2api"/);
    assert.match(markup, /auth_token/);
    assert.match(markup, /不是模型 API key/);
  }
  assert.match(html, /type="password" id="refresh-token"/);
  assert.match(proHtml, /id="ca-refresh-token" type="password"/);
  assert.match(proHtml, /id="ca-site"[^>]*readonly/);
  assert.match(html, /id="site-url"[^>]*type="url"/);
  assert.match(accounts, /refreshToken: 'refresh-token'/);
  assert.match(accounts, /clearRefreshToken: 'clear-refresh-token'/);
  assert.match(accounts, /get\('refresh-token'\)\.value = ''/);
  assert.match(accounts, /get\('site-type'\)\.addEventListener\('change', changeSiteType\)/);
  assert.match(pro, /switchAccountSiteType\(\{ \.\.\.connectionAccountFormValues\(\)/);
  assert.match(pro, /\$\('ca-refresh-token'\)\.value = ''/);
  assert.equal(operationFieldTarget('connection-accounts/save', { refreshToken: 'invalid' }), 'ca-refresh-token');
  assert.equal(operationFieldTarget('connection-accounts/save', { sub2apiTemplate: 'invalid' }), 'ca-sub2api-template');
  assert.equal(operationFieldTarget('connection-accounts/save', { sub2apiLoginUrl: 'invalid' }), 'ca-sub2api-login-url');
  assert.match(accounts, /account\.siteType === 'sub2api' && action === 'history'\) continue/);
  for (const markup of [html, proHtml]) for (const path of ['/api/v1/user/profile', '/api/v1/auth/me', '/api/v1/users/profile']) assert.ok(markup.includes(path));
  assert.ok(html.includes('id="sub2api-balance-path"'));
  assert.ok(proHtml.includes('id="ca-sub2api-balance-path"'));
  assert.match(accounts, /Sub2API · \$\{normalizeSub2apiTemplate\(account\.sub2apiTemplate\)\}/);
});
