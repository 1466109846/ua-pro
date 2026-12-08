import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { join } from 'node:path';
import { createAccountManager } from '../src/accounts.mjs';
import { createNewApiClient, NewApiError, normalizeAccountConfig, safeNewApiMessage } from '../src/newapi.mjs';
import { tempDir } from './scratch.mjs';

// The .invalid site name never resolves, so only the proxy can reach this site.
const SITE = 'site.ua-proxy.invalid';
const account = (extra = {}) => ({ name: '代理站点', siteUrl: `http://${SITE}`, userId: '7', authMode: 'token', accessToken: 'proxy-test-token',
  enabled: true, checkinEnabled: true, quotaPerUnit: 500000, unit: 'USD', ...extra });
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const close = server => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); });

function siteReply(req, res, failure) {
  res.setHeader('content-type', 'application/json');
  const path = new URL(req.url, 'http://site').pathname;
  if (failure) { res.statusCode = 500; return res.end(JSON.stringify({ success: false, message: failure })); }
  if (path === '/api/user/self') return res.end(JSON.stringify({ success: true, data: { id: 7, quota: 1500000, used_quota: 250000, request_count: 3 } }));
  if (path === '/api/status') return res.end(JSON.stringify({ success: true, data: { turnstile_check: false, checkin_enabled: true } }));
  if (path === '/api/user/checkin' && req.method === 'GET') return res.end(JSON.stringify({ success: true, data: { enabled: true, stats: { checked_in_today: false, records: [] } } }));
  if (path === '/api/user/checkin' && req.method === 'POST') return res.end(JSON.stringify({ success: true, data: { quota_awarded: 500000 } }));
  res.statusCode = 404; res.end('{}');
}

// A loopback HTTP proxy: it answers absolute-form requests for SITE itself and refuses every other target.
async function proxyFixture(t, { failure, status } = {}) {
  const seen = [];
  const proxy = createServer((req, res) => {
    const target = new URL(req.url);
    seen.push({ line: `${req.method} ${target.href}`, host: req.headers.host, authorization: req.headers.authorization, user: req.headers['new-api-user'] });
    // Like Squid, answer with an HTML page instead of a bare status.
    if (status) { res.writeHead(status, { 'content-type': 'text/html' }); return res.end('<html><body>Proxy Authentication Required</body></html>'); }
    if (target.hostname !== SITE) { res.writeHead(502); return res.end(); }
    req.resume();
    req.on('end', () => siteReply(req, res, failure));
  });
  await listen(proxy);
  t.after(() => close(proxy));
  return { seen, proxyUrl: `http://127.0.0.1:${proxy.address().port}` };
}

// Bun's node:http server cannot answer CONNECT, so the refused tunnel is a raw TCP reply in both runtimes.
async function tunnelRefuser(t) {
  const lines = [];
  const server = createTcpServer(socket => socket.once('data', chunk => {
    lines.push(String(chunk).split('\r\n')[0]);
    socket.end('HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n');
  }));
  await listen(server);
  t.after(() => new Promise(resolve => server.close(() => resolve())));
  return { lines, proxyUrl: `http://127.0.0.1:${server.address().port}` };
}

test('an account proxy is optional and must be a plain http://host:port address', () => {
  assert.equal(normalizeAccountConfig(account()).proxyUrl, '');
  assert.equal(normalizeAccountConfig(account({ proxyUrl: ' http://127.0.0.1:7890/ ' })).proxyUrl, 'http://127.0.0.1:7890');
  assert.equal(normalizeAccountConfig(account({ proxyUrl: 'HTTP://Proxy.Example.invalid:8080' })).proxyUrl, 'http://proxy.example.invalid:8080');
  assert.equal(normalizeAccountConfig(account({ proxyUrl: 'http://[::1]:7890' })).proxyUrl, 'http://[::1]:7890');
  for (const proxyUrl of ['socks5://127.0.0.1:1080', 'https://127.0.0.1:7890', 'http://user:secret-pass@127.0.0.1:7890', 'http://user@127.0.0.1:7890',
    'http://127.0.0.1:7890/path', 'http://127.0.0.1:7890?via=1', 'http://127.0.0.1:7890#x', '127.0.0.1:7890', 'http://', 'http://127.0.0.1:7890\n', 7890]) {
    assert.throws(() => normalizeAccountConfig(account({ proxyUrl })), error => {
      assert.equal(error.name, 'AccountValidationError');
      assert.ok(error.fields.proxyUrl, String(proxyUrl));
      assert.ok(!JSON.stringify(error.fields).includes('secret-pass'));
      return true;
    });
  }
});

test('the client hands the proxy to fetch only for accounts that set one', async () => {
  const seen = [];
  const client = createNewApiClient({ fetchImpl: async (_url, init) => {
    seen.push(init);
    return Response.json({ success: true, data: { id: 7, quota: 1, used_quota: 0, request_count: 0 } });
  } });
  await client.balance(account({ proxyUrl: 'http://127.0.0.1:7890' }));
  await client.balance(account());
  assert.equal(seen[0].proxy, 'http://127.0.0.1:7890');
  // Magpie applies its own proxy settings only when the key is absent.
  assert.equal('proxy' in seen[1], false);
});

test('balance and check-in reach a site that only the account proxy can resolve', async t => {
  const { seen, proxyUrl } = await proxyFixture(t);
  const manager = createAccountManager({ path: join(tempDir(t, 'account-proxy'), 'accounts.json') });
  const saved = await manager.save(account({ proxyUrl }));
  assert.equal(saved.proxyUrl, proxyUrl);
  const refreshed = await manager.refresh(saved.id);
  assert.equal(refreshed.status.error, null);
  assert.equal(refreshed.snapshot.remaining, 3);
  const checked = await manager.checkin(saved.id);
  assert.equal(checked.checkin.state, 'success');
  assert.equal(checked.checkin.reward, 1);
  const lines = seen.map(item => item.line.replace(/month=\d{4}-\d{2}/u, 'month=M'));
  assert.deepEqual(lines, [
    `GET http://${SITE}/api/user/self`,
    `GET http://${SITE}/api/user/self`,
    `GET http://${SITE}/api/status`,
    `GET http://${SITE}/api/user/checkin?month=M`,
    `POST http://${SITE}/api/user/checkin`,
    `GET http://${SITE}/api/user/self`,
  ]);
  for (const item of seen) {
    assert.equal(item.host, SITE);
    assert.equal(item.authorization, 'Bearer proxy-test-token');
    assert.equal(item.user, '7');
  }
});

test('a refused proxy, a refused tunnel or a bare proxy error is reported as a proxy problem', async t => {
  const { seen, proxyUrl } = await proxyFixture(t);
  const closed = createServer();
  await listen(closed);
  const deadProxy = `http://127.0.0.1:${closed.address().port}`;
  await close(closed);
  const denied = await proxyFixture(t, { status: 407 });
  const refuser = await tunnelRefuser(t);
  const client = createNewApiClient();
  for (const [name, config] of [
    ['nothing listens on the proxy port', account({ proxyUrl: deadProxy })],
    ['the proxy refuses the CONNECT tunnel', account({ siteUrl: 'https://other.ua-proxy.invalid', proxyUrl: refuser.proxyUrl })],
    ['the proxy cannot reach the site', account({ siteUrl: 'http://other.ua-proxy.invalid', proxyUrl })],
    ['the proxy asks for credentials', account({ proxyUrl: denied.proxyUrl })],
  ]) {
    await assert.rejects(client.balance(config), error => {
      assert.ok(error instanceof NewApiError, name);
      assert.equal(error.code, 'proxy', name);
      assert.match(safeNewApiMessage(error), /代理/u, name);
      return true;
    });
  }
  assert.deepEqual(refuser.lines, ['CONNECT other.ua-proxy.invalid:443 HTTP/1.1']);
  assert.deepEqual(seen.map(item => item.line), ['GET http://other.ua-proxy.invalid/api/user/self']);
});

test('a site error passed through a working proxy keeps the site reason', async t => {
  const { proxyUrl } = await proxyFixture(t, { failure: '站点维护中' });
  await assert.rejects(createNewApiClient().balance(account({ proxyUrl })), error => {
    assert.equal(error.code, 'http');
    assert.equal(error.status, 500);
    assert.equal(error.siteMessage, '站点维护中');
    return true;
  });
});

test('a direct network failure suggests the account proxy setting', () => {
  assert.match(safeNewApiMessage(new NewApiError('network')), /代理/u);
});
