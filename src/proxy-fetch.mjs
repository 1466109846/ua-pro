import { request } from 'node:http';
import { isIP } from 'node:net';
import { pipeline, Readable } from 'node:stream';
import { connect } from 'node:tls';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

const NULL_BODY = new Set([101, 204, 205, 304]);
const DECODERS = { gzip: createGunzip, 'x-gzip': createGunzip, deflate: createInflate, br: createBrotliDecompress };
const bare = host => host.replace(/^\[(.*)\]$/u, '$1');

/**
 * Bun's fetch tunnels through init.proxy itself, and Magpie hands an explicit proxy straight to it.
 * Node's fetch ignores the option, so Node requests that name a proxy use the tunnel below.
 */
export function proxyAwareFetch(input, init) {
  return init?.proxy && !process.versions.bun ? fetchViaProxy(input, init) : globalThis.fetch(input, init);
}

function tunnel(proxy, authority, signal) {
  return new Promise((resolve, reject) => {
    const req = request({ ...proxy, method: 'CONNECT', path: authority, headers: { host: authority }, agent: false, signal });
    req.once('connect', (res, socket, head) => {
      if (res.statusCode !== 200) { socket.destroy(); reject(new Error(`proxy CONNECT ${res.statusCode}`)); return; }
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    req.once('error', reject);
    req.end();
  });
}

/** A minimal fetch over an HTTP proxy: absolute-form requests for http targets, CONNECT plus TLS for https. */
export async function fetchViaProxy(input, { method = 'GET', headers, body, signal, proxy } = {}, { secure = connect } = {}) {
  signal?.throwIfAborted();
  const target = new URL(input);
  const via = new URL(proxy);
  const fields = new Headers(headers);
  fields.set('host', target.host);
  // Match what Node's fetch sends when the caller leaves these out.
  if (!fields.has('user-agent')) fields.set('user-agent', 'node');
  if (!fields.has('accept-encoding')) fields.set('accept-encoding', 'gzip, deflate, br');
  const at = { host: bare(via.hostname), port: Number(via.port || 80) };
  let options;
  if (target.protocol === 'http:') options = { ...at, path: target.href, agent: false };
  else {
    const raw = await tunnel(at, `${target.hostname}:${target.port || 443}`, signal);
    if (signal?.aborted) { raw.destroy(); throw signal.reason; }
    const host = bare(target.hostname);
    // The certificate is checked against `host`; without it Node falls back to the proxy's address.
    const socket = secure({ socket: raw, host, servername: isIP(host) ? undefined : host, ALPNProtocols: ['http/1.1'] });
    socket.once('close', () => raw.destroy());
    options = { path: `${target.pathname}${target.search}`, createConnection: () => socket };
  }
  return new Promise((resolve, reject) => {
    const req = request({ ...options, method, headers: Object.fromEntries(fields), signal }, res => {
      try {
        const received = new Headers();
        for (let index = 0; index < res.rawHeaders.length; index += 2) received.append(res.rawHeaders[index], res.rawHeaders[index + 1]);
        const decode = DECODERS[String(res.headers['content-encoding'] ?? '').trim().toLowerCase()];
        const stream = NULL_BODY.has(res.statusCode) ? null : decode ? pipeline(res, decode(), () => {}) : res;
        if (!stream) res.resume();
        resolve(new Response(stream && Readable.toWeb(stream), { status: res.statusCode, statusText: res.statusMessage, headers: received }));
      } catch (error) { req.destroy(); reject(error); }
    });
    req.once('error', reject);
    req.end(body);
  });
}
