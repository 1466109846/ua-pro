import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const html = () => readFile(new URL('../ui/pro.html', import.meta.url), 'utf8')

test('all in-page view links use the shared navigation handler', async () => {
  const page = await html()
  const links = [...page.matchAll(/<a\b[^>]*href="#(overview|connections|templates|tests|settings)"[^>]*>/g)]
  assert.ok(links.length >= 6)
  for (const [link, view] of links) assert.ok(link.includes(`data-view-link="${view}"`), link)
})

test('overview manage-connections opens the editor view instead of a hash-only dead link', async () => {
  const page = await html()
  assert.match(page, /id="overview-manage-connections"[^>]*data-view-link="connections"/)
})
