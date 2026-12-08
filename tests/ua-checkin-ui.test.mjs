import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  accountValues, accountPayload, normalizedAccountDraft, accountFieldErrors,
  normalizeCheckinProtocol, effectiveCheckinProtocol, checkinProtocolHint,
} from '../ui/accounts.js';
import {
  siteRoot, connectionAccountChoices, connectionAccountBindingLabel,
} from '../ui/pro.js';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('NewAPI check-in protocol defaults to auto, echoes saved choices and resolves AnyRouter by origin', () => {
  assert.equal(normalizeCheckinProtocol(undefined), 'auto');
  assert.equal(normalizeCheckinProtocol('/arbitrary'), 'auto');
  for (const value of ['auto', 'checkin', 'sign_in']) {
    assert.equal(normalizeCheckinProtocol(value), value);
    assert.equal(accountValues({ siteType: 'newapi', checkinProtocol: value }).checkinProtocol, value);
  }
  assert.equal(accountValues({}).checkinProtocol, 'auto');
  assert.equal(accountValues({ siteType: 'agentrouter' }).checkinProtocol, 'auto');

  assert.equal(effectiveCheckinProtocol('newapi', 'auto', 'https://anyrouter.top'), 'anyrouter');
  assert.equal(effectiveCheckinProtocol('newapi', 'auto', 'https://anyrouter.top/deployment/v1'), 'anyrouter');
  assert.equal(effectiveCheckinProtocol('newapi', 'auto', 'http://anyrouter.top'), 'checkin');
  assert.equal(effectiveCheckinProtocol('newapi', 'auto', 'https://anyrouter.top.example.invalid'), 'checkin');
  assert.equal(effectiveCheckinProtocol('newapi', 'checkin', 'https://anyrouter.top'), 'anyrouter');
  assert.equal(effectiveCheckinProtocol('newapi', 'sign_in', 'https://ANYROUTER.TOP:443'), 'anyrouter');
  assert.equal(effectiveCheckinProtocol('newapi', 'checkin', 'https://anyrouter.top:8443'), 'checkin');
  assert.equal(effectiveCheckinProtocol('newapi', 'sign_in', 'https://relay.example.invalid'), 'sign_in');
  assert.equal(effectiveCheckinProtocol('newapi', 'auto', 'not a url'), 'checkin');
  assert.equal(effectiveCheckinProtocol('agentrouter', 'sign_in', 'https://anyrouter.top'), 'login');
});

test('check-in protocol hints send the official AnyRouter site to a nap_ token and keep the legacy Cookie choice', () => {
  const autoAnyRouter = checkinProtocolHint({
    siteType: 'newapi', checkinProtocol: 'auto', siteUrl: 'https://anyrouter.top', authMode: 'cookie',
  });
  assert.match(autoAnyRouter, /AnyRouter/);
  assert.match(autoAnyRouter, /nap_/);
  assert.match(autoAnyRouter, /profile:read、wallet:read、wallet:write/);
  assert.match(autoAnyRouter, /系统访问令牌/);
  assert.doesNotMatch(autoAnyRouter, /session/);

  const autoStandard = checkinProtocolHint({
    siteType: 'newapi', checkinProtocol: 'auto', siteUrl: 'https://relay.example.invalid', authMode: 'cookie',
  });
  assert.match(autoStandard, /标准 New API/);
  assert.doesNotMatch(autoStandard, /AnyRouter/);

  const tokenOnly = checkinProtocolHint({
    siteType: 'newapi', checkinProtocol: 'sign_in', siteUrl: 'https://anyrouter.top', authMode: 'token',
  });
  assert.match(tokenOnly, /nap_/);
  assert.match(tokenOnly, /系统访问令牌/);
  assert.match(tokenOnly, /不受签到协议选项影响/);
  assert.doesNotMatch(tokenOnly, /session/);
  const legacy = checkinProtocolHint({ siteType: 'newapi', checkinProtocol: 'sign_in', siteUrl: 'https://relay.example.invalid' });
  assert.match(legacy, /session/);
  assert.match(legacy, /不是 sk-/);

  assert.equal(checkinProtocolHint({ siteType: 'agentrouter', siteUrl: 'https://anyrouter.top' }), '');
});

test('accountPayload persists the NewAPI protocol, defaults missing values and ignores it for AgentRouter', () => {
  const newapi = accountValues({ siteType: 'newapi', name: '站点', siteUrl: 'https://relay.example.invalid', userId: '7' });
  assert.equal(accountPayload(newapi).account.checkinProtocol, 'auto');
  assert.equal(accountPayload({ ...newapi, checkinProtocol: 'checkin' }).account.checkinProtocol, 'checkin');
  assert.equal(accountPayload({ ...newapi, checkinProtocol: 'sign_in' }).account.checkinProtocol, 'sign_in');
  assert.equal(accountPayload({ ...newapi, checkinProtocol: 'bogus' }).account.checkinProtocol, 'auto');

  const agent = accountValues({ siteType: 'agentrouter', name: '登录即签到', siteUrl: 'https://anyrouter.top' });
  assert.equal('checkinProtocol' in accountPayload(agent).account, false);

  assert.notEqual(
    JSON.stringify(normalizedAccountDraft(newapi)),
    JSON.stringify(normalizedAccountDraft({ ...newapi, checkinProtocol: 'sign_in' })),
    '切换签到协议必须使草稿变脏',
  );
});

test('accountValues keeps AgentRouter login fields out of stored secrets', () => {
  const values = accountValues({
    siteType: 'agentrouter', username: 'alice',
    secrets: { accessToken: true, cookie: true, password: true },
    accessToken: 'should-not-leak', cookie: 'should-not-leak', password: 'should-not-leak',
  });
  assert.equal(values.siteType, 'agentrouter');
  assert.equal(values.username, 'alice');
  assert.equal(values.password, '');
  assert.equal(values.clearPassword, false);
  assert.ok(!JSON.stringify(values).includes('should-not-leak'));
  const defaults = accountValues({});
  assert.equal(defaults.siteType, 'newapi');
  assert.equal(defaults.username, '');
  assert.equal(defaults.password, '');
  assert.equal(defaults.clearPassword, false);
});

test('accountPayload sends only typed passwords and clears saved ones explicitly', () => {
  const empty = accountValues({ siteType: 'agentrouter' });
  const typed = accountPayload({ ...empty, username: ' alice ', userId: '', password: 'p@ss' });
  assert.equal(typed.account.siteType, 'agentrouter');
  assert.equal(typed.account.username, 'alice');
  assert.equal(typed.account.password, 'p@ss');
  assert.deepEqual(typed.clearSecrets, []);

  const blank = accountPayload({ ...empty, username: 'bob', password: '' });
  assert.equal('password' in blank.account, false);

  const cleared = accountPayload({ ...empty, clearPassword: true });
  assert.deepEqual(cleared.clearSecrets, ['password']);
  assert.equal(cleared.account.password, '');

  const legacy = accountPayload({ ...empty, clearAccessToken: true, clearCookie: true });
  assert.deepEqual(legacy.clearSecrets, ['accessToken', 'cookie']);
});

test('normalized draft stores password intent, never plaintext, and marks password edits dirty', () => {
  const base = accountValues({ siteType: 'agentrouter', username: 'alice' });
  assert.equal(normalizedAccountDraft(base).username, 'alice');
  assert.equal(normalizedAccountDraft(base).password, 'empty');
  assert.equal(normalizedAccountDraft(base, { password: true }).password, 'keep');
  assert.equal(normalizedAccountDraft({ ...base, password: 'p@ss' }, { password: true }).password, 'replace');
  assert.equal(normalizedAccountDraft({ ...base, clearPassword: true }, { password: true }).password, 'clear');
  assert.ok(!JSON.stringify(normalizedAccountDraft({ ...base, password: 'p@ss' })).includes('p@ss'));
  assert.notEqual(
    JSON.stringify(normalizedAccountDraft(base, { password: true })),
    JSON.stringify(normalizedAccountDraft({ ...base, password: 'p@ss' }, { password: true })),
  );
  const newapi = accountValues({ siteType: 'newapi' });
  const agentrouter = accountValues({ siteType: 'agentrouter' });
  assert.notEqual(
    JSON.stringify(normalizedAccountDraft(newapi)),
    JSON.stringify(normalizedAccountDraft(agentrouter)),
    '切换站点类型必须使草稿变脏',
  );
});

test('accountFieldErrors requires userId for NewAPI but allows AgentRouter to infer it', () => {
  const common = { name: '站点', siteUrl: 'https://relay.example.invalid' };
  const newapi = accountFieldErrors({ ...common, siteType: 'newapi', userId: '' });
  assert.ok(newapi.userId, 'NewAPI 必须填写数字用户 ID');
  assert.equal(accountFieldErrors({ ...common, siteType: 'newapi', userId: '7' }).userId, undefined);

  const agent = { ...common, siteType: 'agentrouter', userId: '', username: 'alice', password: 'p@ss' };
  assert.deepEqual(accountFieldErrors(agent), {});
  assert.ok(accountFieldErrors({ ...agent, userId: 'NaN' }).userId, 'AgentRouter 手填 ID 时仍需正整数');
  assert.ok(accountFieldErrors({ ...agent, username: ' ' }).username, 'AgentRouter 需要登录用户名');
  assert.ok(accountFieldErrors({ ...agent, password: '' }).password, '首次保存 AgentRouter 需要密码');
  assert.equal(accountFieldErrors({ ...agent, password: '' }, { password: true }).password, undefined,
    '已保存密码时可留空保留');
});

test('accounts.html wires site type and AgentRouter login fields without touching model routing', async () => {
  const html = await read('ui/accounts.html');
  assert.match(html, /id="site-type"/);
  assert.match(html, /<option value="newapi">NewAPI（Cookie\/令牌签到）<\/option>/);
  assert.match(html, /<option value="agentrouter">AgentRouter（登录即签到）<\/option>/);
  assert.match(html, /id="checkin-protocol-field"/);
  assert.match(html, /<select id="checkin-protocol">[\s\S]*value="auto"[\s\S]*>自动[\s\S]*value="checkin"[\s\S]*标准 New API[\s\S]*value="sign_in"[\s\S]*AnyRouter/);
  assert.match(html, /id="checkin-protocol-hint"/);
  assert.match(html, /AnyRouter 官方站点使用 nap_ 访问令牌/);
  assert.match(html, /value="sign_in">旧版 AnyRouter Cookie 签到</);
  assert.match(html, /含 session 的 Cookie/);
  assert.match(html, /id="agentrouter-fields"[^>]*hidden/);
  assert.match(html, /id="agent-username"/);
  assert.match(html, /id="agent-password"/);
  assert.match(html, /id="clear-password"/);
  assert.match(html, /autocomplete="new-password"/);
  assert.match(html, /api\/user\/login/);
  assert.match(html, /只读余额/);
  assert.match(html, /绝不进入模型请求/);
});

test('account editor hides the NewAPI protocol choice for AgentRouter and refreshes its hint locally', async () => {
  const js = await read('ui/accounts.js');
  assert.match(js, /checkinProtocol: 'checkin-protocol'/);
  assert.match(js, /checkin-protocol-field'\)\.hidden = siteType !== 'newapi'/);
  assert.match(js, /get\('site-url'\)\.addEventListener\('input', updateCheckinProtocolHint\)/);
  assert.match(js, /get\('checkin-protocol'\)\.addEventListener\('change', updateCheckinProtocolHint\)/);
});

test('accounts.html keeps manual, scheduled and host check-in options and warns against a second host Auto plan', async () => {
  const html = await read('ui/accounts.html');
  assert.match(html, /id="checkin-enabled"/);
  assert.match(html, /手动、定时或宿主/);
  assert.match(html, /id="schedule-enabled"/);
  assert.match(html, /请勿同时启用宿主/);
  assert.doesNotMatch(html, /\bAuto\b/);
  assert.match(html, /不等于“今日用量”/);
});

test('pro.html offers an optional site-account binding with an explicit no-binding default', async () => {
  const html = await read('ui/pro.html');
  assert.match(html, /id="conn-site-account"/);
  assert.match(html, /<option value="">不绑定签到账号（仅查询 Key 用量）<\/option>/);
  assert.match(html, /id="conn-site-account-hint"/);
  assert.match(html, /id="conn-accounts-link"[^>]*href="\.\/accounts"/);
});

test('siteRoot compares site roots after removing /v1 or /v1beta suffixes', () => {
  assert.equal(siteRoot('https://api.example.invalid/v1'), 'https://api.example.invalid');
  assert.equal(siteRoot('https://api.example.invalid/v1/'), 'https://api.example.invalid');
  assert.equal(siteRoot('https://api.example.invalid/v1beta'), 'https://api.example.invalid');
  assert.equal(siteRoot('https://api.example.invalid/openai/v1'), 'https://api.example.invalid/openai');
  assert.equal(siteRoot('https://api.example.invalid/'), 'https://api.example.invalid');
  assert.equal(siteRoot('  '), '');
});

test('connectionAccountChoices lists same-site accounts and preserves stale bindings instead of auto-selecting', () => {
  const accounts = [
    { id: 'a', name: 'A 站', siteUrl: 'https://a.example.invalid/v1', enabled: true },
    { id: 'b', name: 'B 站', siteUrl: 'https://b.example.invalid', enabled: false },
  ];
  const same = connectionAccountChoices(accounts, 'https://a.example.invalid/v1/', '');
  assert.equal(same.mode, 'same-site');
  assert.deepEqual(same.choices.map(item => item.value), ['a']);
  assert.equal(same.selected, '');

  const all = connectionAccountChoices(accounts, 'https://c.example.invalid', '');
  assert.equal(all.mode, 'all');
  assert.deepEqual(all.choices.map(item => item.value), ['a', 'b']);
  assert.match(all.choices[1].label, /已停用/);

  const deleted = connectionAccountChoices(accounts, 'https://a.example.invalid', 'gone');
  assert.equal(deleted.invalid, true);
  assert.equal(deleted.selected, 'gone');
  assert.equal(deleted.choices[0].value, 'gone');
  assert.match(deleted.choices[0].label, /失效|其他站点/);

  const crossSite = connectionAccountChoices(accounts, 'https://a.example.invalid', 'b');
  assert.equal(crossSite.invalid, true);
  assert.equal(crossSite.selected, 'b', '不能把异站绑定悄悄改成第一个可用账号');
  assert.deepEqual(crossSite.choices.filter(item => item.value === 'a').length, 1);
});

test('fallback all list still marks a selected account from another site invalid', () => {
  const accounts = [
    { id: 'a', name: 'A 站', siteUrl: 'https://a.example.invalid/v1', enabled: true },
    { id: 'b', name: 'B 站', siteUrl: 'https://b.example.invalid', enabled: true },
  ];
  const result = connectionAccountChoices(accounts, 'https://c.example.invalid/v1', 'a');
  assert.equal(result.mode, 'all');
  assert.equal(result.invalid, true, '全部列表中能找到不等于站点匹配');
  assert.equal(result.selected, 'a');
  const selected = result.choices.filter(item => item.value === 'a');
  assert.equal(selected.length, 1, '失效绑定只保留一个 option，不能重复');
  assert.match(selected[0].label, /失效|其他站点/);
});

test('connection card labels a bound account or key-only balance', () => {
  const accounts = [{ id: 'a', name: 'A 站', siteUrl: 'https://a.example.invalid' }];
  assert.match(connectionAccountBindingLabel('', accounts), /仅查询 Key 用量/);
  assert.match(connectionAccountBindingLabel('a', accounts), /A 站/);
  assert.match(connectionAccountBindingLabel('gone', accounts), /失效/);
});