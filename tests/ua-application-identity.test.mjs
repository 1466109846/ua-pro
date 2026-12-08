import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { tempDir } from './scratch.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { createUAService } from '../src/ua-service.mjs'
import { startSetupServer } from '../src/setup-server.mjs'

async function fixture(t) {
  const root = tempDir(t, 'application-identity')
  const store = createUAStore(join(root, 'ua-pro.json'))
  const session = await startSetupServer({ uaService: createUAService({ store }), finishOnSave: false })
  t.after(() => session.close())
  return { session, store }
}

test('management shows its actual installed package version instead of hiding which application is running', async t => {
  const { session } = await fixture(t)
  const response = await fetch(new URL('api/pro/state', session.url))
  const state = await response.json()
  assert.equal(state.application.name, 'UA PRO')
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(state.application.version, version)
  assert.equal(state.application.provider, 'ua-pro')
  const page = await fetch(new URL('pro', session.url)).then(result => result.text())
  assert.match(page, /id="pro-version"/)
})
