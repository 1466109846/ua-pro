import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { tempDir } from './scratch.mjs'
import { prepareRelease } from '../scripts/prepare-release.mjs'

const ignored = ['AGENTS.md', 'CLAUDE.md', '.agents/contracts/common/artifacts.md', 'RESEARCH.md', 'VERIFICATION.md', 'PARITY.md',
  'docs/UA-PRO-DESIGN.md', 'docs/TEST-WORKFLOW-REVIEW.md',
  'LIVE-TEST-2026-11-13.md', 'backup-installed-1796474104/ua-pro.json', '.loom/loom.db',
  'runtime/ua-pro.json', 'releases/npm-0.3.11/SHA256SUMS', '.env', '.env.local', 'node_modules/cache.json', 'package.tgz', 'release.zip']
const published = ['README.md', 'CHANGELOG.md', 'NOTICE.md', 'LICENSE', 'index.mjs', 'setup.mjs', 'package.json', 'src/ua-plugin.mjs', 'src/ua-storage.mjs',
  'src/ua-tests.mjs', 'lib/ua-test-plan.mjs', 'ui/pro.js', 'assets/icon.svg', '.gitignore', '.gitattributes',
  'tests/ua-host-storage.test.mjs', 'scripts/ua-host-smoke.mjs', 'examples/ua-only.json', 'docs/UA-PRO-INTERFACES.md']

test('Git includes reproducible source and validation scripts while excluding local state', async t => {
  const root = tempDir(t, 'release-git-ignore')
  const env = { ...process.env, HOME: root, USERPROFILE: root, GIT_CONFIG_GLOBAL: 'NUL', GIT_CONFIG_NOSYSTEM: '1' }
  const init = spawnSync('git', ['-C', root, 'init', '--quiet'], { env, encoding: 'utf8' })
  assert.equal(init.status, 0, init.stderr)
  await writeFile(join(root, '.gitignore'), await readFile(new URL('../.gitignore', import.meta.url)))
  const result = spawnSync('git', ['-C', root, 'check-ignore', '--no-index', '--stdin'], { env, encoding: 'utf8', input: [...ignored, ...published].join('\n') + '\n' })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.stdout.trim().split(/\r?\n/).sort(), [...ignored].sort())
})

test('release staging excludes Git helper files and other non-runtime documents', async t => {
  const directory = join(tempDir(t, 'release-ignore-copy'), 'candidate')
  const { files } = await prepareRelease(directory)
  for (const file of ['.gitignore', '.gitattributes']) {
    assert.ok(!files.includes(file))
    await assert.rejects(readFile(join(directory, file)), { code: 'ENOENT' })
  }
})
