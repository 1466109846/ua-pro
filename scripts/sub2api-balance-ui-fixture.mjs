import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const scratch = fileURLToPath(new URL('../runtime/scratch/', import.meta.url));
const root = resolve(process.argv[2] ?? '');
const scope = relative(scratch, root);
if (!scope || scope.startsWith('..') || isAbsolute(scope)) throw new Error('Use an isolated folder inside runtime/scratch');
for (const key of Object.keys(process.env)) {
  if (/^(ANTHROPIC|CLAUDE|CODEX|OPENAI|MAGPIE|XDG)_/iu.test(key) || /^(NODE_OPTIONS|BUN_OPTIONS|NODE_V8_COVERAGE)$/iu.test(key)) delete process.env[key];
}
Object.assign(process.env, {
  HOME: root, USERPROFILE: root, APPDATA: join(root, 'appdata'), LOCALAPPDATA: join(root, 'localappdata'),
  XDG_CONFIG_HOME: join(root, '.config'), XDG_CACHE_HOME: join(root, '.cache'), XDG_DATA_HOME: join(root, '.local', 'share'),
  TMP: join(root, 'tmp'), TEMP: join(root, 'tmp'), TMPDIR: join(root, 'tmp'),
  MAGPIE_CLAUDE_PROFILE_FILE: join(root, 'profile.json'), UA_PRO_FILE: join(root, 'ua-pro.json'),
});
await mkdir(process.env.TMPDIR, { recursive: true });
const { createProfileStore } = await import('../src/store.mjs');
const { createAccountManager } = await import('../src/accounts.mjs');
const { createUAStore } = await import('../src/ua-store.mjs');
const { createUAService } = await import('../src/ua-service.mjs');
const { startSetupServer } = await import('../src/setup-server.mjs');
const requests = [];
let claimed = false;
let session;
let closing;
const upstream = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json');
  const path = new URL(req.url, 'http://127.0.0.1').pathname;
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  requests.push({ method: req.method, path, cookie: Boolean(req.headers.cookie), newApiUser: Boolean(req.headers['new-api-user']),
    token: req.headers.authorization === 'Bearer web.access.rotated' ? 'rotated' : req.headers.authorization ? 'original' : 'none' });
  await writeFile(join(root, 'requests.json'), JSON.stringify(requests, null, 2));
  if (path === '/api/v1/auth/refresh' && req.method === 'POST') {
    if (JSON.parse(Buffer.concat(chunks).toString('utf8')).refresh_token !== 'web.refresh.fixture') { res.statusCode = 401; return res.end('{}'); }
    return res.end(JSON.stringify({ code: 0, data: { access_token: 'web.access.rotated', refresh_token: 'web.refresh.rotated' } }));
  }
  if (path === '/api/v1/user/profile') { res.statusCode = 404; return res.end('{}'); }
  if (path === '/api/v1/auth/me' || path === '/api/v1/users/profile') {
    if (req.headers.authorization !== 'Bearer web.access.rotated') { res.statusCode = 401; return res.end('{}'); }
    const balance = path === '/api/v1/auth/me' ? (claimed ? '6.373456' : '6.123456') : '4.567891';
    return res.end(JSON.stringify({ code: 0, data: { balance, dedicated_balance: 100, frozen_balance: 5 } }));
  }
  if (path === '/api/v1/user/checkin') {
    if (req.headers.authorization !== 'Bearer web.access.rotated') { res.statusCode = 401; return res.end('{}'); }
    if (req.method === 'POST') claimed = true;
    return res.end(JSON.stringify({ code: 0, data: { enabled: true, claimed_today: claimed, amount: '0.25' } }));
  }
  if (path === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'fixture-model' }] }));
  res.statusCode = 404;
  res.end('{}');
});
const close = () => closing ??= (async () => {
  await session?.close();
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
})();
try {
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const baseURL = `http://127.0.0.1:${upstream.address().port}`;
  const accountManager = createAccountManager({ path: join(root, 'accounts.json') });
  const store = createProfileStore(join(root, 'profile.json'));
  const uaStore = createUAStore(join(root, 'ua-pro.json'));
  await uaStore.initialize();
  const uaService = createUAService({ store: uaStore, legacyStore: store, accountManager });
  session = await startSetupServer({ store, accountManager, uaService, finishOnSave: false, timeoutMs: 20 * 60 * 1000, shutdownDelayMs: 0 });
  const info = { url: session.url, origin: session.origin, baseURL, pid: process.pid };
  await writeFile(join(root, 'server.json'), JSON.stringify(info));
  console.log(JSON.stringify(info));
  process.once('SIGTERM', () => { void close(); });
  process.once('SIGINT', () => { void close(); });
  await session.finished;
} finally { await close(); }
