import assert from "node:assert/strict"
import { listenLoopback } from "./loopback.mjs"
import { createServer } from "node:http"
import { readFileSync } from "node:fs"
import { test } from "./harness.mjs"
import { _internal } from "../index.mjs"
const plugin = (input, options) => _internal.createPlugin(input, options)

const requestedHeaders = JSON.parse(readFileSync(new URL("./fixtures/claude-vscode-headers.json", import.meta.url)))
const request = () => ({
  model: "claude-sonnet-4-5", max_tokens: 8192, stream: true,
  system: [{ type: "text", text: "Client instruction", cache_control: { type: "ephemeral" } }],
  messages: [{ role: "user", content: "Hello" }],
  tools: [{ name: "read", input_schema: { type: "object", properties: {} } }],
  tool_choice: { type: "auto" }, metadata: { user_id: "client-owned" },
})

async function localServer(t, handler) {
  const server = createServer(handler)
  await listenLoopback(server)
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  })
  return `http://127.0.0.1:${server.address().port}/v1`
}

async function load(baseURL, options = {}) {
  const hooks = await plugin({}, { baseURL, ...options })
  return hooks.auth.loader(async () => ({ type: "api", key: "loopback-fixture-key" }))
}

async function textOf(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks).toString("utf8")
}

test("real HTTP forwards enforced headers and final parameters while SSE streams before upstream finishes", { timeout: 10000 }, async (t) => {
  let recorded
  let finish
  const ready = Promise.withResolvers()
  const first = 'event: message_start\ndata: {"type":"message_start","message":{"id":"fixture"}}\n\n'
  const last = 'event: message_stop\ndata: {"type":"message_stop"}\n\n'
  const base = await localServer(t, async (req, res) => {
    recorded = { url: req.url, headers: req.headers, body: JSON.parse(await textOf(req)) }
    res.writeHead(200, { "content-type": "text/event-stream", "x-fixture": "preserved" })
    res.flushHeaders()
    res.write(first)
    finish = () => res.end(last)
    ready.resolve()
  })
  const loaded = await load(base, { parameters: { overrides: { max_tokens: 4096, thinking: { type: "enabled", budget_tokens: 2048 } }, remove: ["temperature"] } })
  const sent = { ...request(), temperature: 0.4 }
  const response = await loaded.fetch(`${base}/messages?beta=true`, {
    method: "POST", headers: { "user-agent": "gateway-client", authorization: "Bearer gateway-key", "x-api-key": "wrong", "content-type": "application/json" }, body: JSON.stringify(sent),
  })
  await ready.promise
  const reader = response.body.getReader()
  const chunk = await reader.read()
  assert.equal(new TextDecoder().decode(chunk.value), first)
  finish()
  let rest = ""
  for (;;) {
    const item = await reader.read()
    if (item.done) break
    rest += new TextDecoder().decode(item.value)
  }
  assert.equal(rest, last)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("x-fixture"), "preserved")
  assert.equal(recorded.url, "/v1/messages?beta=true")
  for (const [name, value] of Object.entries(requestedHeaders)) assert.equal(recorded.headers[name], value, name)
  assert.equal(recorded.headers["x-api-key"], "loopback-fixture-key")
  assert.equal(recorded.headers.authorization, undefined)
  assert.equal(recorded.body.max_tokens, 4096)
  assert.equal(recorded.body.temperature, undefined)
  for (const key of ["model", "stream", "messages", "system", "tools", "tool_choice", "metadata"]) assert.deepEqual(recorded.body[key], sent[key])
})

test("real HTTP keeps non-streaming replies and upstream errors without retries", { timeout: 10000 }, async (t) => {
  const requests = []
  const base = await localServer(t, async (req, res) => {
    requests.push(JSON.parse(await textOf(req)))
    res.writeHead(429, { "content-type": "application/json", "retry-after": "15" })
    res.end('{"type":"error","error":{"type":"rate_limit_error","message":"fixture only"}}')
  })
  const loaded = await load(base)
  const original = { ...request(), stream: false }
  const response = await loaded.fetch(`${base}/messages`, { method: "POST", body: JSON.stringify(original) })
  assert.equal(response.status, 429)
  assert.equal(response.headers.get("retry-after"), "15")
  assert.equal((await response.json()).error.type, "rate_limit_error")
  assert.deepEqual(requests, [original])
})

test("real HTTP count_tokens keeps its bytes even with generation overrides enabled", { timeout: 10000 }, async (t) => {
  let received
  const base = await localServer(t, async (req, res) => {
    received = await textOf(req)
    res.writeHead(200, { "content-type": "application/json" })
    res.end('{"input_tokens":3}')
  })
  const loaded = await load(base, { parameters: { overrides: { max_tokens: 4096 } } })
  const raw = '{ "model": "claude-sonnet-4-5", "messages": [] }'
  const response = await loaded.fetch(`${base}/messages/count_tokens`, { method: "POST", body: raw })
  assert.deepEqual(await response.json(), { input_tokens: 3 })
  assert.equal(received, raw)
})

test("redirect responses are returned without forwarding the API key to another server", { timeout: 10000 }, async (t) => {
  let otherCalls = 0
  const other = await localServer(t, (_req, res) => { otherCalls++; res.end("unexpected") })
  const base = await localServer(t, (_req, res) => {
    res.writeHead(307, { location: `${other}/messages` })
    res.end("redirect fixture")
  })
  const response = await (await load(base)).fetch(`${base}/messages`, { method: "POST", body: JSON.stringify(request()), redirect: "follow" })
  assert.equal(response.status, 307)
  assert.equal(await response.text(), "redirect fixture")
  assert.equal(otherCalls, 0)
})

test("aborting a request closes the upstream stream instead of buffering it", { timeout: 10000 }, async (t) => {
  const closed = Promise.withResolvers()
  const base = await localServer(t, async (req, res) => {
    await textOf(req)
    res.on("close", () => closed.resolve())
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.flushHeaders()
    res.write('event: ping\ndata: {"type":"ping"}\n\n')
  })
  const controller = new AbortController()
  const response = await (await load(base)).fetch(`${base}/messages`, { method: "POST", body: JSON.stringify(request()), signal: controller.signal })
  const reader = response.body.getReader()
  assert.equal((await reader.read()).done, false)
  controller.abort()
  await assert.rejects(reader.read(), (error) => error.name === "AbortError")
  await closed.promise
})
