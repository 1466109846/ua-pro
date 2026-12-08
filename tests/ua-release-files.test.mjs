import assert from 'node:assert/strict'
import { access, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from './harness.mjs'
import { tempDir } from './scratch.mjs'

test('release staging includes application assets and README but no tests, scripts, reports or runtime data', async t => {
  const module = await import('../scripts/prepare-release.mjs')
  const directory = join(tempDir(t, 'release-files'), 'repo')
  const result = await module.prepareRelease(directory)
  for (const required of ['index.mjs','setup.mjs','package.json','README.md','CHANGELOG.md','LICENSE','NOTICE.md','assets/icon.svg','ui/pro.html','ui/pro.js','lib/ua-protocol.mjs','src/ua-plugin.mjs']) assert.ok(result.files.includes(required), required)
  for (const file of result.files) assert.ok(!/^(tests|scripts|runtime|docs|examples|\.agents)\//.test(file) && !/^(AGENTS|VERIFICATION|LIVE-TEST|RESEARCH|PARITY)/.test(file), file)
  const pkg = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  assert.deepEqual(Object.keys(pkg.scripts), ['check','setup'])
  assert.deepEqual(pkg.files, ['index.mjs','setup.mjs','lib','src','ui','assets','README.md','CHANGELOG.md','LICENSE','NOTICE.md'])
  const readme = await readFile(join(directory, 'README.md'), 'utf8')
  assert.ok(readme.includes('github:1466109846/ua-pro'))
  const changelog = await readFile(join(directory, 'CHANGELOG.md'), 'utf8')
  assert.equal(changelog, await readFile(new URL('../CHANGELOG.md', import.meta.url), 'utf8'))
  assert.ok(changelog.includes(`## [${pkg.version}]`), 'the packaged changelog covers the release version')
  assert.ok(readme.includes('](CHANGELOG.md)'), 'the README links to the packaged changelog')
  assert.equal(readme, await readFile(new URL('../README.md', import.meta.url), 'utf8'))
  const license = await readFile(new URL('../LICENSE', import.meta.url), 'utf8')
  for (const line of license.split(/\r?\n/).filter(Boolean)) assert.ok(readme.includes(line), `missing license line: ${line}`)
  const notice = await readFile(join(directory, 'NOTICE.md'), 'utf8')
  assert.ok(notice.includes('magpie-codex-profile') && notice.includes('sub2api-magpie-plugin'))
  assert.ok(!readme.includes('### 第三方代码说明'))
  assert.ok(result.files.includes('src/ua-tests.mjs'), 'the in-app test runner is runtime code')
  assert.ok(!readme.includes('npm test') && !readme.includes('scripts/ua-host-smoke.mjs'))
  assert.ok(!readme.includes('D:/TEST/') && !readme.includes('D:\\TEST\\'))
  assert.ok(!readme.includes('](docs/') && !readme.includes('](VERIFICATION.md)'))
  assert.deepEqual((await readdir(directory)).sort(), ['CHANGELOG.md','LICENSE','NOTICE.md','README.md','assets','index.mjs','lib','package.json','setup.mjs','src','ui'])
  for (const file of ['LICENSE','NOTICE.md']) assert.equal(await readFile(join(directory, file), 'utf8'), await readFile(new URL(`../${file}`, import.meta.url), 'utf8'))
  for (const file of result.files) assert.ok(!['.gitignore','.gitattributes'].includes(file))
})

test('release staging refuses non-isolated or existing targets rather than overwriting', async t => {
  const { prepareRelease } = await import('../scripts/prepare-release.mjs')
  await assert.rejects(prepareRelease('relative-path'), /absolute|绝对/)
  const directory = tempDir(t, 'release-existing')
  await assert.rejects(prepareRelease(directory), /exist|存在/)
  assert.ok((await access(directory)) === undefined)
})

test('release manifest is public, dependency-free and restricted to runtime files', async t => {
  const { prepareRelease } = await import('../scripts/prepare-release.mjs')
  const { directory } = await prepareRelease(join(tempDir(t, 'npm-release'), 'package'))
  const pkg = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  const original = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  for (const manifest of [original, pkg]) {
    assert.equal(manifest.name, 'opencode-claude-code-ua')
    assert.notEqual(manifest.private, true)
    assert.deepEqual(manifest.publishConfig, { access: 'public', registry: 'https://registry.npmjs.org/' })
    assert.deepEqual(manifest.files, ['index.mjs','setup.mjs','lib','src','ui','assets','README.md','CHANGELOG.md','LICENSE','NOTICE.md'])
    assert.equal(manifest.main, './index.mjs')
    assert.equal(manifest.exports['.'], './index.mjs')
    assert.equal(manifest.magpie.name, 'UA PRO')
    assert.equal(manifest.license, 'MIT')
    assert.equal(Object.keys(manifest.dependencies ?? {}).length, 0)
  }
  assert.equal(pkg.version, original.version)
  assert.deepEqual(Object.keys(pkg.scripts), ['check','setup'])
  for (const name of ['preinstall','install','postinstall','prepare','prepack','postpack','prepublishOnly','publish','postpublish']) assert.equal(pkg.scripts[name], undefined)
})

test('public README documents npm and management without development or conversation references', async () => {
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8')
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.ok(readme.includes(`magpie plugin add "github:1466109846/ua-pro#v${pkg.version}"`))
  assert.ok(readme.includes('模板随插件提供'))
  assert.ok(!/旧入口|旧配置|旧 profile|迁移|原插件|agentrouter-magpie|runtime\/profile\.json|profileFile|MAGPIE_CLAUDE_PROFILE_FILE/.test(readme))
  assert.ok(readme.includes('https://www.npmjs.com/package/opencode-claude-code-ua'))
  assert.ok(readme.includes('magpie plugin login ua-pro'))
  assert.ok(readme.includes('UA PRO'))
  assert.ok(!/D:[/\\](?:TEST|dev)[/\\]|C:[/\\]Users[/\\]/i.test(readme))
  assert.ok(!/claude-example|claude-fable|gpt-6\.1-sol|此前用户|用户指定|本次测试key|测试临时文件|不改写原Codex目录|未发布到npm/.test(readme))
  for (const match of readme.matchAll(/\]\(([^)]+)\)/g)) {
    const link = match[1]
    if (/^(?:https?:|#)/.test(link)) continue
    assert.ok(['CHANGELOG.md','LICENSE','NOTICE.md'].includes(link), `Unpublished README reference: ${link}`)
  }
})
