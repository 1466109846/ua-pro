import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from './scratch-path.mjs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDefaultProfile } from '../src/profile.mjs';

function post(url, route, payload) {
  return fetch(new URL(route, url), {
    method: 'POST',
    headers: { Origin: new URL(url).origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

test('standalone setup starts an editor and retains two saves until explicit close', { timeout: 10000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'magpie-standalone-editor-'));
  const path = join(home, 'profile.json');
  const child = spawn(process.execPath, [fileURLToPath(new URL('../setup.mjs', import.meta.url)), '--config', path, '--no-open'], {
    cwd: home,
    env: { ...process.env, HOME: home, USERPROFILE: home, MAGPIE_CLAUDE_PROFILE_FILE: path, XDG_CONFIG_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exit = once(child, 'exit');
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
    await rm(home, { recursive: true, force: true });
  });
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Standalone setup did not open its loopback server')), 3000);
    function inspect() {
      const match = stdout.match(/http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]+\//);
      if (match) { clearTimeout(timer); resolve(match[0]); }
    }
    child.stdout.on('data', inspect);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', () => { clearTimeout(timer); reject(new Error(`Standalone setup exited early: ${stderr}`)); });
    inspect();
  });
  const initial = await (await fetch(new URL('api/config', url))).json();
  assert.equal(initial.session.mode, 'editor');
  const profile = createDefaultProfile();
  profile.upstream.baseUrl = 'https://standalone.example.invalid/v1';
  profile.upstream.apiKey = 'dummy-standalone-secret';
  for (const label of ['one', 'two']) {
    profile.headers.userAgent = `standalone/${label}`;
    const response = await post(url, 'api/save', { operationId: `standalone-${label}`, profile });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).info.session.state, 'active');
    assert.equal((await fetch(new URL('api/config', url))).status, 200);
  }
  assert.equal(JSON.parse(await readFile(path, 'utf8')).headers.userAgent, 'standalone/two');
  const closed = await post(url, 'api/cancel', {});
  assert.equal(closed.status, 200);
  assert.ok((await closed.json()).session.savedAt);
  const [code] = await exit;
  assert.equal(code, 0);
  assert.equal(stderr, '');
  assert.match(stdout, /已保存的配置与账号记录保留/);
  assert.ok(!stdout.includes('dummy-standalone-secret'));
});
