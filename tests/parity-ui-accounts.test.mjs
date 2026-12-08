import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  formatAmount, accountValues, accountPayload, accountSummary, secretIntent,
  normalizedAccountDraft, accountDraftDirty, bulkEligibility, reconciliationMessage, loadFailureMessage,
} from '../ui/accounts.js';

test('formatAmount formats balances and signed deltas', () => {
  assert.equal(formatAmount(null), '—');
  assert.equal(formatAmount(undefined), '—');
  assert.equal(formatAmount(1234.5), '1,234.50');
  assert.equal(formatAmount(0.1234567), '0.123457');
  assert.equal(formatAmount(2.5, true), '+2.50');
  assert.equal(formatAmount(-2.5, true), '-2.50');
});

test('accountValues keeps schedule defaults and never returns stored secrets', () => {
  const values = accountValues({
    id: 'a1', name: '网关', siteUrl: 'https://relay.example.com', userId: 7,
    authMode: 'cookie', quotaPerUnit: 500000, unit: 'USD', enabled: true, checkinEnabled: false,
    schedule: { enabled: true, time: '08:30', timeZone: 'Asia/Shanghai' },
    accessToken: 'should-not-leak', cookie: 'should-not-leak',
  });
  assert.equal(values.id, 'a1');
  assert.equal(values.accessToken, '');
  assert.equal(values.cookie, '');
  assert.equal(values.quotaPerUnit, 500000);
  assert.equal(values.checkinEnabled, false);
  assert.equal(values.scheduleEnabled, true);
  assert.equal(values.scheduleTime, '08:30');
  assert.equal(values.scheduleTimeZone, 'Asia/Shanghai');
  assert.equal(values.clearAccessToken, false);
  assert.equal(values.clearCookie, false);
  const defaults = accountValues({});
  assert.equal(defaults.authMode, 'token');
  assert.equal(defaults.quotaPerUnit, 500000);
  assert.equal(defaults.unit, 'USD');
  assert.ok(typeof defaults.scheduleTimeZone === 'string' && defaults.scheduleTimeZone.length > 0);
});

test('accountPayload normalizes quota, schedule and clearSecrets', () => {
  const { account, clearSecrets } = accountPayload({
    id: '', name: ' 网关 ', siteUrl: 'https://relay.example.com', userId: '7', authMode: 'token',
    accessToken: 'new-token', cookie: 'new-cookie', quotaPerUnit: '500000', unit: 'CNY',
    enabled: true, checkinEnabled: true, scheduleEnabled: true, scheduleTime: '09:15', scheduleTimeZone: 'Asia/Shanghai',
    clearAccessToken: true, clearCookie: true,
  });
  assert.equal('id' in account, false);
  assert.equal(account.quotaPerUnit, 500000);
  assert.deepEqual(account.schedule, { enabled: true, time: '09:15', timeZone: 'Asia/Shanghai' });
  assert.equal(account.accessToken, 'new-token');
  assert.equal(account.cookie, 'new-cookie');
  assert.deepEqual(clearSecrets, []);
  assert.deepEqual(accountPayload({ ...accountValues(), clearAccessToken: true, clearCookie: true }).clearSecrets, ['accessToken', 'cookie']);
});

test('accountSummary labels balance, check-in, schedule and errors', () => {
  const summary = accountSummary({
    enabled: true, checkinEnabled: true, unit: 'USD', quotaPerUnit: 500000,
    snapshot: { remaining: 12.5, used: 3, deltaBalance: 1.25, deltaUsed: 0.5, deltaRequests: 2, reset: true, at: '2026-01-01T00:00:00.000Z' },
    status: { error: '' }, checkin: { state: 'already_checked', reward: 0.1 }, schedule: { enabled: true, time: '09:00', timeZone: 'Asia/Shanghai' },
  });
  assert.equal(summary.remaining, '12.50 USD');
  assert.equal(summary.used, '3.00 USD');
  assert.equal(summary.deltaBalance, '+1.25 USD');
  assert.equal(summary.checkin, '今日已签到');
  assert.equal(summary.schedule, '每天 09:00 · Asia/Shanghai');
  assert.equal(summary.state, '已更新');
  assert.equal(summary.reset, true);
  assert.equal(accountSummary({ enabled: false }).state, '已停用');
  assert.equal(accountSummary({ enabled: true, snapshot: { remaining: 1 } }).state, '已更新');
  assert.equal(accountSummary({ enabled: true }).state, '尚未查询');
  assert.equal(accountSummary({ enabled: true, checkin: { state: 'requires_verification' } }).checkin, '需要验证');
});

test('secretIntent distinguishes keep, replace, clear and empty', () => {
  assert.equal(secretIntent({}, 'accessToken', 'clearAccessToken', true), 'keep');
  assert.equal(secretIntent({}, 'accessToken', 'clearAccessToken', false), 'empty');
  assert.equal(secretIntent({ accessToken: 'x' }, 'accessToken', 'clearAccessToken', true), 'replace');
  assert.equal(secretIntent({ clearAccessToken: true }, 'accessToken', 'clearAccessToken', true), 'clear');
});

test('normalizedAccountDraft is stable and secret-safe', () => {
  const draft = normalizedAccountDraft({
    id: ' a1 ', name: ' 网关 ', siteUrl: ' https://relay.example.com ', userId: ' 7 ',
    authMode: 'cookie', quotaPerUnit: '500000', unit: ' USD ', enabled: 1, checkinEnabled: 0,
    scheduleEnabled: 'yes', scheduleTime: ' 09:00 ', scheduleTimeZone: ' Asia/Shanghai ',
    accessToken: 'secret-value', cookie: 'cookie-value', clearAccessToken: false, clearCookie: true,
  }, { accessToken: true, cookie: true });
  assert.equal(draft.id, 'a1');
  assert.equal(draft.name, '网关');
  assert.equal(draft.authMode, 'cookie');
  assert.equal(draft.quotaPerUnit, 500000);
  assert.equal(draft.accessToken, 'replace');
  assert.equal(draft.cookie, 'replace');
  assert.equal(accountDraftDirty(draft, { ...draft }), false);
  assert.equal(accountDraftDirty(draft, { ...draft, name: '另一个' }), true);
});

test('bulkEligibility allows only enabled accounts and check-in accounts', () => {
  assert.deepEqual(bulkEligibility([]), {
    refresh: false, checkin: false,
    refreshReason: '没有启用且可刷新的账号', checkinReason: '没有启用且允许签到的账号',
  });
  const mixed = bulkEligibility([
    { enabled: true, checkinEnabled: false },
    { enabled: false, checkinEnabled: true },
  ]);
  assert.equal(mixed.refresh, true);
  assert.equal(mixed.checkin, false);
  const all = bulkEligibility([{ enabled: true, checkinEnabled: true }]);
  assert.equal(all.refresh, true);
  assert.equal(all.checkin, true);
});

test('reconciliation and load-failure messages keep unknown outcomes honest', () => {
  assert.match(reconciliationMessage('save'), /不要直接重复提交/);
  assert.match(reconciliationMessage('checkin'), /签到/);
  assert.match(loadFailureMessage({ loaded: false }), /首次读取失败/);
  assert.match(loadFailureMessage({ loaded: true, at: Date.parse('2026-01-01T00:00:00.000Z') }), /上次成功读取的数据/);
});

test('accounts UI uses the UA PRO brand and preserves account and schedule controls', async () => {
  const html = await readFile(new URL('../ui/accounts.html', import.meta.url), 'utf8');
  const js = await readFile(new URL('../ui/accounts.js', import.meta.url), 'utf8');
  const css = await readFile(new URL('../ui/accounts.css', import.meta.url), 'utf8');
  const theme = await readFile(new URL('../ui/theme.js', import.meta.url), 'utf8');
  for (const id of ['accounts-shell', 'account-new', 'account-form', 'account-name', 'site-url', 'user-id', 'auth-mode', 'access-token', 'account-cookie', 'quota-per-unit', 'unit', 'checkin-enabled', 'schedule-enabled', 'schedule-time', 'schedule-timezone', 'refresh-all', 'checkin-all', 'account-history', 'accounts-done']) {
    assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
  }
  assert.match(html, /UA PRO/);
  assert.doesNotMatch(html, /Claude Code Profile|Claude Code UA|claude-code-ua/);
  assert.match(html, /余额/);
  assert.match(html, /签到/);
  assert.match(html, /时区|timezone/i);
  assert.doesNotMatch(html, /Codex/);
  assert.doesNotMatch(js, /Codex/);
  assert.ok(css.length > 1000);
  assert.match(theme, /magpie-claude-code-ua\.theme/);
  assert.doesNotMatch(theme, /codex/i);
});