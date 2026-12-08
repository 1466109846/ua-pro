import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// Reference tests use mkdtemp; route their parent into this project's scratch.
export function tmpdir() {
  const path = fileURLToPath(new URL('../runtime/scratch/', import.meta.url))
  mkdirSync(path, { recursive: true })
  return path
}
