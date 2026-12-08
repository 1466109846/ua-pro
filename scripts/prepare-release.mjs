import { copyFile, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const scratch = join(root, 'runtime', 'scratch')
const runtimeDirectories = ['lib', 'src', 'ui', 'assets']
const runtimeExtensions = /\.(?:mjs|js|html|css|svg|png|ico|json)$/i

export async function prepareRelease(destination) {
  if (typeof destination !== 'string' || !isAbsolute(destination)) throw new Error('Release destination must be an absolute path')
  const directory = resolve(destination)
  const scope = relative(scratch, directory)
  if (!scope || scope.startsWith('..') || isAbsolute(scope)) throw new Error('Release destination must be inside isolated runtime/scratch')
  try { await lstat(directory); throw new Error('Release destination already exists') }
  catch (error) { if (error.code !== 'ENOENT') throw error }
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const files = []
  async function copy(path) {
    const source = join(root, path)
    const info = await lstat(source)
    if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Release source is not a regular file: ${path}`)
    const target = join(directory, path)
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    await copyFile(source, target)
    files.push(path.replaceAll('\\', '/'))
  }
  async function walk(path) {
    for (const entry of await readdir(join(root, path), { withFileTypes: true })) {
      const next = join(path, entry.name)
      if (entry.isSymbolicLink()) throw new Error(`Release source contains a symbolic link: ${next}`)
      if (entry.isDirectory()) await walk(next)
      else if (entry.isFile() && runtimeExtensions.test(entry.name)) await copy(next)
    }
  }
  for (const path of ['index.mjs','setup.mjs']) await copy(path)
  for (const directoryName of runtimeDirectories) await walk(directoryName)
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  pkg.files = ['index.mjs','setup.mjs','lib','src','ui','assets','README.md','CHANGELOG.md','LICENSE','NOTICE.md']
  pkg.scripts = { check: pkg.scripts.check, setup: pkg.scripts.setup }
  await writeFile(join(directory, 'package.json'), JSON.stringify(pkg, null, 2) + '\n', { mode: 0o600 })
  files.push('package.json')
  const readme = await readFile(join(root, 'README.md'), 'utf8')
  if (/[A-Z]:[/\\](?:TEST|dev|Users)[/\\]|\]\((?:docs\/|scripts\/|tests\/|VERIFICATION\.md|RESEARCH\.md)/i.test(readme)) throw new Error('Release README still contains local development references')
  const license = await readFile(join(root, 'LICENSE'), 'utf8')
  if (license.split(/\r?\n/).filter(Boolean).some(line => !readme.includes(line))) throw new Error('Release README must include the complete license')
  for (const path of ['README.md','CHANGELOG.md','LICENSE','NOTICE.md']) await copy(path)
  return { directory, files: files.sort() }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await prepareRelease(process.argv[2])
  console.log(JSON.stringify(result, null, 2))
}
