import assert from "node:assert/strict"
import { existsSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import { test } from "./harness.mjs"
import { fileURLToPath } from "node:url"
import { tempDir } from "./scratch.mjs"

const scratch = fileURLToPath(new URL("../runtime/scratch/", import.meta.url))

test("test fixtures stay inside runtime/scratch and register automatic cleanup", (t) => {
  const cleanups = []
  const dir = tempDir({ after(fn) { cleanups.push(fn); t.after(fn) } }, "fixture")
  assert.ok(!relative(scratch, dir).startsWith(".."))
  writeFileSync(join(dir, "fixture.txt"), "test-only")
  assert.ok(existsSync(join(dir, "fixture.txt")))
  assert.equal(cleanups.length, 1)
  cleanups[0]()
  assert.equal(existsSync(dir), false)
})

test("scratch prefixes cannot escape their directory", (t) => {
  assert.throws(() => tempDir(t, "../outside"), /Invalid scratch prefix/)
})
