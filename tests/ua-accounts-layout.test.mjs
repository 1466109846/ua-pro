import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// UI regression guards for the accounts page. These are static checks: the
// page has no build step, so the served CSS/HTML is the artifact users see.
const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

// Like the accounts style tests, but keeps the at-rule stack so a rule can be
// proven to live inside (or outside) a media query.
function parseRules(css) {
  const source = stripComments(css);
  const out = [];
  const stack = [];
  let start = 0;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === '{') {
      const selector = source.slice(start, index).trim();
      const contexts = stack.map((frame) => frame.at);
      if (selector.startsWith('@')) {
        stack.push({ at: selector });
      } else {
        const rule = { selector, contexts, body: '' };
        out.push(rule);
        stack.push({ rule, bodyStart: index + 1 });
      }
      start = index + 1;
    } else if (char === '}') {
      const frame = stack.pop();
      if (frame?.rule) frame.rule.body = source.slice(frame.bodyStart, index);
      start = index + 1;
    }
  }
  return out;
}

const selectorsOf = (rule) => rule.selector.split(',').map((item) => item.trim());

const compact = (text) => text.replace(/\s+/g, '');

test('无 data-theme 时跟随系统，深色变量只放在 prefers-color-scheme 媒体查询里', async () => {
  const rules = parseRules(await read('ui/accounts.css'));
  const system = rules.filter((rule) => selectorsOf(rule).includes(':root:not([data-theme=light])'));
  assert.ok(system.length > 0, 'accounts.css 缺少跟随系统主题变量块');
  for (const rule of system) {
    assert.equal(rule.contexts.length, 1, '跟随系统主题块必须位于媒体查询内部');
    assert.match(
      rule.contexts[0],
      /^@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)$/,
      `跟随系统主题块不能位于 ${rule.contexts[0]} 内`,
    );
  }

  const dark = rules.filter((rule) => selectorsOf(rule).includes(':root[data-theme=dark]'));
  assert.ok(dark.length > 0, 'accounts.css 缺少 data-theme=dark 主题变量块');
  for (const rule of dark) {
    assert.deepEqual(rule.contexts, [], 'data-theme=dark 必须位于顶层，不能依赖系统偏好');
  }
});

test('accounts.css 使用与主页面一致的字体栈且不再出现转义引号', async () => {
  const css = await read('ui/accounts.css');
  assert.doesNotMatch(css, /\\"/, 'CSS 中的 \\" 会让字体名带上引号字符，匹配不到字体');

  const body = parseRules(css).find((rule) => !rule.contexts.length && selectorsOf(rule).includes('body'));
  assert.ok(body, 'accounts.css 缺少 body 规则');
  const family = /font-family\s*:\s*([^;}]+)/.exec(body.body)?.[1];
  assert.equal(
    compact(family ?? ''),
    compact('"Segoe UI", "Microsoft YaHei", sans-serif'),
    'body 字体栈必须与 ui/pro.css 一致',
  );
});

test('页眉导航使用与主页面相同的“余额与签到”入口名', async () => {
  const html = await read('ui/accounts.html');
  const start = html.indexOf('<aside');
  const end = html.indexOf('</aside>');
  assert.ok(start !== -1 && end > start, 'accounts.html 缺少页眉');
  const header = html.slice(start, end);

  assert.match(header, /<a href="\.\/accounts" aria-current="page">余额与签到<\/a>/);
  assert.doesNotMatch(header, /账号余额与签到/, '页眉导航不应继续使用旧入口名');
  assert.match(html, /<title>账号余额与签到 · UA PRO<\/title>/, '页面标题保持不变');
});

test('导航 hover 与当前项使用主页面同款强调色，浅色面板为纯白', async () => {
  const rules = parseRules(await read('ui/accounts.css'));
  const topLevel = rules.filter((rule) => rule.contexts.length === 0);
  const bodiesFor = (selector) => topLevel
    .filter((rule) => selectorsOf(rule).includes(selector))
    .map((rule) => compact(rule.body))
    .join('');

  for (const selector of ['nav a:hover', 'nav a[aria-current=page]']) {
    const body = bodiesFor(selector);
    assert.match(body, /background:var\(--accent-soft\)/, `${selector} 应使用主页面同款背景`);
    assert.match(body, /color:var\(--accent\)/, `${selector} 应使用主页面同款文字色`);
  }
  assert.equal(
    topLevel.filter((rule) => selectorsOf(rule).includes('.accounts-header a[aria-current=page]')).length,
    0,
    '旧的 --soft/--blue 当前项规则应移除',
  );

  const root = bodiesFor(':root');
  assert.match(root, /--panel:#ffffff/, '浅色 --panel 应与主页面一致为 #ffffff');
});

test('控件桌面端 38px，手机或粗指针下 44px', async () => {
  const rules = parseRules(await read('ui/accounts.css'));
  const targets = [
    '.accounts-shell button',
    '#account-editor button',
    '#account-history button',
    '.accounts-header nav a',
    '.accounts-header select',
  ];

  for (const selector of targets) {
    const body = rules
      .filter((rule) => rule.contexts.length === 0 && selectorsOf(rule).includes(selector))
      .map((rule) => compact(rule.body))
      .join('');
    assert.match(body, /min-height:38px/, `${selector} 桌面端应为 38px`);
    assert.doesNotMatch(body, /min-height:44px/, `${selector} 桌面端不应强制 44px`);
  }

  const touch = rules.filter((rule) => rule.contexts.length === 1
    && /max-width:\s*700px/.test(rule.contexts[0])
    && /pointer:\s*coarse/.test(rule.contexts[0]));
  assert.ok(touch.length > 0, '缺少 (max-width: 700px), (pointer: coarse) 媒体查询');
  const touchSelectors = touch.flatMap(selectorsOf);
  for (const selector of targets) {
    assert.ok(touchSelectors.includes(selector), `${selector} 在手机/粗指针下应为 44px`);
  }
  assert.match(touch.map((rule) => compact(rule.body)).join(''), /min-height:44px/);
});

test('工具栏紧邻站点账号表，连接 Key 余额独立并排在说明之后', async () => {
  const html = await read('ui/accounts.html');
  const at = (needle) => {
    const index = html.indexOf(needle);
    assert.notEqual(index, -1, `accounts.html 缺少 ${needle}`);
    return index;
  };
  const order = [
    'id="account-totals"',
    '<div class="account-toolbar">',
    'id="account-empty"',
    'id="accounts-table-scroll"',
    'class="account-notes"',
    'id="connection-balances"',
  ];
  const positions = order.map(at);
  assert.deepEqual([...positions].sort((left, right) => left - right), positions, {
    message: '区块顺序应为：汇总 → 工具栏 → 空态/站点账号表 → 说明 → 连接 Key 余额',
  });

  assert.match(html, /id="connection-balances"[^>]*class="connection-balances"/);
  assert.doesNotMatch(html, /id="connection-balances"[^>]*account-notes/, '连接余额不应复用说明区块的窄宽度 class');
  assert.match(html, /id="connection-balances"[\s\S]*?id="connection-refresh-all"/, '连接余额区块内部工具栏应保留');
});

test('连接 Key 余额区块宽度与页面一致，不沿用说明区块的窄宽度', async () => {
  const rules = parseRules(await read('ui/accounts.css'))
    .filter((rule) => rule.contexts.length === 0 && selectorsOf(rule).includes('.connection-balances'));
  assert.ok(rules.length > 0, 'accounts.css 缺少 .connection-balances 样式');
  const body = rules.map((rule) => compact(rule.body)).join('');
  assert.doesNotMatch(body, /max-width:/, '.connection-balances 不应限制最大宽度');
});

test('accounts.css 中所有 px 字号不小于 12px', async () => {
  const css = stripComments(await read('ui/accounts.css'));
  const sizes = [...css.matchAll(/font-size\s*:\s*([\d.]+)px/g)].map((match) => Number(match[1]));
  assert.ok(sizes.length > 0, 'accounts.css 应声明字号');
  const tooSmall = sizes.filter((size) => size < 12);
  assert.deepEqual(tooSmall, [], `以下字号小于 12px：${tooSmall.join('、')}`);
});