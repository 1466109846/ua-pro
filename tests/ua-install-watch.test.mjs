import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../scripts/ua-install-watch.ps1', import.meta.url))

test('the installation watcher self-test filters only UA PRO status and a safe uninstall classification', () => {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-SelfTest'], { encoding: 'utf8', timeout: 15000 })
  assert.equal(result.status, 0, result.stderr)
  const lines = result.stdout.trim().split(/\r?\n/).filter(line => line.startsWith('{')).map(line => JSON.parse(line))
  assert.equal(lines.length, 1)
  assert.equal(lines[0].ok, true)
  assert.equal(lines[0].uaEntryCount, 1)
  assert.equal(lines[0].removeDetected, true)
  assert.equal(lines[0].foreignCommandIgnored, true)
  assert.ok(!result.stdout.includes('PRIVATE-FIXTURE'))
})
