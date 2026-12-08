import test from 'node:test'
import assert from 'node:assert/strict'
import { createKeyUsage } from '../src/key-usage.mjs'

const connection = { id: 'timeout-key', name: 'Fixture', baseURL: 'https://fixture.example.invalid/v1', auth: { source: 'stored', mode: 'api-key', key: 'sk-timeout-fixture' } }

test('token usage deadlines also bound an injected fetch that ignores abort', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let started
  const ready = new Promise(resolve => { started = resolve })
  const query = createKeyUsage({ fetchImpl: async (_url, init) => { started(init.signal); return new Promise(() => {}) } })
  const pending = query(connection)
  const signal = await ready
  t.mock.timers.tick(15000)
  const usage = await pending
  assert.equal(signal.aborted, true)
  assert.match(usage.error, /超时/)
})

test('stalled token bodies cannot hang the usage hook or expose their text', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let started
  const ready = new Promise(resolve => { started = resolve })
  const query = createKeyUsage({ fetchImpl: async () => new Response(new ReadableStream({ pull() { started(); return new Promise(() => {}) } })) })
  const pending = query(connection)
  await ready
  t.mock.timers.tick(15000)
  assert.match((await pending).error, /超时/)
})
