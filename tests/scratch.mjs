import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { isAbsolute, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../runtime/scratch/", import.meta.url))

export function tempDir(t, prefix = "fixture") {
  const parent = process.env.PLUGIN_TEST_SCRATCH || root
  const rel = relative(resolve(root), resolve(parent))
  if (rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(rel)) {
    throw new Error("Test scratch must be inside runtime/scratch")
  }
  if (!/^[a-z0-9-]+$/i.test(prefix)) throw new Error("Invalid scratch prefix")
  mkdirSync(parent, { recursive: true })
  const dir = mkdtempSync(join(parent, `${prefix}-`))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
