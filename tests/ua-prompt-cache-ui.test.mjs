import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { forkTemplate, promptCacheKeyMode, safeTemplate, templatePromptCacheKey } from '../ui/pro.js'

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8')

function functionSource(code, name, nextName) {
  const start = code.indexOf(`function ${name}(`)
  const end = code.indexOf(`function ${nextName}(`, start)
  assert.notEqual(start, -1, `pro.js 缺少 ${name}()`)
  assert.ok(end > start, `pro.js 中 ${name}() 之后应紧跟 ${nextName}()`)
  return code.slice(start, end)
}

test('模板正文提供默认关闭、明确开启的提示缓存键控件', async () => {
  const page = await read('ui/pro.html')
  const start = page.indexOf('<legend>请求正文</legend>')
  const end = page.indexOf('<legend>限制</legend>', start)
  assert.ok(start !== -1 && end > start, '缺少“请求正文”分组')
  const section = page.slice(start, end)

  const select = /<select id="tpl-prompt-cache-key">([\s\S]*?)<\/select>/.exec(section)
  assert.ok(select, '请求正文分组缺少 #tpl-prompt-cache-key')
  const options = [...select[1].matchAll(/<option value="([^"]+)"[^>]*>([^<]+)<\/option>/g)].map(match => [match[1], match[2]])
  assert.deepEqual(options, [
    ['off', '不添加（默认）'],
    ['session', '会话缓存键（反代要求时开启）'],
  ])
  assert.match(select[1].trimStart(), /^<option value="off"/, 'off 必须是默认选项')
  assert.doesNotMatch(select[1], /value="session"[^>]*selected/, 'session 不能默认选中')

  const detailsStart = section.indexOf('id="tpl-prompt-cache-key"')
  const hint = /<p class="hint">([\s\S]*?)<\/p>/.exec(section.slice(detailsStart))?.[1] ?? ''
  for (const phrase of ['非标准 Messages 反代字段', '真实会话', '已有非空值不会被覆盖', 'count_tokens 不添加', '不要用于全部模型', '只作用于单个模型', '其他模板不受影响']) {
    assert.ok(hint.includes(phrase), `提示缺少“${phrase}”`)
  }
  assert.doesNotMatch(hint, /session\.id|\{\{/, '提示不能教用户把占位符填进 parameters.defaults')
})

test('templateDraft 与 editTemplate 双向读写 body.promptCacheKey', async () => {
  const code = await read('ui/pro.js')

  const draft = functionSource(code, 'templateDraft', 'updateDraft')
  assert.match(draft, /promptCacheKey:\s*promptCacheKeyMode\(\$\('tpl-prompt-cache-key'\)\.value\)/, 'templateDraft 必须读取 select 并规范化为 off/session')

  const edit = functionSource(code, 'editTemplate', 'showHistory')
  assert.match(edit, /'tpl-prompt-cache-key':\s*templatePromptCacheKey\(item\.body\)/, 'editTemplate 必须用模板正文回填 select，旧模板回退 off')
})

test('旧模板省略字段按 off 处理，session 可往返且非法值不会流出', () => {
  assert.equal(promptCacheKeyMode('session'), 'session')
  assert.equal(promptCacheKeyMode('off'), 'off')
  for (const value of [undefined, null, '', 'SESSION', 'on', 1]) assert.equal(promptCacheKeyMode(value), 'off')
  assert.equal(templatePromptCacheKey(undefined), 'off')
  assert.equal(templatePromptCacheKey({}), 'off')
  assert.equal(templatePromptCacheKey({ promptCacheKey: 'off' }), 'off')
  assert.equal(templatePromptCacheKey({ promptCacheKey: 'session' }), 'session')
})

test('复制基线与脱敏导出保留已有提示缓存键配置', () => {
  const base = {
    id: 'builtin.claude-code', revision: 1, name: 'Claude Code',
    body: { claudeCompatibility: 'third-party-messages', promptCacheKey: 'session', fastBeta: true, parameters: { defaults: {}, overrides: {}, remove: [] } },
    headers: [],
  }
  const forked = forkTemplate(base, 'Claude Code 副本')
  assert.equal(forked.body.promptCacheKey, 'session')
  assert.equal(templatePromptCacheKey(forked.body), 'session')

  const exported = JSON.parse(JSON.stringify(safeTemplate(forked)))
  assert.equal(exported.body.promptCacheKey, 'session', 'JSON 导出/预览必须保留字段')

  const legacyBase = { ...base, body: { claudeCompatibility: 'third-party-messages', fastBeta: true, parameters: { defaults: {}, overrides: {}, remove: [] } } }
  const legacyFork = forkTemplate(legacyBase, '旧模板副本')
  assert.equal(Object.hasOwn(legacyFork.body, 'promptCacheKey'), false, '旧模板不能被凭空改写')
  assert.equal(templatePromptCacheKey(legacyFork.body), 'off', '旧模板无字段时展示 off')
})