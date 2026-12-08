import assert from 'node:assert/strict'
import { test } from './harness.mjs'
import * as entry from '../index.mjs'

test('UA PRO exposes one primary provider and only the configured site slots', async () => {
  assert.equal(typeof entry.default, 'function')
  assert.equal(entry.UAProPlugin, undefined, 'a second primary export would duplicate the host subscription')
  for (let slot = 1; slot <= 8; slot++) assert.equal(typeof entry[`UAProSite${slot}`], 'function')
  const hooks = await entry.default({})
  assert.equal(hooks.auth.provider, 'ua-pro')
})
