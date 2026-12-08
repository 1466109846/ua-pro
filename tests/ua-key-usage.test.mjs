import test from 'node:test'
import assert from 'node:assert/strict'
import { createKeyUsage } from '../src/key-usage.mjs'

const connection = { id: 'key-site', name: 'Configured key', enabled: true, baseURL: 'https://configured.example.invalid/base/v1', auth: { source: 'stored', mode: 'api-key', key: 'sk-fixture-key' } }
const token = (data = {}) => ({ code: true, data: { object: 'token_usage', total_granted: 1000000, total_used: 250000, total_available: 750000, unlimited_quota: false, expires_at: 0, ...data } })
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })

function fixture(overrides = {}) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    if (String(url).endsWith('/api/status')) return json({ success: true, data: { quota_per_unit: 100000 } })
    return json(token())
  }
  const query = createKeyUsage({ fetchImpl, ...overrides })
  return { query, calls }
}

test('configured model key queries the exact read-only token path with Bearer, never user self or Cookie', async () => {
  const f = fixture()
  const usage = await f.query(connection)
  assert.equal(f.calls[0].url, 'https://configured.example.invalid/base/api/usage/token/')
  assert.equal(f.calls[0].init.method, 'GET')
  const headers = new Headers(f.calls[0].init.headers)
  assert.equal(headers.get('authorization'), 'Bearer sk-fixture-key')
  assert.equal(headers.get('cookie'), null)
  assert.equal(headers.get('new-api-user'), null)
  assert.equal(new Headers(f.calls[1].init.headers).get('authorization'), null)
  assert.equal(usage.balance, '$7.50')
  assert.equal(usage.windows[0].amount, 2.5)
  assert.equal(usage.windows[0].limit, 10)
  assert.equal(usage.windows[0].used, 25)
  assert.match(usage.plan, /Key/)
  assert.equal(usage.signIn, 'kept')
  assert.ok(!JSON.stringify(usage).includes('sk-fixture-key'))
})

test('optional authorized user_quota is distinguished from the key cap', async () => {
  const query = createKeyUsage({ fetchImpl: async url => String(url).endsWith('/api/status') ? json({ success: true, data: { quota_per_unit: 500000 } }) : json(token({ user_quota: { total_available: 10000000, total_used: 5000000 } })) })
  const usage = await query(connection)
  assert.equal(usage.balance, '$20.00')
  assert.match(usage.plan, /账号/)
  assert.match(usage.windows[0].name, /Key/)
  assert.equal(usage.windows[0].amount, 0.5)
})

test('unlimited token availability zero is not shown as an exhausted balance', async () => {
  const query = createKeyUsage({ fetchImpl: async url => String(url).endsWith('/api/status') ? json({ success: true, data: { quota_per_unit: 500000 } }) : json(token({ unlimited_quota: true, total_granted: 250000, total_available: 0 })) })
  const usage = await query(connection)
  assert.match(usage.balance, /不限额/)
  assert.equal(usage.windows[0].limit, undefined)
  assert.equal(usage.windows[0].used, undefined)
})

test('expired or zero token remains queryable with honest expiry and a zero balance', async () => {
  const query = createKeyUsage({ fetchImpl: async url => String(url).endsWith('/api/status') ? json({ success: true, data: { quota_per_unit: 500000 } }) : json(token({ total_available: 0, total_granted: 250000, expires_at: 1700000000 })) })
  const usage = await query(connection)
  assert.equal(usage.balance, '$0.00')
  assert.equal(usage.until, '2023-11-14T22:13:20.000Z')
  assert.equal(usage.signIn, 'kept')
})

test('sites without the token endpoint can show reference billing spend only, not a invented balance', async () => {
  const calls = []
  const query = createKeyUsage({ fetchImpl: async (url, init) => { calls.push({ url, init }); return String(url).endsWith('/api/usage/token/') ? json({}, 404) : json({ total_usage: 1234 }) } })
  const usage = await query(connection)
  assert.equal(usage.balance, undefined)
  assert.equal(usage.windows[0].amount, 12.34)
  assert.match(usage.windows[0].display, /余额未知/)
  assert.equal(calls[1].url, 'https://configured.example.invalid/base/v1/dashboard/billing/usage')
  assert.ok(calls.every(call => !String(call.url).includes('/api/user/')))
})

test('auth errors and HTTP-200 error envelopes neither fallback nor reuse another credential result', async () => {
  for (const response of [json({ message: 'SECRET-FIXTURE' }, 401), json({ message: 'SECRET-FIXTURE' }, 403), json({ success: false, message: 'SECRET-FIXTURE' })]) {
    let calls = 0
    const query = createKeyUsage({ fetchImpl: async () => { calls++; return response } })
    const usage = await query(connection)
    assert.equal(usage.balance, undefined)
    assert.equal(calls, 1)
    assert.ok(usage.error)
    assert.ok(!JSON.stringify(usage).includes('SECRET-FIXTURE'))
    assert.equal(usage.signIn, 'kept')
  }
})

test('redirects, HTML and unsafe numeric shapes are rejected without exposing upstream content', async () => {
  for (const response of [new Response('{}', { status: 302, headers: { location: 'https://other.example.invalid' } }), new Response('<html>SECRET-FIXTURE</html>'), json(token({ total_available: '750000' })), json(token({ total_used: -1 }))]) {
    const query = createKeyUsage({ fetchImpl: async () => response })
    const result = await query(connection)
    assert.equal(result.balance, undefined)
    assert.ok(result.error)
    assert.ok(!JSON.stringify(result).includes('SECRET-FIXTURE'))
  }
})

test('host credential lookup is endpoint-bound, and none/custom non-Bearer auth sends no balance request', async () => {
  let calls = 0
  const query = createKeyUsage({ readAuth: async () => ({ type: 'api', key: 'sk-host-fixture', metadata: { baseURL: 'https://other.example.invalid' } }), fetchImpl: async () => { calls++; return json(token()) } })
  await query({ ...connection, auth: { source: 'host', provider: 'ua-pro', account: 'ua-pro#one', mode: 'api-key' } })
  await query({ ...connection, auth: { source: 'stored', mode: 'none' } })
  await query({ ...connection, auth: { source: 'stored', mode: 'custom', value: 'Basic fixture' } })
  assert.equal(calls, 0)
})

test('injected transport errors with familiar codes never escape as raw upstream text', async () => {
  const query = createKeyUsage({ fetchImpl: async () => { throw Object.assign(new Error('SECRET-FIXTURE'), { code: 'auth' }) } })
  const usage = await query(connection)
  assert.ok(!JSON.stringify(usage).includes('SECRET-FIXTURE'))
  assert.ok(usage.error)
})

test('oversized token bodies do not expose an invalid balance', async () => {
  const oversize = createKeyUsage({ fetchImpl: async () => new Response('x'.repeat(1024 * 1024 + 1)) })
  assert.equal((await oversize(connection)).balance, undefined)
})

test('a non-JSON token response names the unsupported response format, not an invalid Key, and never silently falls back', async () => {
  let calls = 0
  const query = createKeyUsage({ fetchImpl: async () => { calls++; return new Response('<!doctype html><title>SECRET-FIXTURE</title>', { headers: { 'content-type': 'text/html' } }) } })
  const usage = await query(connection)
  assert.match(usage.error, /不是 JSON/)
  assert.match(usage.error, /Cookie|站点账号/)
  assert.equal(usage.balance, undefined)
  assert.equal(calls, 1)
  assert.ok(!JSON.stringify(usage).includes('SECRET-FIXTURE'))
  assert.equal(usage.signIn, 'kept')
})

test('a bounded JSON response with a UTF-8 BOM is parsed without relaxing quota field validation', async () => {
  const query = createKeyUsage({ fetchImpl: async url => String(url).endsWith('/api/status') ? json({ success: true, data: { quota_per_unit: 500000 } }) : new Response('\uFEFF' + JSON.stringify(token()), { headers: { 'content-type': 'application/json' } }) })
  assert.equal((await query(connection)).balance, '$1.50')
})

test('unsupported quota scale is explicit instead of pretending an exact dollar conversion', async () => {
  const query = createKeyUsage({ fetchImpl: async url => String(url).endsWith('/api/status') ? json({}, 404) : json(token()) })
  const usage = await query(connection)
  assert.equal(usage.balance, '$1.50（估算）')
  assert.match(usage.windows[0].display, /500000/)
})
