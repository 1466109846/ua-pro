import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "./harness.mjs"
import * as entry from "../index.mjs"

const plugin = (input, options) => entry._internal.createPlugin(input, options)
const BASE = "https://relay.example.test/v1"
const KEY = "test-key-never-real"
const requestedHeaders = JSON.parse(readFileSync(new URL("./fixtures/claude-vscode-headers.json", import.meta.url)))
const auth = () => ({ type: "api", key: KEY })
const body = () => ({ model: "claude-sonnet-4-5", max_tokens: 8192, messages: [{ role: "user", content: "Hello" }], stream: true })

async function loader(options = {}, getAuth = async () => auth(), provider) {
  const hooks = await plugin({}, { baseURL: BASE, ...options })
  assert.equal(hooks.auth?.provider, "claude-code-ua")
  return hooks.auth.loader(getAuth, provider)
}

function intercept(t, response = new Response("ok")) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (...args) => {
    calls.push(args)
    return response
  }
  t.after(() => { globalThis.fetch = original })
  return calls
}

test("entry exports one UA PRO primary and site slots, never a retired provider or helper functions", async () => {
  assert.deepEqual(Object.entries(entry).filter(([, value]) => typeof value === "function").map(([name]) => name).sort(), ["default", ...Array.from({ length: 32 }, (_, index) => `UAProSite${index + 1}`)].sort())
  const hooks = await entry.default({})
  assert.equal(hooks.auth?.provider, "ua-pro")
  assert.equal(hooks.auth.methods[0].type, "api")
  assert.equal(hooks.auth.methods[0].authorize, undefined)
  assert.equal(hooks.auth.methods[0].keyless, undefined)
  assert.equal(hooks.auth.methods[0].ask, undefined)
  assert.deepEqual(hooks.auth.methods[0].prompts.map(item => item.key), ["baseURL"])
})

test("Magpie native auth asks address, hidden Key and WebUA template without changing exported providers", async () => {
  const hooks = await entry.default({ magpie: {} })
  assert.equal(hooks.auth.provider, "ua-pro")
  assert.deepEqual(hooks.auth.methods.map(({ type, label }) => ({ type, label })), [
    { type: "api", label: "连接上游 API key" },
    { type: "oauth", label: "打开 UA PRO 管理" },
  ])
  const native = hooks.auth.methods[0]
  assert.equal(native.keyless, true)
  assert.equal(typeof native.ask, "function")
  assert.equal(typeof native.authorize, "function")
  assert.equal((await native.ask({})).key, "baseURL")
  const keyPrompt = await native.ask({ baseURL: BASE })
  assert.equal(keyPrompt.key, "upstreamKey")
  assert.equal(keyPrompt.type, "password")
  assert.equal((await native.ask({ baseURL: BASE, upstreamKey: KEY })).key, "uaTemplate")
})

test("UA PRO native auth keeps the legacy host RPC with a separately supplied key", async () => {
  const hooks = await entry.default({ magpie: {} })
  const inputs = { baseURL: BASE }
  const result = await hooks.auth.methods[0].authorize(inputs)
  assert.equal(result.type, "success")
  assert.equal(result.key, undefined)
  const saved = JSON.parse(JSON.stringify({ type: "api", key: result.key ?? KEY, metadata: { ...inputs, ...result.metadata } }))
  assert.equal(saved.key, KEY)
  assert.deepEqual(saved.metadata, { baseURL: BASE })
})

test("package exposes a provider entry rather than a body-only middleware", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)))
  assert.equal(pkg.main, "./index.mjs")
  assert.equal(pkg.exports["./server"], "./index.mjs")
  assert.equal(pkg.magpie.middleware, undefined)
  assert.notEqual(pkg.private, true)
  assert.deepEqual(pkg.publishConfig, { access: "public", registry: "https://registry.npmjs.org/" })
})

test("config registers Anthropic Messages with a unique provider id and preserves user config", async () => {
  const hooks = await plugin({}, { baseURL: BASE })
  const cfg = {}
  await hooks.config(cfg)
  const provider = cfg.provider["claude-code-ua"]
  assert.equal(provider.npm, "@ai-sdk/anthropic")
  assert.equal(provider.api, BASE)
  assert.deepEqual(provider.models, {})
  assert.equal(typeof hooks.provider.models, 'function')
  assert.equal(provider.searches, false)
  const existing = { name: "Mine", api: "https://my.example.test/v1", models: { custom: {} } }
  const custom = { provider: { "claude-code-ua": existing } }
  await hooks.config(custom)
  assert.equal(custom.provider["claude-code-ua"], existing)
  assert.deepEqual(Object.keys(custom.provider), ["claude-code-ua"])
})

test("custom models and hosted search are explicit settings", async () => {
  const models = { "proxy-model": { id: "actual-model", name: "My model", limit: { context: 100000, output: 4096 }, reasoning: false } }
  const hooks = await plugin({}, { models, searches: true })
  const cfg = {}
  await hooks.config(cfg)
  assert.deepEqual(cfg.provider["claude-code-ua"].models, models)
  assert.equal(cfg.provider["claude-code-ua"].searches, true)
})

test("invalid or unsupported authentication does not create a loader", async () => {
  for (const saved of [undefined, null, { type: "oauth", access: "not-supported" }, { type: "api", key: "" }]) {
    assert.deepEqual(await loader({}, async () => saved), {})
  }
})

test("fetch enforces configured UA and saved API key after incoming headers", async (t) => {
  const response = new Response("stream is untouched", { status: 200 })
  const calls = intercept(t, response)
  const loaded = await loader()
  const sentBody = JSON.stringify(body(), null, 2)
  const signal = new AbortController().signal
  const incomingHeaders = { "User-Agent": "other-client", "x-api-key": "gateway-key", authorization: "Bearer not-upstream", cookie: "never-forward", "x-test": "keep" }
  const init = { method: "POST", headers: incomingHeaders, body: sentBody, signal }
  assert.equal(await loaded.fetch(`${BASE}/messages`, init), response)
  assert.equal(calls.length, 1)
  const [url, sent] = calls[0]
  assert.equal(String(url), `${BASE}/messages`)
  assert.equal(sent.headers.get("user-agent"), requestedHeaders["user-agent"])
  assert.equal(sent.headers.get("x-app"), "cli")
  assert.equal(sent.headers.get("anthropic-version"), "2023-06-01")
  assert.equal(sent.headers.get("x-api-key"), KEY)
  for (const header of ["authorization", "cookie", "proxy-authorization"]) assert.equal(sent.headers.get(header), null)
  assert.equal(sent.headers.get("x-test"), "keep")
  assert.equal(sent.signal, signal)
  assert.equal(sent.body, sentBody)
  assert.equal(sent.redirect, "manual")
  assert.equal(incomingHeaders["User-Agent"], "other-client")
  assert.equal(init.body, sentBody)
})

test("header options explicitly override version and x-app and support deletion", async (t) => {
  const calls = intercept(t)
  const loaded = await loader({ userAgent: "claude-cli/2.1.0 (external, sdk-cli)", headers: { "X-App": "custom", "anthropic-version": "custom-version", "x-remove": null } })
  await loaded.fetch(`${BASE}/messages`, { method: "POST", headers: { "x-remove": "incoming" }, body: JSON.stringify(body()) })
  const headers = calls[0][1].headers
  assert.equal(headers.get("x-app"), "custom")
  assert.equal(headers.get("anthropic-version"), "custom-version")
  assert.equal(headers.get("x-remove"), null)
  assert.equal(headers.get("user-agent"), "claude-cli/2.1.0 (external, sdk-cli)")
})

test("the requested fourteen-header preset wins over incoming headers without changing the body", async (t) => {
  const calls = intercept(t)
  const headers = Object.fromEntries(Object.keys(requestedHeaders).map((name) => [name.toUpperCase(), "different"]))
  headers["x-extra"] = "keep"
  const raw = JSON.stringify(body(), null, 2)
  await (await loader()).fetch(`${BASE}/messages`, { method: "POST", headers, body: raw })
  const sent = calls[0][1]
  for (const [name, value] of Object.entries(requestedHeaders)) assert.equal(sent.headers.get(name), value, name)
  assert.equal(sent.headers.get("x-extra"), "keep")
  assert.equal(sent.body, raw)
  assert.equal(headers["USER-AGENT"], "different")
})

test("GUI suggestions and examples contain the same requested header values", () => {
  const { "user-agent": userAgent, ...headers } = requestedHeaders
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)))
  const options = [pkg.magpie.options]
  for (const name of ["ua-only", "manual-thinking", "adaptive-thinking"]) {
    options.push(JSON.parse(readFileSync(new URL(`../examples/${name}.json`, import.meta.url))))
  }
  for (const option of options) {
    assert.equal(option.userAgent, userAgent)
    assert.deepEqual(option.headers, headers)
  }
})

test("explicit headers can override or delete preset fields without changing other instances", async (t) => {
  const calls = intercept(t)
  const custom = await loader({ headers: { ACCEPT: "text/event-stream", "Anthropic-Beta": null, "X-Stainless-Runtime-Version": "custom-runtime", "anthropic-dangerous-direct-browser-access": null } })
  await custom.fetch(`${BASE}/models`)
  const changed = calls[0][1].headers
  assert.equal(changed.get("accept"), "text/event-stream")
  assert.equal(changed.get("anthropic-beta"), null)
  assert.equal(changed.get("anthropic-dangerous-direct-browser-access"), null)
  assert.equal(changed.get("x-stainless-runtime-version"), "custom-runtime")
  assert.equal(changed.get("x-stainless-timeout"), "300")
  await (await loader()).fetch(`${BASE}/models`)
  for (const [name, value] of Object.entries(requestedHeaders)) assert.equal(calls[1][1].headers.get(name), value, name)
  await assert.rejects(plugin({}, { headers: { Accept: "one", accept: "two" } }), /Duplicate header/)
})

test("latest auth is fetched for every call and accounts cannot leak into one another", async (t) => {
  const calls = intercept(t)
  let current = auth()
  const a = await loader({}, async () => current)
  const b = await loader({}, async () => ({ type: "api", key: "account-b" }))
  current = { type: "api", key: "rotated-a" }
  await Promise.all([a.fetch(`${BASE}/models`), b.fetch(`${BASE}/models`)])
  assert.deepEqual(calls.map(([, init]) => init.headers.get("x-api-key")).sort(), ["account-b", "rotated-a"])
  current = null
  await assert.rejects(a.fetch(`${BASE}/models`), /API key|sign in/)
  assert.equal(calls.length, 2)
})

test("account baseURL overrides provider and plugin defaults; config API is respected", async () => {
  const accountURL = "https://account.example.test/api/v1/"
  const saved = { ...auth(), metadata: { baseURL: accountURL } }
  const loaded = await loader({}, async () => saved, { api: "https://provider.example.test/v1" })
  assert.equal(loaded.baseURL, accountURL.slice(0, -1))
  const provider = await loader({}, undefined, { options: { baseURL: "https://configured.example.test/v1" } })
  assert.equal(provider.baseURL, "https://configured.example.test/v1")
  const hooks = await plugin({}, { baseURL: BASE })
  await hooks.config({ provider: { "claude-code-ua": { api: "https://config.example.test/v1" } } })
  assert.equal((await hooks.auth.loader(async () => auth())).baseURL, "https://config.example.test/v1")
})

test("base URL validation disallows credentials, query, fragments and remote plain HTTP", async () => {
  for (const baseURL of ["not-a-url", "ftp://relay.test/v1", "https://user:secret@relay.test/v1", "https://relay.test/v1?key=hidden", "https://relay.test/v1#x", "http://relay.test/v1"]) {
    await assert.rejects(plugin({}, { baseURL }), /baseURL/)
  }
  for (const baseURL of ["http://127.0.0.1:9999/v1", "http://[::1]:9999/v1", "http://localhost:9999/v1", "https://relay.test/custom/v1/"]) await assert.doesNotReject(plugin({}, { baseURL }))
})

test("requests cannot send the account key outside its configured origin or base path", async (t) => {
  const calls = intercept(t)
  const loaded = await loader()
  for (const url of ["https://evil.example.test/v1/messages", "https://relay.example.test/v10/messages", "https://relay.example.test/elsewhere", "https://relay.example.test/v1/../messages", "https://user:pass@relay.example.test/v1/messages"]) {
    await assert.rejects(loaded.fetch(url), /outside|credentials|拒绝发送/)
  }
  assert.equal(calls.length, 0)
})

test("transport and credential headers cannot be supplied through plugin options", async () => {
  for (const name of ["authorization", "X-API-Key", "cookie", "host", "content-length", "content-encoding", "connection", "transfer-encoding", "proxy-authorization", "user-agent", "x-magpie-work-dir"]) {
    await assert.rejects(plugin({}, { headers: { [name]: "bad" } }), /header|userAgent/)
  }
  await assert.rejects(plugin({}, { userAgent: "bad\r\nInjected: yes" }), /userAgent/)
  await assert.rejects(plugin({}, { headers: { "x-extra": "bad\nvalue" } }), /header/)
})

test("strict option types catch mistakes before loading accounts", async () => {
  for (const value of [null, [], "x", 1]) await assert.rejects(plugin({}, value), /options/)
  for (const options of [{ userAgent: "" }, { userAgent: 42 }, { headers: [] }, { headers: { x: 12 } }, { models: [] }, { models: {} }, { searches: "true" }, { paramters: {} }]) {
    await assert.rejects(plugin({}, options), /userAgent|header|models|searches|Unknown/)
  }
})

test("parameter overrides apply to POST /messages and clear stale body headers", async (t) => {
  const calls = intercept(t)
  const loaded = await loader({ parameters: { overrides: { max_tokens: 4096, thinking: { type: "enabled", budget_tokens: 2048 } }, remove: ["temperature"] } })
  const request = { ...body(), temperature: 0.7 }
  await loaded.fetch(`${BASE}/messages?beta=true`, { method: "POST", headers: { "content-length": "100", "content-md5": "old", digest: "old" }, body: JSON.stringify(request) })
  const init = calls[0][1]
  assert.equal(JSON.parse(init.body).max_tokens, 4096)
  assert.deepEqual(JSON.parse(init.body).thinking, { type: "enabled", budget_tokens: 2048 })
  assert.equal(JSON.parse(init.body).temperature, undefined)
  for (const name of ["content-length", "content-md5", "digest"]) assert.equal(init.headers.get(name), null)
  assert.equal(init.headers.get("content-type"), "application/json")
})

test("count_tokens and non-Messages requests never receive generation parameter overrides", async (t) => {
  const calls = intercept(t)
  const loaded = await loader({ parameters: { overrides: { max_tokens: 4096 } } })
  for (const path of ["/messages/count_tokens", "/responses", "/chat/completions", "/models"]) {
    const original = '{ "model":"custom", "messages":[] }'
    await loaded.fetch(`${BASE}${path}`, { method: "POST", body: original })
    assert.equal(calls.at(-1)[1].body, original)
  }
  await loaded.fetch(`${BASE}/messages`, { method: "GET" })
  assert.equal(calls.at(-1)[1].body, undefined)
})

test("Magpie byte bodies and standard URL/Request inputs are supported", async (t) => {
  const calls = intercept(t)
  const loaded = await loader({ parameters: { overrides: { max_tokens: 1234 } } })
  const bytes = new TextEncoder().encode(JSON.stringify(body()))
  for (const content of [bytes, bytes.buffer, new DataView(bytes.buffer)]) {
    await loaded.fetch(new URL(`${BASE}/messages`), { method: "POST", body: content })
    assert.equal(JSON.parse(calls.at(-1)[1].body).max_tokens, 1234)
  }
  const request = new Request(`${BASE}/messages`, { method: "POST", headers: { "x-from-request": "yes" }, body: JSON.stringify(body()) })
  await loaded.fetch(request)
  assert.equal(JSON.parse(calls.at(-1)[1].body).max_tokens, 1234)
  assert.equal(calls.at(-1)[1].headers.get("x-from-request"), "yes")
  assert.equal(request.bodyUsed, false)
})

test("malformed or encoded body fails before network only when body edits are configured", async (t) => {
  const calls = intercept(t)
  const changed = await loader({ parameters: { overrides: { max_tokens: 4096 } } })
  for (const content of ["{invalid-json", "[]", "null", undefined, new Uint8Array([0xff])]) {
    await assert.rejects(changed.fetch(`${BASE}/messages`, { method: "POST", body: content }), /JSON|object|body|UTF/)
  }
  await assert.rejects(changed.fetch(`${BASE}/messages`, { method: "POST", headers: { "content-encoding": "gzip" }, body: "compressed" }), /encoding/)
  assert.equal(calls.length, 0)
  const unchanged = await loader()
  await unchanged.fetch(`${BASE}/messages`, { method: "POST", body: "{upstream-validates-this" })
  assert.equal(calls[0][1].body, "{upstream-validates-this")
})
