import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { accountPayload, accountSummary, accountValues, accountDraftDirty, normalizedAccountDraft } from '../ui/accounts.js';
import { connectionAccountValues, operationFieldTarget } from '../ui/pro.js';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const PROXY = 'http://127.0.0.1:7890';

test('the account form echoes, sends and tracks the optional proxy', () => {
  assert.equal(accountValues({}).proxyUrl, '');
  const values = accountValues({ name: '站点', siteUrl: 'https://relay.example.invalid', userId: '7', proxyUrl: PROXY });
  assert.equal(values.proxyUrl, PROXY);
  assert.equal(accountPayload({ ...values, proxyUrl: ` ${PROXY} ` }).account.proxyUrl, PROXY);
  // An emptied field is sent as '' so saving removes the proxy instead of keeping the old one.
  assert.equal(accountPayload({ ...values, proxyUrl: '' }).account.proxyUrl, '');
  const draft = normalizedAccountDraft(values);
  assert.equal(draft.proxyUrl, PROXY);
  assert.equal(accountDraftDirty(draft, normalizedAccountDraft({ ...values, proxyUrl: '' })), true);
  assert.equal(accountDraftDirty(draft, normalizedAccountDraft({ ...values, proxyUrl: ` ${PROXY} ` })), false);
});

test('the account list says which accounts reach their site through a proxy', () => {
  assert.equal(accountSummary({ enabled: true, proxyUrl: PROXY }).proxy, `经代理 ${PROXY} 访问站点`);
  assert.equal(accountSummary({ enabled: true, proxyUrl: '' }).proxy, '');
  assert.equal(accountSummary({ enabled: true }).proxy, '');
});

test('accounts.html offers the proxy field with its scope and the Magpie fallback', async () => {
  const html = await read('ui/accounts.html');
  assert.match(html, /<label for="account-proxy">代理地址（可选）<\/label><input id="account-proxy" type="url" placeholder="http:\/\/127\.0\.0\.1:7890"/u);
  assert.match(html, /只用于这个账号的余额、签到和登录请求/u);
  assert.match(html, /只支持 HTTP 代理/u);
  assert.match(html, /单独保存在 UA PRO 站点账号里，不会更改 Magpie 的供应商代理设置/u);
  assert.match(html, /留空时，在 Magpie 中按宿主代理规则发送，独立配置工具直连/u);
  const js = await read('ui/accounts.js');
  assert.match(js, /proxyUrl: 'account-proxy'/u);
  assert.equal((js.match(/proxyUrl: 'account-proxy'/gu) ?? []).length, 2, 'both the form controls and the field-error targets map proxyUrl');
  assert.match(js, /if \(view\.proxy\) identity\.append\(element\('div', view\.proxy, 'detail'\)\)/u);
});

test('the inline site-account dialog takes the same optional proxy', async () => {
  assert.equal(connectionAccountValues({ name: '中继', baseURL: 'https://relay.example.invalid/v1' }).proxyUrl, '');
  assert.equal(operationFieldTarget('connection-accounts/save', { proxyUrl: '' }), 'ca-proxy');
  const html = await read('ui/pro.html');
  assert.match(html, /<label class="field">代理地址（可选）<input id="ca-proxy" type="url" placeholder="http:\/\/127\.0\.0\.1:7890"/u);
  assert.match(html, /单独保存在 UA PRO 站点账号里，不会更改 Magpie 的供应商代理设置/u);
  const js = await read('ui/pro.js');
  const block = js.slice(js.indexOf('function connectionAccountFormValues'), js.indexOf('function editConnection'));
  assert.match(block, /proxyUrl: \$\('ca-proxy'\)\.value/u);
  assert.match(block, /\$\('ca-proxy'\)\.value = values\.proxyUrl/u);
});
