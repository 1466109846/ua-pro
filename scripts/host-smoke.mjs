#!/usr/bin/env node
// Offline regression for the internal profile module, not the public plugin entry.
// Use ua-host-smoke.mjs to validate UA PRO's actual provider and login lists.
//
// The host is started as a child process and spoken to over its documented
// stdin/stdout protocol: one JSON message per line. No Magpie Go binary, real
// Magpie configuration, real credentials or external network are used.
//
// Usage:
//   node scripts/host-smoke.mjs <host.js> <bun.exe>
//   node scripts/host-smoke.mjs --host=<host.js> --bun=<bun.exe>
//
// BUN_BINARY and MAGPIE_HOST_JS are also accepted. Paths are never hardcoded.

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import readline from "node:readline"
import { fileURLToPath } from "node:url"

const ROOT = fileURLToPath(new URL("../", import.meta.url))
const PROVIDER = "claude-code-ua"
const VIRTUAL_KEY = "smoke-virtual-key-never-real"
const REQUESTED_HEADERS = JSON.parse(fs.readFileSync(new URL("../tests/fixtures/claude-vscode-headers.json", import.meta.url), "utf8"))
const UA = REQUESTED_HEADERS["user-agent"]
const MODEL = "claude-sonnet-4-5"
const CALL_TIMEOUT_MS = 20_000
const HTTP_TIMEOUT_MS = 20_000
const HARD_TIMEOUT_MS = 120_000

const args = process.argv.slice(2)

function takeFlag(name) {
  const withEquals = args.findIndex((arg) => arg.startsWith(`${name}=`))
  if (withEquals >= 0) {
    const value = args[withEquals].slice(name.length + 1)
    args.splice(withEquals, 1)
    return value
  }
  const at = args.indexOf(name)
  if (at >= 0) {
    const value = args[at + 1]
    args.splice(at, 2)
    return value
  }
  return undefined
}

const hostArg = takeFlag("--host") ?? process.env.MAGPIE_HOST_JS ?? args.shift()
const bunArg = takeFlag("--bun") ?? process.env.BUN_BINARY ?? args.shift()

if (!hostArg || !bunArg) {
  console.error("usage: node scripts/host-smoke.mjs <host.js> <bun.exe>")
  console.error("   or: node scripts/host-smoke.mjs --host=<host.js> --bun=<bun.exe>")
  process.exit(2)
}

const hostPath = path.resolve(hostArg)
const bunPath = path.resolve(bunArg)
for (const [label, file] of [["host.js", hostPath], ["bun", bunPath]]) {
  const stat = fs.statSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile()) {
    console.error(`${label} not found: ${file}`)
    process.exit(2)
  }
}
if (/\.(cmd|bat|ps1)$/i.test(bunPath)) {
  console.error(`bun must be the real executable, not a shell shim: ${bunPath}`)
  process.exit(2)
}

const pluginRoot = path.resolve(ROOT)
const scratchRoot = path.join(pluginRoot, "runtime", "scratch")
fs.mkdirSync(scratchRoot, { recursive: true })
const tempRoot = fs.mkdtempSync(path.join(scratchRoot, "host-"))

function inside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)
}
if (!inside(scratchRoot, tempRoot)) throw new Error("scratch directory escaped runtime/scratch")

const home = path.join(tempRoot, "home")
const appData = path.join(tempRoot, "appdata")
const localAppData = path.join(tempRoot, "localappdata")
const configHome = path.join(tempRoot, "config")
const cacheHome = path.join(tempRoot, "cache")
const dataHome = path.join(tempRoot, "data")
const tmp = path.join(tempRoot, "tmp")
for (const dir of [home, appData, localAppData, configHome, cacheHome, dataHome, tmp]) {
  fs.mkdirSync(dir, { recursive: true })
}

const compatRoot = path.join(tempRoot, 'profile-module-fixture')
fs.mkdirSync(compatRoot, { recursive: true })
fs.writeFileSync(path.join(compatRoot, 'index.mjs'), `import { createPlugin } from ${JSON.stringify(new URL('../src/plugin.mjs', import.meta.url).href)}\nexport default (input, options = {}) => { const { uaFile, ...profileOptions } = options; return createPlugin(input, profileOptions) }\n`, 'utf8')

const authPath = path.join(tempRoot, "plugin-auth.json")
const modelsDevPath = path.join(tempRoot, "models-dev.json")
fs.writeFileSync(modelsDevPath, "{}\n", "utf8")

const baseURL = (port) => `http://127.0.0.1:${port}/v1`

const PLUGIN_OPTIONS = {
  profileFile: path.join(tempRoot, 'profile.json'),
  uaFile: path.join(tempRoot, 'ua-pro.json'),
  baseURL: undefined, // filled once the mock server is listening
  headers: {
    "x-smoke-header": "configured",
    "x-null-me": null,
  },
  parameters: {
    defaults: { top_p: 0.5 },
    overrides: { max_tokens: 2048 },
    remove: ["top_k"],
  },
  models: {
    [MODEL]: {
      name: "Claude Sonnet 4.5",
      limit: { context: 200000, output: 64000 },
      reasoning: true,
      tool_call: true,
      modalities: { input: ["text", "image"] },
    },
    "claude-haiku-4-5": {
      name: "Claude Haiku 4.5",
      limit: { context: 200000, output: 64000 },
    },
  },
  searches: true,
}

const MESSAGE_BODY = {
  model: MODEL,
  max_tokens: 8192,
  temperature: 0.9,
  top_k: 7,
  stream: true,
  system: [{ type: "text", text: "system prompt must survive" }],
  messages: [{ role: "user", content: "Hello from the smoke test" }],
  tools: [{
    name: "lookup",
    description: "look something up",
    input_schema: { type: "object", properties: { q: { type: "string" } } },
  }],
  metadata: { user_id: "smoke" },
}

const COUNT_TOKENS_BODY = {
  model: MODEL,
  max_tokens: 8192,
  temperature: 0.9,
  top_k: 7,
  system: [{ type: "text", text: "count tokens system prompt" }],
  messages: [{ role: "user", content: "Count these tokens" }],
  tools: [{
    name: "lookup",
    description: "look something up",
    input_schema: { type: "object", properties: { q: { type: "string" } } },
  }],
}

const SSE_PARTS = [
  'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_smoke","type":"message","role":"assistant","model":"claude-sonnet-4-5","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":7,"output_tokens":0}}}\n\n',
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello from mock"}}\n\n',
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}\n\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
]
const SSE_BODY = SSE_PARTS.join("")
const ERROR_BODY = JSON.stringify({
  type: "error",
  error: { type: "rate_limit_error", message: "smoke rate limit" },
})
const COUNT_TOKENS_BODY_RESPONSE = JSON.stringify({ input_tokens: 42 })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => resolve(Buffer.concat(chunks)))
    req.on("error", reject)
  })
}

async function startMockServer() {
  const state = { requests: [] }
  const server = http.createServer(async (req, res) => {
    try {
      const raw = await readRequestBody(req)
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      state.requests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        path: url.pathname,
        headers: req.headers,
        body: raw,
      })
      if (url.pathname === "/v1/messages/count_tokens" && req.method === "POST") {
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "x-mock": "count-tokens",
        })
        res.end(COUNT_TOKENS_BODY_RESPONSE)
        return
      }
      if (url.pathname === "/v1/messages" && req.method === "POST") {
        let body
        try { body = JSON.parse(raw.toString("utf8")) } catch { body = undefined }
        if (body?.model === "smoke-error") {
          res.writeHead(429, {
            "content-type": "application/json; charset=utf-8",
            "x-mock": "error",
          })
          res.end(ERROR_BODY)
          return
        }
        if (body?.stream === true) {
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-store",
            "x-mock": "stream",
          })
          res.flushHeaders?.()
          for (const part of SSE_PARTS) {
            res.write(part)
            await sleep(15)
          }
          res.end()
          return
        }
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "x-mock": "json",
        })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" })
      res.end("not found")
    } catch (error) {
      res.statusCode = 500
      res.end(String(error?.message ?? error))
    }
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("mock server has no TCP address")
  return { server, state, port: address.port }
}

function hostEnv() {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^(ANTHROPIC|CLAUDE|CODEX|OPENAI|MAGPIE|XDG)_/i.test(key)) delete env[key]
    if (/^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)$/i.test(key)) delete env[key]
    if (/^(NODE_OPTIONS|BUN_OPTIONS|NODE_V8_COVERAGE)$/i.test(key)) delete env[key]
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    XDG_CONFIG_HOME: configHome,
    XDG_CACHE_HOME: cacheHome,
    XDG_DATA_HOME: dataHome,
    TMP: tmp,
    TEMP: tmp,
    TMPDIR: tmp,
    NO_PROXY: "127.0.0.1,localhost,::1",
    BUN_INSTALL_CACHE_DIR: path.join(cacheHome, "bun-install"),
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: path.join(cacheHome, "bun-transpiler"),
  })
  return env
}

let child
let mock
let lines
let closed = false
let stderr = ""
const events = []
const errorLogs = []
const protocolErrors = []
const pending = new Map()
let seq = 0
let hostExit = null
let hardTimer

function recordStderr(chunk) {
  stderr += chunk
  if (stderr.length > 200_000) stderr = stderr.slice(-200_000)
}

function failAll(error) {
  for (const entry of pending.values()) {
    clearTimeout(entry.timer)
    entry.reject(error)
  }
  pending.clear()
}

function finish(entry, error, value) {
  clearTimeout(entry.timer)
  pending.delete(entry.id)
  if (error) entry.reject(error)
  else entry.resolve(value)
}

function arm(entry, label) {
  entry.timer = setTimeout(() => {
    pending.delete(entry.id)
    entry.reject(new Error(`${label} timed out after ${CALL_TIMEOUT_MS} ms`))
  }, CALL_TIMEOUT_MS)
}

function noteEvent(message) {
  events.push(message)
  if (message.event === "log" && message.level === "error") {
    errorLogs.push(String(message.message ?? ""))
  }
}

function onLine(line) {
  if (line.trim() === "") return
  let message
  try {
    message = JSON.parse(line)
  } catch (error) {
    protocolErrors.push(`non-JSON stdout line: ${line.slice(0, 200)}`)
    return
  }
  if (message.id !== undefined && message.id !== null) {
    const entry = pending.get(message.id)
    if (!entry) return
    if (entry.kind === "fetch") {
      if (message.event === "head") {
        entry.status = Number(message.status) || 0
        entry.headers = message.headers ?? {}
        return
      }
      if (message.event === "chunk") {
        if (typeof message.data !== "string") {
          finish(entry, new Error("fetch chunk has no base64 data"))
          return
        }
        entry.chunks.push(Buffer.from(message.data, "base64"))
        return
      }
      if (message.error) {
        finish(entry, new Error(String(message.error.message ?? message.error)))
        return
      }
      if (Object.hasOwn(message, "result")) {
        finish(entry, null, {
          status: entry.status,
          headers: entry.headers,
          body: Buffer.concat(entry.chunks),
          chunkCount: entry.chunks.length,
        })
        return
      }
      return
    }
    if (message.error) finish(entry, new Error(String(message.error.message ?? message.error)))
    else finish(entry, null, message.result ?? null)
    return
  }
  if (message.event) noteEvent(message)
}

function writeLine(value) {
  if (closed || !child?.stdin?.writable) return Promise.reject(new Error("host stdin is closed"))
  const line = `${JSON.stringify(value)}\n`
  if (child.stdin.write(line)) return Promise.resolve()
  return once(child.stdin, "drain").then(() => undefined)
}

function call(method, params = {}) {
  const id = ++seq
  return new Promise((resolve, reject) => {
    const entry = { id, kind: "call", resolve, reject, timer: null }
    pending.set(id, entry)
    arm(entry, `RPC ${method}`)
    writeLine({ id, method, params }).catch((error) => {
      if (pending.has(id)) finish(entry, error)
    })
  })
}

function fetchViaHost(params) {
  const id = ++seq
  return new Promise((resolve, reject) => {
    const entry = { id, kind: "fetch", status: 0, headers: {}, chunks: [], resolve, reject, timer: null }
    pending.set(id, entry)
    arm(entry, "RPC fetch")
    writeLine({ id, method: "fetch", params }).catch((error) => {
      if (pending.has(id)) finish(entry, error)
    })
  })
}

async function waitExit(ms) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return true
  return Promise.race([
    once(child, "exit").then(() => true, () => true),
    sleep(ms).then(() => false),
  ])
}

async function cleanup() {
  clearTimeout(hardTimer)
  failAll(new Error("smoke test ended"))
  if (child) {
    try { child.stdin?.end() } catch {}
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill() } catch {}
      if (!(await waitExit(5000))) {
        try { child.kill("SIGKILL") } catch {}
        await waitExit(3000)
      }
    }
    try { child.stdout?.destroy() } catch {}
    try { child.stderr?.destroy() } catch {}
  }
  if (lines) {
    try { lines.close() } catch {}
    lines = undefined
  }
  if (mock) {
    try { mock.server.closeAllConnections?.() } catch {}
    await new Promise((resolve) => {
      let done = false
      const finishClose = () => { if (!done) { done = true; resolve() } }
      try { mock.server.close(finishClose) } catch { finishClose() }
      setTimeout(finishClose, 3000)
    })
  }
  if (inside(scratchRoot, tempRoot)) {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch (error) {
      console.error(`WARN could not remove ${tempRoot}: ${error?.message ?? error}`)
      process.exitCode = 1
    }
  }
}

function pass(label) {
  console.log(`PASS ${label}`)
}

async function run() {
  mock = await startMockServer()
  const mockBase = baseURL(mock.port)
  PLUGIN_OPTIONS.baseURL = mockBase
  console.log(`host:   ${hostPath}`)
  console.log(`bun:    ${bunPath}`)
  console.log(`plugin: ${pluginRoot}`)
  console.log(`mock:   ${mockBase}`)

  child = spawn(bunPath, [hostPath], {
    cwd: tempRoot,
    env: hostEnv(),
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
  })
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", recordStderr)
  child.on("error", (error) => failAll(error))
  child.on("exit", (code, signal) => {
    closed = true
    hostExit = { code, signal }
    failAll(new Error(`host exited (code=${code}, signal=${signal})`))
  })
  lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
  lines.on("line", onLine)

  hardTimer = setTimeout(() => {
    failAll(new Error(`smoke test hard timeout after ${HARD_TIMEOUT_MS} ms`))
    try { child?.kill("SIGKILL") } catch {}
  }, HARD_TIMEOUT_MS)

  const init = await call("init", {
    authPath,
    modelsDevPath,
    directory: tempRoot,
    config: {},
    prefer: {},
    options: {},
    plugins: [{
      spec: PROVIDER,
      target: compatRoot,
      options: PLUGIN_OPTIONS,
    }],
  })
  const loaded = (init?.plugins ?? []).find((plugin) => plugin.spec === PROVIDER)
  assert.ok(loaded, "init did not report the plugin")
  assert.equal(loaded.error, undefined, `plugin failed to load: ${loaded.error}`)
  assert.deepEqual(loaded.provides, [PROVIDER], 'the internal fixture must not load the public entry')
  pass('internal profile fixture loaded separately from the UA PRO product entry')

  const before = await call("providers")
  const listed = (before ?? []).find((provider) => provider.id === PROVIDER)
  assert.ok(listed, "providers did not list claude-code-ua")
  assert.equal(listed.api, mockBase, "provider api is not the configured mock base URL")
  assert.equal(listed.searches, true, "searches option did not reach the provider")
  const modelIds = new Set((listed.models ?? []).map((model) => model.id))
  assert.ok(modelIds.has(MODEL), `configured model is missing from the provider (got ${[...modelIds].join(", ")})`)
  assert.ok(modelIds.has("claude-haiku-4-5"), "second configured model is missing")
  assert.deepEqual(listed.methods?.map((method) => method.type), ["api", "oauth", "oauth"], "API-key and optional configuration methods are missing")
  assert.equal(listed.signedIn, false, "provider should start signed out")
  pass("providers exposes options api/models/searches and the api-key method")

  const saved = await call("apiKey", {
    provider: PROVIDER,
    method: 0,
    key: VIRTUAL_KEY,
  })
  assert.equal(saved?.ok, true, `apiKey failed: ${JSON.stringify(saved)}`)
  const authFile = JSON.parse(fs.readFileSync(authPath, "utf8"))
  assert.deepEqual(authFile[PROVIDER], { type: "api", key: VIRTUAL_KEY })
  assert.ok(events.some((event) => event.event === "auth" && event.provider === PROVIDER), "host did not emit auth")
  pass("apiKey saved the virtual key into the isolated plugin-auth.json")

  const after = await call("providers")
  const signed = (after ?? []).find((provider) => provider.id === PROVIDER)
  assert.equal(signed?.signedIn, true, "provider is not signed in after apiKey")
  assert.equal(signed?.authType, "api", "authType is not api")

  const loadedOptions = await call("load", { provider: PROVIDER })
  assert.equal(loadedOptions?.baseURL, mockBase, "load did not return the configured baseURL")
  assert.equal(loadedOptions?.apiKey, VIRTUAL_KEY, "load did not return the virtual api key")
  assert.equal(loadedOptions?.fetch, true, "load did not report the plugin fetch")
  assert.deepEqual(loadedOptions?.headers, {}, "loader unexpectedly adds headers")
  pass("load returns baseURL/apiKey/headers/fetch from the plugin loader")

  const messageHeaders = {
    "content-type": "application/json",
    "user-agent": "client-ua-must-be-replaced/9.9",
    "x-api-key": "client-key-must-be-replaced",
    "x-smoke-client": "kept",
    "x-null-me": "remove-me",
    "x-magpie-work-dir": "must-not-reach-the-mock",
  }
  const messageResponse = await fetchViaHost({
    provider: PROVIDER,
    model: MODEL,
    npm: "@ai-sdk/anthropic",
    url: `${mockBase}/messages`,
    method: "POST",
    headers: messageHeaders,
    body: Buffer.from(JSON.stringify(MESSAGE_BODY), "utf8").toString("base64"),
    session: "smoke",
    window: 65536,
  })
  const messageRequest = mock.state.requests.at(-1)
  assert.ok(messageRequest, "mock server did not receive /v1/messages")
  assert.equal(messageRequest.method, "POST")
  assert.equal(messageRequest.path, "/v1/messages")
  for (const [name, value] of Object.entries(REQUESTED_HEADERS)) {
    assert.equal(messageRequest.headers[name], value, `preset header ${name} was not applied`)
  }
  assert.equal(messageRequest.headers["x-api-key"], VIRTUAL_KEY, "x-api-key was not replaced with the saved key")
  assert.equal(messageRequest.headers["x-app"], "cli", "x-app header is missing")
  assert.equal(messageRequest.headers["anthropic-version"], "2023-06-01", "anthropic-version header is missing")
  assert.equal(messageRequest.headers["x-smoke-header"], "configured", "configured header is missing")
  assert.equal(messageRequest.headers["x-smoke-client"], "kept", "unconfigured client header was dropped")
  assert.equal(messageRequest.headers["x-null-me"], undefined, "null configured header was not removed")
  assert.equal(messageRequest.headers["x-magpie-work-dir"], undefined, "x-magpie header reached the mock")
  assert.equal(messageRequest.headers.authorization, undefined, "authorization header reached the mock")

  const sentBody = JSON.parse(messageRequest.body.toString("utf8"))
  const expectedBody = { ...MESSAGE_BODY, max_tokens: 2048, top_p: 0.5 }
  delete expectedBody.top_k
  assert.deepEqual(sentBody, expectedBody, "parameters override/default/remove did not apply exactly")
  assert.equal(sentBody.stream, true, "stream was not preserved")
  assert.deepEqual(sentBody.tools, MESSAGE_BODY.tools, "tools were not preserved")
  assert.deepEqual(sentBody.system, MESSAGE_BODY.system, "system was not preserved")
  assert.deepEqual(sentBody.messages, MESSAGE_BODY.messages, "messages were not preserved")
  pass("/v1/messages overrides UA and max_tokens while preserving stream/tools/system/messages")

  assert.equal(messageResponse.status, 200, "stream response status changed")
  assert.match(String(messageResponse.headers["content-type"]), /^text\/event-stream/i)
  assert.equal(messageResponse.headers["x-mock"], "stream", "stream response header changed")
  assert.ok(messageResponse.body.equals(Buffer.from(SSE_BODY, "utf8")), "stream body was not relayed byte-for-byte")
  pass(`streaming SSE was relayed byte-for-byte (${messageResponse.chunkCount} chunk event(s))`)

  const countResponse = await fetchViaHost({
    provider: PROVIDER,
    model: MODEL,
    npm: "@ai-sdk/anthropic",
    url: `${mockBase}/messages/count_tokens`,
    method: "POST",
    headers: messageHeaders,
    body: Buffer.from(JSON.stringify(COUNT_TOKENS_BODY), "utf8").toString("base64"),
    session: "smoke",
    window: 65536,
  })
  const countRequest = mock.state.requests.at(-1)
  assert.ok(countRequest, "mock server did not receive /messages/count_tokens")
  assert.equal(countRequest.path, "/v1/messages/count_tokens")
  assert.equal(countRequest.headers["user-agent"], UA, "count_tokens did not get the UA override")
  assert.deepEqual(JSON.parse(countRequest.body.toString("utf8")), COUNT_TOKENS_BODY,
    "count_tokens body was modified even though parameter overrides are /messages-only")
  assert.equal(countResponse.status, 200)
  assert.equal(countResponse.body.toString("utf8"), COUNT_TOKENS_BODY_RESPONSE,
    "count_tokens response body changed")
  pass("/v1/messages/count_tokens keeps its body while still setting the UA")

  const errorBody = { ...MESSAGE_BODY, model: "smoke-error" }
  const errorResponse = await fetchViaHost({
    provider: PROVIDER,
    model: "smoke-error",
    npm: "@ai-sdk/anthropic",
    url: `${mockBase}/messages`,
    method: "POST",
    headers: messageHeaders,
    body: Buffer.from(JSON.stringify(errorBody), "utf8").toString("base64"),
    session: "smoke",
    window: 65536,
  })
  const errorRequest = mock.state.requests.at(-1)
  assert.equal(errorRequest.path, "/v1/messages")
  assert.equal(errorRequest.headers["user-agent"], UA, "error request lost the UA override")
  assert.equal(errorResponse.status, 429, "error status was not relayed")
  assert.match(String(errorResponse.headers["content-type"]), /^application\/json/i)
  assert.ok(errorResponse.body.equals(Buffer.from(ERROR_BODY, "utf8")), "error body was not relayed byte-for-byte")
  pass("a 429 response preserves status, content-type and body")

  assert.equal(protocolErrors.length, 0, `stdout protocol errors: ${protocolErrors.join("; ")}`)
  assert.equal(errorLogs.length, 0, `host/plugin error logs: ${errorLogs.join("; ")}`)
  assert.equal(hostExit, null, "host exited before the test finished")
  pass("host stdout stayed clean and the host stayed alive")
}

let exitCode = 0
try {
  await run()
  console.log("PASS all host smoke checks")
} catch (error) {
  exitCode = 1
  console.error(`FAIL ${error?.stack ?? error}`)
  if (stderr.trim()) console.error(`host stderr:\n${stderr.trim()}`)
  if (events.length) console.error(`host events:\n${events.map((event) => JSON.stringify(event)).join("\n")}`)
  if (protocolErrors.length) console.error(`protocol errors:\n${protocolErrors.join("\n")}`)
} finally {
  await cleanup()
  if (inside(scratchRoot, tempRoot) && fs.existsSync(tempRoot)) {
    console.error(`WARN scratch directory still exists: ${tempRoot}`)
    exitCode = 1
  }
  process.exitCode = exitCode
}