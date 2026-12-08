import { createServer } from 'node:http'
import { mkdir } from 'node:fs/promises'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createProfileStore } from '../src/store.mjs'
import { createAccountManager } from '../src/accounts.mjs'
import { createUAStore } from '../src/ua-store.mjs'
import { createUAService } from '../src/ua-service.mjs'
import { startSetupServer } from '../src/setup-server.mjs'

const scratch = fileURLToPath(new URL('../runtime/scratch/', import.meta.url))
const root = resolve(process.argv[2] ?? '')
const rel = relative(scratch, root)
if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('A new fixture folder inside runtime/scratch is required')
await mkdir(root, { recursive: true })
const calls = []
let flakyModelCalls = 0
const upstream = createServer(async (request, response) => {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString('utf8')
  if (request.url === '/__fixture/calls') { response.setHeader('content-type', 'application/json'); return response.end(JSON.stringify(calls)) }
  calls.push({ method: request.method, path: request.url, headers: request.headers, body: raw })
  response.setHeader('content-type', 'application/json')
  if (request.url === '/slow/v1/models') {
    const timer = setTimeout(() => response.end(JSON.stringify({ data: [{ id: 'stale-model' }] })), 500)
    response.on('close', () => clearTimeout(timer))
    return
  }
  if (request.url === '/flaky/v1/models') {
    if (++flakyModelCalls > 1) return request.socket.destroy()
    return response.end(JSON.stringify({ data: [{ id: 'gpt-cached-model' }, { id: 'claude-cached-model' }] }))
  }
  if (request.url === '/empty/v1/models') return response.end('{"data":[]}')
  if (request.url === '/auto/v1/models') return response.end(JSON.stringify({ data: [{ id: 'gpt-auto-fixture' }, { id: 'claude-auto-fixture' }] }))
  if (request.url === '/v1/models') {
    if (request.headers['x-api-key'] === 'bad-fixture-key') { response.statusCode = 401; return response.end('{"error":"fixture key rejected"}') }
    return response.end(JSON.stringify({ data: [{ id: 'claude-fixture' }, { id: 'gpt-fixture' }, { id: 'chat-fixture' }, { id: 'gemini-fixture' }] }))
  }
  let body
  try { body = JSON.parse(raw) } catch { body = {} }
  if (request.url === '/v1/messages' || request.url === '/missing/fixed/v1/messages') {
    if (body.model === 'gpt-6-astra-cc-format' && !body.prompt_cache_key) {
      response.statusCode = 400
      return response.end('{"error":{"message":"prompt_cache_key is required"}}')
    }
    if (body.stream) {
      response.setHeader('content-type', 'text/event-stream')
      return response.end('event: message_start\ndata: {"type":"message_start","message":{"id":"fixture","usage":{"input_tokens":1}}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n')
    }
    return response.end(JSON.stringify({ id: 'fixture', type: 'message', content: [{ type: 'text', text: 'OK' }], usage: { input_tokens: 1, output_tokens: 1 } }))
  }
  if (request.url === '/v1/responses') return response.end(JSON.stringify({ id: 'fixture', output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }], usage: { input_tokens: 1, output_tokens: 1 } }))
  if (request.url === '/v1/chat/completions') return response.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }))
  if (request.url?.startsWith('/v1beta/models/')) return response.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'OK' }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } }))
  response.statusCode = 404
  response.end('{}')
})
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${upstream.address().port}`
const legacyStore = createProfileStore(join(root, 'profile.json'))
const store = createUAStore(join(root, 'ua-pro.json'))
const accountManager = createAccountManager({ path: join(root, 'accounts.json') })
const uaService = createUAService({ store, legacyStore, accountManager })
const session = await startSetupServer({ store: legacyStore, accountManager, uaService, proDefault: true, finishOnSave: false, timeoutMs: 240000, shutdownDelayMs: 0, saveRecoveryGraceMs: 0 })
console.log(JSON.stringify({ url: session.url, baseURL: base, path: store.path }))
let closing
const close = () => closing ??= (async () => { await session.close(); upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)) })()
process.once('SIGTERM', () => { void close() })
process.once('SIGINT', () => { void close() })
await session.finished
await close()
