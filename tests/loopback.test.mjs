import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { listenLoopback } from './loopback.mjs'

function serverFixture(ports) {
  const server = new EventEmitter()
  let port, calls = 0, closes = 0
  server.listen = (requested, host, ready) => { assert.equal(requested, 0); assert.equal(host, '127.0.0.1'); port = ports[calls++]; ready() }
  server.address = () => ({ port })
  server.close = ready => { closes++; ready() }
  return { server, counts: () => ({ calls, closes }) }
}

test('test loopback listener rejects Fetch bad ports before serving the test request', async () => {
  const f = serverFixture([6667, 6000, 10080, 12345])
  assert.equal((await listenLoopback(f.server)).port, 12345)
  assert.deepEqual(f.counts(), { calls: 4, closes: 3 })
  assert.equal(f.server.listenerCount('error'), 0)
})

test('test loopback listener bounds repeated forbidden allocations and closes each one', async () => {
  const f = serverFixture(Array(16).fill(6667))
  await assert.rejects(() => listenLoopback(f.server), /Fetch/)
  assert.deepEqual(f.counts(), { calls: 16, closes: 16 })
})
