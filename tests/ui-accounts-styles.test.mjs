import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { startSetupServer } from '../src/setup-server.mjs';

// The accounts page must be self-contained: setup-server.js whitelists the sheet
// it may load, and the retired shared sheet (ui/styles.css) is gone for good.
const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

// Walks braces so media-query scoped rules can be told apart from the base layer.
function rules(css) {
  const source = stripComments(css);
  const out = [];
  const stack = [];
  let start = 0;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === '{') {
      stack.push({ selector: source.slice(start, index).trim(), conditional: stack.length > 0 });
      start = index + 1;
    } else if (char === '}') {
      const frame = stack.pop();
      if (frame && !frame.selector.startsWith('@')) {
        out.push({ selector: frame.selector, conditional: frame.conditional, body: source.slice(start, index) });
      }
      start = index + 1;
    }
  }
  return out;
}

const selectorsOf = (list) => list.flatMap((rule) => rule.selector.split(',').map((item) => item.trim()));

function customProperties(text) {
  return new Set([...text.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)].map((match) => match[1]));
}

// var() without a fallback resolves to nothing when the property is undefined,
// which silently drops the whole declaration (transparent dialog, missing lines).
function requiredProperties(css) {
  const used = new Set();
  for (const match of css.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)\s*(,?)/g)) {
    if (!match[2]) used.add(match[1]);
  }
  return used;
}

function styleHrefs(html) {
  return [...html.matchAll(/<link[^>]+rel="stylesheet"[^>]*>/g)]
    .map((match) => /href="([^"]+)"/.exec(match[0])?.[1])
    .filter(Boolean);
}

function classNames(html) {
  const names = new Set();
  for (const match of html.matchAll(/class="([^"]*)"/g)) {
    for (const name of match[1].split(/\s+/)) if (name) names.add(name);
  }
  return names;
}

async function served(t) {
  const store = {
    publicInfo: async () => ({
      profile: { version: 1, upstream: { baseUrl: '', apiKey: '' } },
      configured: false,
      secrets: { apiKey: false, authorizationValue: false, actorAuthorization: false },
      variables: [],
      storagePath: 'test-profile.json',
    }),
  };
  const server = await startSetupServer({ store, timeoutMs: 10000, shutdownDelayMs: 10000 });
  t.after(() => server.close());
  return server;
}

test('every stylesheet the accounts page links is actually served', async (t) => {
  const server = await served(t);
  const page = await fetch(new URL('accounts', server.url));
  assert.equal(page.status, 200);
  const hrefs = styleHrefs(await page.text());
  assert.ok(hrefs.length > 0, '账号页应在 HTML 中声明样式表');
  for (const href of hrefs) {
    const response = await fetch(new URL(href.replace(/^\.\//, ''), server.url));
    assert.equal(response.status, 200, `样式表 ${href} 必须由配置服务提供，当前 ${response.status}`);
    assert.match(response.headers.get('content-type') ?? '', /text\/css/);
  }
});

test('accounts.css resolves every custom property it references in both themes', async () => {
  const css = await read('ui/accounts.css');
  const parsed = rules(css);
  const used = requiredProperties(stripComments(css));
  assert.ok(used.size > 0, '账号页应使用主题变量');

  const themes = {
    浅色: ':root',
    夜间: ':root[data-theme=dark]',
    跟随系统: ':root:not([data-theme=light])',
  };
  for (const [name, selector] of Object.entries(themes)) {
    const block = parsed.filter((rule) => rule.selector.split(',').map((item) => item.trim()).includes(selector));
    assert.ok(block.length > 0, `accounts.css 缺少 ${name} 主题变量块 ${selector}`);
    const defined = customProperties(block.map((rule) => rule.body).join('\n'));
    const missing = [...used].filter((property) => !defined.has(property));
    assert.deepEqual(missing, [], `${name}主题未定义这些变量：${missing.join('、')}`);
  }
});

test('accounts.css + pro.css style every class the page renders', async () => {
  const [html, own, shared] = await Promise.all([read('ui/accounts.html'), read('ui/accounts.css'), read('ui/pro.css')]); const css = `${shared}\n${own}`;
  const styled = new Set(selectorsOf(rules(css)).flatMap((selector) => [...selector.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((match) => match[1])));
  const missing = [...classNames(html)].filter((name) => !styled.has(name)).sort();
  assert.deepEqual(missing, [], `这些类没有样式，页面会退回浏览器默认外观：${missing.join('、')}`);
});

test('accounts.css styles the base primitives outside any media query', async () => {
  const css = await read('ui/accounts.css');
  const topLevel = selectorsOf(rules(css).filter((rule) => !rule.conditional)).join(' , ');
  const required = [
    'body', 'a', 'h1', 'h2', 'button', 'input', 'select', 'fieldset', 'dialog', 'table',
    '.brand', '.brand-icon', '.theme-control', '.field', '.field-grid', '.hint',
    '.check-label', '.secret-meta', '.primary', '.secondary', '.completion', '.completion-icon',
  ];
  const missing = required.filter((selector) => {
    const pattern = selector.startsWith('.')
      ? new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![-\\w])`)
      : new RegExp(`(^|[\\s,>+~(])${selector}(?![-\\w])`);
    return !pattern.test(topLevel);
  });
  assert.deepEqual(missing, [], `基础层缺少这些选择器：${missing.join('、')}`);
});
