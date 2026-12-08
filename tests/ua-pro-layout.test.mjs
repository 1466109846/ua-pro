import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Static guards for the UA PRO main page. The page ships without a build step,
// so the served HTML/CSS is the artifact; these assertions pin the layout rules
// that browser screenshots otherwise only prove by eye.
const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

// Same brace walker as the accounts style tests, extended with the enclosing
// at-rule so base rules can be told apart from media-scoped ones.
function rules(css) {
  const source = stripComments(css);
  const out = [];
  const stack = [];
  let start = 0;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === '{') {
      const selector = source.slice(start, index).trim();
      stack.push({ selector, atRule: selector.startsWith('@') });
      start = index + 1;
    } else if (char === '}') {
      const frame = stack.pop();
      if (frame && !frame.atRule) {
        out.push({
          selector: frame.selector,
          conditional: stack.length > 0,
          media: stack.filter((item) => item.atRule).map((item) => item.selector).join(' '),
          body: source.slice(start, index),
        });
      }
      start = index + 1;
    }
  }
  return out;
}

const selectorsOf = (list) => list.flatMap((rule) => rule.selector.split(',').map((item) => item.replace(/\s+/g, ' ').trim()));

function declarations(body, property) {
  return [...body.matchAll(new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`, 'g'))].map((match) => match[1].trim());
}

// All values declared for `property` by rules that list `selector` verbatim.
function values(parsed, selector, property) {
  return parsed
    .filter((rule) => selectorsOf([rule]).includes(selector))
    .flatMap((rule) => declarations(rule.body, property));
}

const inMedia = (parsed, needle) => parsed.filter((rule) => rule.media.includes(needle));

const PASSWORDLESS = 'checkbox';
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const NOT_CHECKBOX = new RegExp(`:not\\(\\[type="?${escape(PASSWORDLESS)}"?\\]\\)`);

test('template chip checkboxes keep their native size instead of the text-input rule', async () => {
  const css = await read('ui/pro.css');
  const parsed = rules(css);

  // Media-scoped sizing rules would override the chip reset, so they must not
  // match checkboxes/radios at all.
  const sized = parsed.filter(
    (rule) => rule.conditional
      && selectorsOf([rule]).some((selector) => selector.startsWith('.field input') && !selector.includes('::placeholder'))
      && declarations(rule.body, 'min-height').length > 0,
  );
  assert.ok(sized.length > 0, '手机/触控媒体查询缺少文字输入框尺寸规则');
  for (const rule of sized) {
    for (const selector of selectorsOf([rule]).filter((item) => item.startsWith('.field input') && !item.includes('::placeholder'))) {
      assert.match(selector, NOT_CHECKBOX, `${selector} 必须排除复选框`);
      assert.match(selector, /:not\(\[type="?radio"?\]\)/, `${selector} 必须排除单选框`);
    }
  }

  // The shared .field rule stays (other contract tests pin its shape), so the
  // chip reset must come later with equal specificity and neutralise it.
  assert.ok(css.indexOf('.chips input') > css.indexOf('.field input,'), '.chips input 必须在 .field input 规则之后');
  const chips = parsed.filter((rule) => selectorsOf([rule]).includes('.chips input'));
  assert.ok(chips.length > 0, '.chips input 需要单独重置');
  const chipsBody = chips.map((rule) => rule.body).join('\n');
  assert.match(chipsBody, /width:\s*16px/);
  assert.match(chipsBody, /height:\s*16px/);
  assert.match(chipsBody, /min-height:\s*0/);
  assert.match(chipsBody, /padding:\s*0/);
  assert.match(chipsBody, /border:\s*0/);
  assert.match(chipsBody, /background:\s*transparent/);
});

test('connection cards use the same auto-fill grid at every width', async () => {
  const parsed = rules(await read('ui/pro.css'));
  const listRules = parsed.filter((rule) => selectorsOf([rule]).includes('.conn-list'));
  const columns = listRules.filter((rule) => !rule.conditional).flatMap((rule) => declarations(rule.body, 'grid-template-columns'));
  assert.ok(
    columns.includes('repeat(auto-fill, minmax(280px, 1fr))'),
    '基础层 .conn-list 必须使用 repeat(auto-fill, minmax(280px, 1fr))',
  );
  const overrides = listRules.filter((rule) => rule.conditional && declarations(rule.body, 'grid-template-columns').length > 0);
  assert.deepEqual(overrides.map((rule) => rule.media), [], '媒体查询不应再改变连接卡片列数');
});

test('an empty status tag leaves no stray dot', async () => {
  const parsed = rules(await read('ui/pro.css'));
  const hidden = parsed.filter(
    (rule) => selectorsOf([rule]).includes('.tag:empty') && declarations(rule.body, 'display').includes('none'),
  );
  assert.ok(hidden.length > 0, '.tag:empty 必须 display: none');
});

test('invalid fields use the danger border and glow', async () => {
  const parsed = rules(await read('ui/pro.css'));
  const borders = parsed.filter(
    (rule) => selectorsOf([rule]).some((selector) => selector.includes('[aria-invalid="true"]'))
      && declarations(rule.body, 'border-color').includes('var(--danger)'),
  );
  assert.ok(borders.length > 0, '[aria-invalid="true"] 控件需要 var(--danger) 边框');
  const glow = parsed.filter(
    (rule) => selectorsOf([rule]).some((selector) => /\[aria-invalid="true"\]:focus(-visible)?/.test(selector))
      && declarations(rule.body, 'box-shadow').some((value) => value.includes('var(--danger)')),
  );
  assert.ok(glow.length > 0, '[aria-invalid="true"] 聚焦光晕需要使用 danger 色');
});

test('the test result column sticks beside the tall form on wide screens', async () => {
  const parsed = rules(await read('ui/pro.css'));
  const sticky = inMedia(parsed, 'min-width: 1181px').filter((rule) => selectorsOf([rule]).includes('.test-result-column'));
  const body = sticky.map((rule) => rule.body).join('\n');
  assert.match(body, /position:\s*sticky/);
  assert.match(body, /top:\s*24px/);
  assert.match(body, /max-height:\s*calc\(100vh - 48px\)/);
  assert.match(body, /overflow:\s*auto/);

  const stacked = inMedia(parsed, 'max-width: 1180px').filter((rule) => selectorsOf([rule]).includes('.test-result-column'));
  for (const rule of stacked) {
    assert.deepEqual(declarations(rule.body, 'position'), [], '窄屏堆叠布局不应固定结果列');
  }
});

test('coarse pointers get 44px touch targets', async () => {
  const parsed = rules(await read('ui/pro.css'));
  const touch = inMedia(parsed, 'pointer: coarse');
  assert.ok(touch.length > 0, '缺少 (pointer: coarse) 触控媒体查询');
  const target = (selector, property) => values(touch, selector, property);

  assert.ok(target('button', 'min-height').includes('44px'), 'button 触控高度');
  const required = [
    ['.card-actions button', 'min-height'],
    ['.conn-card a', 'min-height'],
    ['.check', 'min-height'],
    ['.check-list label', 'min-height'],
    ['.tpl-actions button', 'min-height'],
    ['.hdr-table button', 'min-height'],
    ['.test-model-picker > .link', 'min-height'],
    ['.test-model-select', 'min-height'],
    ['.pro-nav a', 'min-height'],
    ['summary', 'min-height'],
    ['.link', 'min-height'],
    ['.link', 'display'],
  ];
  const expected = required.map(([selector, property]) => [selector, property, property === 'display' ? 'inline-flex' : '44px']);
  const missing = expected.filter(([selector, property, value]) => !target(selector, property).includes(value));
  assert.deepEqual(missing.map(([selector, property]) => `${selector} ${property}`), [], '触控项目缺少 44px 高度');
});

test('readable text is never smaller than 12px', async () => {
  const parsed = rules(await read('ui/pro.css'));
  const offenders = [];
  for (const rule of parsed) {
    for (const selector of selectorsOf([rule])) {
      for (const raw of declarations(rule.body, 'font-size')) {
        const match = /^(-?[\d.]+)(px)?$/.exec(raw);
        assert.ok(match, `${selector} 的 font-size 无法解析：${raw}`);
        const size = match[2] ? Number(match[1]) : 0;
        if (size === 0 && selector === '.pro-mark') continue; // icon-only glyph box
        const floor = selector === '.pro-eyebrow' ? 11 : 12;
        if (size < floor) offenders.push(`${selector} ${size}px`);
      }
    }
  }
  assert.deepEqual(offenders, [], '这些字号小于可读下限');
});

test('the phone header hides the side blurb and wraps the six nav items', async () => {
  const parsed = rules(await read('ui/pro.css'));
  const mobile = inMedia(parsed, 'max-width: 700px');

  const copy = mobile.filter((rule) => selectorsOf([rule]).includes('.pro-side-copy')).flatMap((rule) => declarations(rule.body, 'display'));
  assert.ok(copy.includes('none'), '手机端需要隐藏 .pro-side-copy');

  const navRules = mobile.filter((rule) => selectorsOf([rule]).includes('.pro-nav'));
  const navBody = navRules.map((rule) => rule.body).join('\n');
  assert.match(navBody, /display:\s*grid/);
  assert.match(navBody, /grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/);
  assert.doesNotMatch(navBody, /overflow:\s*auto/, '导航不应依赖横向滚动');

  const navLinkSizes = values(mobile, '.pro-nav a', 'min-height');
  assert.ok(navLinkSizes.includes('44px'), '手机导航项需要 44px 触控高度');
});

test('the phone template action bar compacts without hiding the dirty status', async () => {
  const parsed = rules(await read('ui/pro.css'));
  const mobile = inMedia(parsed, 'max-width: 700px');

  const actions = mobile.filter((rule) => selectorsOf([rule]).includes('.tpl-actions')).map((rule) => rule.body).join('\n');
  const gap = Number(/(?:^|;)\s*gap:\s*(\d+)px/.exec(actions)?.[1]);
  assert.ok(gap > 0 && gap <= 4, `.tpl-actions 在手机端的 gap 需要压缩，当前 ${gap}px`);

  const dirty = mobile.filter((rule) => selectorsOf([rule]).includes('.tpl-dirty')).map((rule) => rule.body).join('\n');
  assert.match(dirty, /flex-basis:\s*100%/);
  assert.match(dirty, /white-space:\s*nowrap/);
  assert.match(dirty, /text-overflow:\s*ellipsis/);
  assert.match(dirty, /overflow:\s*hidden/);

  const buttonSizes = values(mobile, '.tpl-actions button', 'min-height');
  assert.ok(buttonSizes.includes('44px'), '模板底栏按钮需要 44px');
});

test('the connection form shows its save status above the action row', async () => {
  const [page, css] = await Promise.all([read('ui/pro.html'), read('ui/pro.css')]);
  const start = page.indexOf('<form id="connection-form"');
  assert.notEqual(start, -1, '缺少连接表单');
  const form = page.slice(start, page.indexOf('</form>', start));
  const error = form.indexOf('id="connection-form-error"');
  const status = form.indexOf('id="connection-form-status"');
  const actions = form.indexOf('class="form-actions sticky-actions"');
  const save = form.indexOf('id="connection-save"');
  assert.ok(error !== -1 && status !== -1 && actions !== -1 && save !== -1, '连接表单缺少 error/status/actions');
  assert.ok(error < actions && actions < status && status < save, '#connection-form-error 在吸底操作栏之前，#connection-form-status 位于操作栏内且在按钮之前');
  assert.match(form, /<p id="connection-form-error" class="form-error" role="alert"><\/p>/);
  assert.match(form, /<p id="connection-form-status" class="form-status form-feedback" role="status" aria-live="polite"><\/p>/);

  const parsed = rules(css);
  const style = parsed.filter((rule) => selectorsOf([rule]).includes('.form-status')).map((rule) => rule.body).join('\n');
  assert.match(style, /font-size:\s*12px/);
  assert.match(style, /color:\s*var\(--success\)/);
  assert.match(style, /margin:\s*0 0 12px/);
  const empty = parsed.filter(
    (rule) => selectorsOf([rule]).includes('.form-status:empty') && declarations(rule.body, 'display').includes('none'),
  );
  assert.ok(empty.length > 0, '.form-status:empty 必须 display: none');
});

test('the unused confirm dialog is gone and the history dialog reports errors', async () => {
  const [page, script] = await Promise.all([read('ui/pro.html'), read('ui/pro.js')]);
  for (const id of ['confirm-dialog', 'confirm-ok', 'confirm-title', 'confirm-text', 'confirm-cancel']) {
    assert.doesNotMatch(page, new RegExp(`id="${id}"`), `${id} 未被使用，应删除`);
    assert.doesNotMatch(script, new RegExp(`(?<![-\\w])${id}(?![-\\w])`), `pro.js 不应引用已删除的 ${id}`);
  }

  const start = page.indexOf('<dialog id="template-history"');
  assert.notEqual(start, -1, '缺少版本历史对话框');
  const dialog = page.slice(start, page.indexOf('</dialog>', start));
  const diff = dialog.indexOf('id="history-diff"');
  const error = dialog.indexOf('id="history-error"');
  assert.ok(diff !== -1 && error !== -1, '版本历史对话框需要 #history-diff 和 #history-error');
  assert.ok(error > diff, '#history-error 必须位于 #history-diff 之后');
  assert.match(dialog, /<p id="history-error" class="form-error" role="alert"><\/p>/);
});