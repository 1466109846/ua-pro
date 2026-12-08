import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAccountManager } from '../src/accounts.mjs'
import { tempDir } from './scratch.mjs'

const setup = fileURLToPath(new URL('../setup.mjs', import.meta.url))

test('standalone setup with UA_PRO_FILE reads Cookie accounts beside that UA file, not beside its separate profile', async t => {
  const root = tempDir(t, 'standalone-ua-account-path')
  const uaFile = join(root, 'durable', 'ua-pro.json')
  const profileFile = join(root, 'separate-profile', 'profile.json')
  const manager = createAccountManager({ path: join(root, 'durable', 'accounts.json') })
  const account = await manager.save({ name: 'Existing durable Cookie', siteUrl: 'https://setup.example.invalid', userId: '7', authMode: 'cookie', cookie: '{{SECRET_43lo75rm}}' })
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (/^(ANTHROPIC|CLAUDE|CODEX|OPENAI|MAGPIE|XDG|UA_PRO)_|^(NODE_OPTIONS|BUN_OPTIONS|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)$/i.test(key)) delete env[key]
  Object.assign(env, { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TMP: root, TEMP: root, TMPDIR: root,
    XDG_CONFIG_HOME: root, XDG_CACHE_HOME: root, XDG_DATA_HOME: root, UA_PRO_FILE: uaFile })
  await mkdir(join(root, 'separate-profile'))
  const child = spawn(process.execPath, [setup, '--config', profileFile, '--no-open'], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  const ended = once(child, 'exit')
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const lines = createInterface({ input: child.stdout })
  let url
  try {
    url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Setup startup timeout: ' + stderr)), 10000)
      child.once('error', error => { clearTimeout(timer); reject(error) })
      child.once('exit', () => { clearTimeout(timer); reject(new Error('Setup stopped: ' + stderr)) })
      lines.on('line', line => {
        const match = /配置页面：(http:\/\/127\.0\.0\.1:\d+\/[^\s]+)/.exec(line)
        if (match) { clearTimeout(timer); resolve(match[1]) }
      })
    })
    const accounts = await fetch(new URL('api/accounts', url)).then(response => response.json())
    assert.equal(accounts.accounts.length, 1)
    assert.equal(accounts.accounts[0].id, account.id)
    assert.equal(accounts.accounts[0].secrets.cookie, true)
    const state = await fetch(new URL('api/pro/state', url)).then(response => response.json())
    assert.equal(state.runtime.storagePath, uaFile)
  } finally {
    if (url && child.exitCode === null) await fetch(new URL('api/cancel', url), { method: 'POST', headers: { origin: new URL(url).origin, 'content-type': 'application/json' }, body: '{}' }).catch(() => {})
    const timer = setTimeout(() => { if (child.exitCode === null) child.kill() }, 5000)
    await ended
    clearTimeout(timer)
    lines.close()
    child.stdout.destroy()
    child.stderr.destroy()
  }
})
