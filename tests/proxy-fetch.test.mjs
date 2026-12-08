import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { gzipSync } from 'node:zlib';
import { fetchViaProxy, proxyAwareFetch } from '../src/proxy-fetch.mjs';

// Node's own fetch ignores init.proxy, so these cover the Node tunnel; Bun uses its native proxy option.
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const close = server => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); });

// A plain HTTP site behind a CONNECT proxy; tests inject a TLS-less `secure` so the tunnel itself is observable.
async function fixture(t, { site: handler, connectStatus = 200, hold = false } = {}) {
  const seen = { connect: [], site: [], forward: [] };
  const sockets = new Set();
  const track = socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {}); };
  const site = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      seen.site.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      if (hold) return;
      (handler ?? ((_req, response) => response.end('{}')))(req, res);
    });
  });
  const proxy = createServer((req, res) => {
    seen.forward.push({ method: req.method, url: req.url, headers: req.headers });
    site.emit('request', req, res);
  });
  proxy.on('connect', (req, socket, head) => {
    track(socket);
    seen.connect.push({ url: req.url, host: req.headers.host });
    if (connectStatus !== 200) return socket.end(`HTTP/1.1 ${connectStatus} Refused\r\ncontent-length: 0\r\n\r\n`);
    const upstream = connect(site.address().port, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    track(upstream);
    upstream.on('close', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
  });
  await listen(site);
  await listen(proxy);
  t.after(async () => { for (const socket of sockets) socket.destroy(); await close(proxy); await close(site); });
  return { seen, sockets, proxy: `http://127.0.0.1:${proxy.address().port}`, sitePort: site.address().port };
}

// The certificate is checked against `host`; without it Node would fall back to the proxy's address.
const plain = calls => options => { calls.push({ host: options.host, servername: options.servername, ALPNProtocols: options.ALPNProtocols }); return options.socket; };

test('https targets open a CONNECT tunnel and speak TLS to the site name', async t => {
  const f = await fixture(t, { site: (_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.setHeader('set-cookie', ['session=one; Path=/', 'other=two']);
    res.end(JSON.stringify({ success: true }));
  } });
  const calls = [];
  const response = await fetchViaProxy('https://site.ua-proxy.invalid/api/user/self?x=1', {
    method: 'GET', headers: { Accept: 'application/json', Authorization: 'Bearer tunnel-token' }, proxy: f.proxy,
  }, { secure: plain(calls) });
  assert.deepEqual(f.seen.connect, [{ url: 'site.ua-proxy.invalid:443', host: 'site.ua-proxy.invalid:443' }]);
  assert.deepEqual(calls, [{ host: 'site.ua-proxy.invalid', servername: 'site.ua-proxy.invalid', ALPNProtocols: ['http/1.1'] }]);
  assert.equal(f.seen.site[0].url, '/api/user/self?x=1');
  assert.equal(f.seen.site[0].headers.host, 'site.ua-proxy.invalid');
  assert.equal(f.seen.site[0].headers.authorization, 'Bearer tunnel-token');
  assert.equal(f.seen.site[0].headers['user-agent'], 'node');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.deepEqual(response.headers.getSetCookie(), ['session=one; Path=/', 'other=two']);
  assert.deepEqual(await response.json(), { success: true });
});

test('IP targets skip SNI and keep explicit ports in the tunnel authority', async t => {
  const f = await fixture(t);
  const calls = [];
  for (const url of ['https://127.0.0.1:8443/a', 'https://[::1]:9443/b']) {
    const response = await fetchViaProxy(url, { proxy: f.proxy }, { secure: plain(calls) });
    await response.text();
  }
  assert.deepEqual(f.seen.connect.map(item => item.url), ['127.0.0.1:8443', '[::1]:9443']);
  assert.deepEqual(calls.map(item => [item.host, item.servername]), [['127.0.0.1', undefined], ['::1', undefined]]);
  assert.deepEqual(f.seen.site.map(item => item.headers.host), ['127.0.0.1:8443', '[::1]:9443']);
});

test('http targets go to the proxy in absolute form with the body and a decoded response', async t => {
  const f = await fixture(t, { site: (_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.setHeader('content-encoding', 'gzip');
    res.end(gzipSync(JSON.stringify({ success: true, data: '压缩' })));
  } });
  const response = await fetchViaProxy('http://site.ua-proxy.invalid/api/user/checkin', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}', proxy: f.proxy,
  });
  assert.deepEqual(f.seen.connect, []);
  assert.equal(f.seen.forward[0].url, 'http://site.ua-proxy.invalid/api/user/checkin');
  assert.equal(f.seen.forward[0].headers.host, 'site.ua-proxy.invalid');
  assert.equal(f.seen.site[0].body, '{"a":1}');
  assert.equal(f.seen.site[0].headers['content-length'], '7');
  assert.deepEqual(await response.json(), { success: true, data: '压缩' });
});

test('a bodyless POST, a null-body status and a refused tunnel behave like fetch', async t => {
  const f = await fixture(t, { site: (_req, res) => { res.statusCode = 204; res.end(); } });
  const response = await fetchViaProxy('http://site.ua-proxy.invalid/api/user/checkin', { method: 'POST', proxy: f.proxy });
  assert.equal(response.status, 204);
  assert.equal(response.body, null);
  assert.equal(f.seen.site[0].headers['content-length'], '0');
  const refused = await fixture(t, { connectStatus: 407 });
  await assert.rejects(fetchViaProxy('https://site.ua-proxy.invalid/', { proxy: refused.proxy }, { secure: plain([]) }), /407/u);
  assert.equal(refused.seen.site.length, 0);
});

test('aborting a proxied request rejects it and closes the tunnel', async t => {
  const f = await fixture(t, { hold: true });
  const controller = new AbortController();
  const pending = fetchViaProxy('https://site.ua-proxy.invalid/slow', { proxy: f.proxy, signal: controller.signal }, { secure: plain([]) });
  while (f.seen.site.length === 0) await new Promise(resolve => setTimeout(resolve, 5));
  controller.abort();
  await assert.rejects(pending, error => error.name === 'AbortError');
  for (let tries = 0; f.sockets.size && tries < 200; tries++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(f.sockets.size, 0);
  await assert.rejects(fetchViaProxy('https://site.ua-proxy.invalid/', { proxy: f.proxy, signal: AbortSignal.abort() }), error => error.name === 'AbortError');
});

test('proxyAwareFetch tunnels only when the request names a proxy', async t => {
  const f = await fixture(t, { site: (_req, res) => res.end('direct-or-proxied') });
  const direct = await proxyAwareFetch(`http://127.0.0.1:${f.sitePort}/direct`);
  assert.equal(await direct.text(), 'direct-or-proxied');
  assert.equal(f.seen.forward.length, 0);
  const proxied = await proxyAwareFetch('http://site.ua-proxy.invalid/proxied', { proxy: f.proxy });
  assert.equal(await proxied.text(), 'direct-or-proxied');
  assert.equal(f.seen.forward[0].url, 'http://site.ua-proxy.invalid/proxied');
});
