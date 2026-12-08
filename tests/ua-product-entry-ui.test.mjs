import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const read = name => readFile(new URL(`../ui/${name}`, import.meta.url), 'utf8')

test('UA PRO 设置页不展示旧 Claude 配置迁移入口，并保留真实内置模板与余额签到入口', async () => {
  const html = await read('pro.html')

  assert.doesNotMatch(html, /migration-preview|migration-apply|migration-result/)
  assert.doesNotMatch(html, /迁移旧\s*Claude|旧\s*Claude\s*配置|旧配置迁移/)
  assert.doesNotMatch(html, /ClaudeCodeProfile|claude-code-ua|MagpieClaudeCodeUA/)

  assert.match(html, /id="view-settings"/)
  assert.match(html, /Responses 用 Codex，Messages 用 Claude Code/)
  assert.doesNotMatch(html, /id="view-settings"[\s\S]*?迁移/)
  assert.match(html, /余额与签到/)
  assert.match(html, /href="#connections"/)
  assert.match(html, /href="#tests"/)
})

test('UA PRO 前端脚本没有旧迁移请求或迁移按钮监听', async () => {
  const js = await read('pro.js')

  assert.doesNotMatch(js, /migration\/preview|migration\/apply|migration-preview|migration-apply|迁移旧\s*Claude/)
  assert.doesNotMatch(js, /ClaudeCodeProfile|claude-code-ua|MagpieClaudeCodeUA/)

  assert.match(js, /test-form/)
  assert.match(js, /connection-form/)
  assert.match(js, /\/api\/pro\//)
})

test('账号页使用 UA PRO 品牌并直接返回 pro，不再出现旧应用名称', async () => {
  const html = await read('accounts.html')

  assert.match(html, /<title>账号余额与签到 · UA PRO<\/title>/)
  assert.match(html, /<strong>UA PRO<\/strong>/)
  assert.doesNotMatch(html, /Claude Code UA|ClaudeCodeProfile|claude-code-ua|MagpieClaudeCodeUA/)
  assert.doesNotMatch(html, /href="\.\/"/)

  const proLinks = [...html.matchAll(/href="\.\/pro"/g)]
  assert.ok(proLinks.length >= 2, '品牌与导航都应直接链接到 ./pro')

  for (const id of ['account-new', 'refresh-all', 'checkin-all', 'site-type', 'access-token']) {
    assert.match(html, new RegExp(`id="${id}"`), `缺少余额签到控件 #${id}`)
  }
})
