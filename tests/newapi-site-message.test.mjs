import test from 'node:test';
import assert from 'node:assert/strict';
import { NewApiError, safeNewApiMessage, cleanSiteMessage } from '../src/newapi.mjs';

test('签到失败时附带清洗后的站点原因，而不是只给笼统提示', () => {
  const error = new NewApiError('cookie_required', null, '签到功能未开启');
  assert.match(safeNewApiMessage(error), /（站点返回：签到功能未开启）$/u);
});

test('站点原因去掉标记与控制字符、隐藏疑似密钥并截断', () => {
  assert.equal(cleanSiteMessage('<b>x</b>\n\u0007y'), 'b x /b y');
  assert.equal(cleanSiteMessage('bad sk-abcdef1234567890'), 'bad [已隐藏]');
  assert.equal(cleanSiteMessage('a'.repeat(31) + ' ' + '中'.repeat(200)).length, 120);
  assert.equal(cleanSiteMessage('   '), null);
  assert.equal(cleanSiteMessage(42), null);
});

test('没有站点原因时保持原固定文案', () => {
  assert.equal(safeNewApiMessage(new NewApiError('checkin')), '签到未完成，请前往站点检查签到条件。');
});
