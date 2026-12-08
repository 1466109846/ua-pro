import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import { join } from "node:path"
import { test } from "./harness.mjs"
import { tempDir } from "./scratch.mjs"
import { createUAModelCatalog } from "../src/ua-model-catalog.mjs"

const time = Date.parse("2026-11-09T12:00:00.000Z")
const iso = new Date(time).toISOString()
const day = 24 * 60 * 60 * 1000
const maxBytes = 4 * 1024 * 1024
const scope = n => n.toString(16).padStart(64, "0")
const entry = (models = [{ id: "model-a", name: "Model A" }], checkedAt = iso) => ({ models, checkedAt, source: "host" })
const safeError = error => error.code === "ERR_UA_MODEL_CATALOG" && !/secret-value/.test(error.message)
const fixture = t => join(tempDir(t, "model-catalog"), "state.json")
const catalog = (state, options = {}) => createUAModelCatalog(state, { now: () => time, ...options })

function wrapHandle(handle, overrides) {
  return new Proxy(handle, {
    get(target, property) {
      if (property in overrides) return overrides[property]
      const value = Reflect.get(target, property, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

test("catalog persists only normalized models and metadata, isolated by scope", async t => {
  const state = fixture(t)
  const cache = catalog(state)
  assert.equal(cache.path, `${state}.models.json`)
  assert.equal(await cache.read(scope(1)), null)
  const saved = await cache.write(scope(1), {
    models: [
      { id: " model-a ", name: " Model A ", key: "secret-value" },
      { id: "model-a", name: "duplicate" },
      { id: "model-b", name: "" },
      { id: "model-c", name: "bad\nname" },
      { id: "", name: "invalid" },
      { id: "\tbad-id", name: "invalid" },
      { id: "bad\u0085id" },
      { id: "x".repeat(4097) },
      { id: "model-d", name: "x".repeat(4097) },
      null,
    ],
    source: "host",
    checkedAt: iso,
    key: "secret-value",
    connection: { url: "https://secret-value.invalid" },
  })
  assert.deepEqual(saved, entry([
    { id: "model-a", name: "Model A" },
    { id: "model-b", name: "model-b" },
    { id: "model-c", name: "model-c" },
    { id: "model-d", name: "model-d" },
  ]))
  assert.deepEqual(await catalog(state).read(scope(1)), saved)
  assert.equal(await cache.read(scope(2)), null)
  await cache.write(scope(2), { models: [{ id: "separate" }], source: "management" })
  assert.deepEqual(await cache.read(scope(1)), saved)
  assert.equal((await cache.read(scope(2))).source, "management")
  const text = await fs.readFile(cache.path, "utf8")
  assert.equal(text.includes("secret-value"), false)
  assert.deepEqual(Object.keys(JSON.parse(text)).sort(), ["entries", "schemaVersion"])
  assert.deepEqual(await fs.readdir(join(state, "..")), ["state.json.models.json"])
})

test("empty successful lists replace persisted results and expire after exactly 24 hours", async t => {
  const state = fixture(t)
  let clock = time
  const cache = catalog(state, { now: () => clock })
  await cache.write(scope(1), entry())
  await cache.write(scope(1), { models: [], source: "management", checkedAt: iso })
  assert.deepEqual(await cache.read(scope(1)), { models: [], source: "management", checkedAt: iso })
  clock += day - 1
  assert.notEqual(await cache.read(scope(1)), null)
  clock++
  assert.equal(await cache.read(scope(1)), null)
  assert.equal(await catalog(state, { now: () => time + day + 1 }).read(scope(1)), null)
})

test("timestamps normalize to ISO and invalid or absent timestamps use now", async t => {
  const cache = catalog(fixture(t))
  for (const checkedAt of [undefined, null, "invalid", Infinity, "2026-11-09T13:00:00+01:00", time, new Date(time)]) {
    const saved = await cache.write(scope(1), { models: [], source: "host", checkedAt })
    assert.equal(saved.checkedAt, iso)
  }
})

test("only absolute state paths, SHA256 scopes and valid entry input are accepted", async t => {
  assert.throws(() => catalog("relative.json"), safeError)
  const state = fixture(t)
  const cache = catalog(state)
  for (const invalid of ["secret-value", "A".repeat(64), "a".repeat(63), "a".repeat(65), "a".repeat(64) + "\n", null, {}, { key: "secret-value" }]) {
    await assert.rejects(cache.read(invalid), safeError)
    await assert.rejects(cache.write(invalid, entry()), safeError)
  }
  for (const invalid of [null, {}, { models: null, source: "host" }, { models: [], source: "secret-value" }]) {
    await assert.rejects(cache.write(scope(1), invalid), safeError)
  }
  assert.deepEqual(await fs.readdir(join(state, "..")), [])
})

test("model lists are deduplicated and capped at 2048 usable models", async t => {
  const cache = catalog(fixture(t))
  const models = Array.from({ length: 2050 }, (_, i) => ({ id: `model-${i}` }))
  models.unshift({ id: "" }, { id: "model-0" }, { id: "model-0" })
  const saved = await cache.write(scope(1), { models, source: "host" })
  assert.equal(saved.models.length, 2048)
  assert.equal(saved.models.at(-1).id, "model-2047")
  assert.deepEqual(await cache.read(scope(1)), saved)
})

test("the oldest scope is evicted above 128 entries", async t => {
  const cache = catalog(fixture(t))
  const entries = Object.fromEntries(Array.from({ length: 128 }, (_, i) => [scope(i), entry([], new Date(time - 128 + i).toISOString())]))
  await fs.writeFile(cache.path, JSON.stringify({ schemaVersion: 1, entries }))
  await cache.write(scope(128), entry())
  const stored = JSON.parse(await fs.readFile(cache.path, "utf8"))
  assert.equal(Object.keys(stored.entries).length, 128)
  assert.equal(await cache.read(scope(0)), null)
  assert.notEqual(await cache.read(scope(1)), null)
  assert.notEqual(await cache.read(scope(128)), null)
  await cache.write(scope(129), entry([], new Date(time - 200).toISOString()))
  assert.equal(await cache.read(scope(129)), null)
  assert.notEqual(await cache.read(scope(1)), null)
})

test("byte capacity evicts old entries and rejects a single oversized entry without replacing data", async t => {
  const cache = catalog(fixture(t))
  const models = Array.from({ length: 2048 }, (_, i) => ({ id: `model-${i}`, name: "m".repeat(512) }))
  for (let i = 0; i < 4; i++) {
    await cache.write(scope(i), { models, source: "host", checkedAt: new Date(time - 4 + i).toISOString() })
  }
  assert.ok((await fs.stat(cache.path)).size <= maxBytes)
  assert.equal(await cache.read(scope(0)), null)
  assert.notEqual(await cache.read(scope(3)), null)
  const original = await fs.readFile(cache.path)
  const oversized = Array.from({ length: 2048 }, (_, i) => ({ id: `${i}${"模".repeat(250)}`, name: "模".repeat(512) }))
  await assert.rejects(cache.write(scope(4), { models: oversized, source: "host" }), safeError)
  assert.deepEqual(await fs.readFile(cache.path), original)
})

const badDocuments = [
  ["malformed JSON", "{secret-value"],
  ["unsupported schema", JSON.stringify({ schemaVersion: 2, entries: {} })],
  ["unknown top-level fields", JSON.stringify({ schemaVersion: 1, entries: {}, key: "secret-value" })],
  ["invalid scope", JSON.stringify({ schemaVersion: 1, entries: { "secret-value": entry() } })],
  ["invalid timestamp", JSON.stringify({ schemaVersion: 1, entries: { [scope(1)]: entry([], "invalid") } })],
  ["unknown entry fields", JSON.stringify({ schemaVersion: 1, entries: { [scope(1)]: { ...entry(), key: "secret-value" } } })],
  ["invalid source", JSON.stringify({ schemaVersion: 1, entries: { [scope(1)]: { ...entry(), source: "secret-value" } } })],
  ["non-normalized model", JSON.stringify({ schemaVersion: 1, entries: { [scope(1)]: entry([{ id: " bad", name: "Bad" }]) } })],
  ["duplicate model IDs", JSON.stringify({ schemaVersion: 1, entries: { [scope(1)]: entry([{ id: "a", name: "A" }, { id: "a", name: "B" }]) } })],
  ["unknown model fields", JSON.stringify({ schemaVersion: 1, entries: { [scope(1)]: entry([{ id: "a", name: "A", key: "secret-value" }]) } })],
  ["too many entries", JSON.stringify({ schemaVersion: 1, entries: Object.fromEntries(Array.from({ length: 129 }, (_, i) => [scope(i), entry([])])) })],
  ["too many models", JSON.stringify({ schemaVersion: 1, entries: { [scope(1)]: entry(Array.from({ length: 2049 }, (_, i) => ({ id: `m${i}`, name: `m${i}` }))) } })],
  ["oversized file", " ".repeat(maxBytes + 1)],
]
for (const [label, text] of badDocuments) {
  test(`a cache with ${label} is rejected and never overwritten`, async t => {
    const cache = catalog(fixture(t))
    await fs.writeFile(cache.path, text)
    await assert.rejects(cache.read(scope(1)), safeError)
    await assert.rejects(cache.write(scope(1), entry()), safeError)
    assert.equal(await fs.readFile(cache.path, "utf8"), text)
  })
}

test("directories and symlinks are rejected without touching their targets", async t => {
  const state = fixture(t)
  const cache = catalog(state)
  const target = join(state, "..", "target")
  await fs.mkdir(target)
  await fs.writeFile(join(target, "sentinel"), "secret-value")
  await fs.mkdir(cache.path)
  await assert.rejects(cache.read(scope(1)), safeError)
  await assert.rejects(cache.write(scope(1), entry()), safeError)
  await fs.rmdir(cache.path)
  await fs.symlink(target, cache.path, process.platform === "win32" ? "junction" : "dir")
  await assert.rejects(cache.read(scope(1)), safeError)
  await assert.rejects(cache.write(scope(1), entry()), safeError)
  assert.equal((await fs.lstat(cache.path)).isSymbolicLink(), true)
  assert.equal(await fs.readFile(join(target, "sentinel"), "utf8"), "secret-value")
})

test("permission errors are safe failures and do not overwrite an existing cache", async t => {
  const state = fixture(t)
  const original = catalog(state)
  await original.write(scope(1), entry())
  const text = await fs.readFile(original.path)
  const cache = catalog(state, { io: { ...fs, lstat: async () => { throw Object.assign(new Error("secret-value"), { code: "EACCES" }) } } })
  await assert.rejects(cache.read(scope(1)), safeError)
  await assert.rejects(cache.write(scope(2), entry()), safeError)
  assert.deepEqual(await fs.readFile(original.path), text)
})

test("atomic writes request private modes, exclusive temporary creation and sync before rename", async t => {
  const state = join(tempDir(t, "model-catalog"), "private", "state.json")
  const events = []
  const cache = catalog(state, { io: {
    ...fs,
    async mkdir(path, options) { events.push(["mkdir", options.mode]); return fs.mkdir(path, options) },
    async open(path, flags, mode) {
      const handle = await fs.open(path, flags, mode)
      if (flags !== "wx") return handle
      assert.notEqual(path, `${state}.models.json`)
      events.push(["open", flags, mode])
      return wrapHandle(handle, { async sync() { events.push(["sync"]); return handle.sync() } })
    },
    async rename(from, to) { events.push(["rename"]); return fs.rename(from, to) },
  } })
  await cache.write(scope(1), entry())
  assert.deepEqual(events, [["mkdir", 0o700], ["open", "wx", 0o600], ["sync"], ["rename"]])
  assert.deepEqual(await fs.readdir(join(state, "..")), ["state.json.models.json"])
  if (process.platform !== "win32") {
    assert.equal((await fs.stat(cache.path)).mode & 0o777, 0o600)
    assert.equal((await fs.stat(join(state, ".."))).mode & 0o777, 0o700)
  }
})

for (const failure of ["sync", "rename"]) {
  test(`${failure} failures preserve old data and remove only this writer's temporary file`, async t => {
    const state = fixture(t)
    const original = catalog(state)
    await original.write(scope(1), entry())
    const before = await fs.readFile(original.path)
    const unrelated = `${original.path}.unrelated.tmp`
    await fs.writeFile(unrelated, "untouched")
    const fail = async () => { throw new Error("secret-value") }
    const cache = catalog(state, { io: {
      ...fs,
      async open(path, flags, mode) {
        const handle = await fs.open(path, flags, mode)
        return flags === "wx" && failure === "sync" ? wrapHandle(handle, { sync: fail }) : handle
      },
      rename: failure === "rename" ? fail : fs.rename,
    } })
    await assert.rejects(cache.write(scope(2), entry()), safeError)
    assert.deepEqual(await fs.readFile(original.path), before)
    assert.equal(await fs.readFile(unrelated, "utf8"), "untouched")
    assert.deepEqual((await fs.readdir(join(state, ".."))).sort(), ["state.json.models.json", "state.json.models.json.unrelated.tmp"])
    await original.write(scope(2), entry())
    assert.notEqual(await original.read(scope(2)), null)
  })
}

test("a cache replaced by invalid data before rename is not overwritten", async t => {
  const state = fixture(t)
  const cache = catalog(state, { io: {
    ...fs,
    async open(path, flags, mode) {
      const handle = await fs.open(path, flags, mode)
      return flags !== "wx" ? handle : wrapHandle(handle, {
        async sync() { await handle.sync(); await fs.writeFile(`${state}.models.json`, "{secret-value") },
      })
    },
  } })
  await assert.rejects(cache.write(scope(1), entry()), safeError)
  assert.equal(await fs.readFile(cache.path, "utf8"), "{secret-value")
  assert.deepEqual(await fs.readdir(join(state, "..")), ["state.json.models.json"])
})

test("bounded reads reject growth after lstat and close the opened handle", async t => {
  const state = fixture(t)
  const original = catalog(state)
  await original.write(scope(1), entry())
  let closed = 0
  let bytes = 0
  const cache = catalog(state, { io: {
    ...fs,
    async open(path, flags, mode) {
      const handle = await fs.open(path, flags, mode)
      return wrapHandle(handle, {
        async read(buffer, offset, length) { bytes += length; buffer.fill(32, offset, offset + length); return { bytesRead: length, buffer } },
        async close() { closed++; return handle.close() },
      })
    },
  } })
  await assert.rejects(cache.read(scope(1)), safeError)
  assert.ok(bytes <= maxBytes + 1)
  assert.equal(closed, 1)
})

test("separate instances serialize concurrent writes to the same path, including Windows case variants", async t => {
  const state = fixture(t)
  const variants = [state, process.platform === "win32" ? state.toUpperCase() : state]
  await Promise.all(Array.from({ length: 24 }, (_, i) => catalog(variants[i % 2]).write(scope(i), entry([{ id: `m${i}`, name: `m${i}` }]))))
  const cache = catalog(state)
  for (let i = 0; i < 24; i++) assert.equal((await cache.read(scope(i))).models[0].id, `m${i}`)
  const files = await fs.readdir(join(state, ".."))
  assert.deepEqual(process.platform === "win32" ? files.map(file => file.toLowerCase()) : files, ["state.json.models.json"])
})
