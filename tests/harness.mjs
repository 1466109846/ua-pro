const bun = Boolean(process.versions.bun)
const runner = bun ? await import("bun:test") : await import("node:test")

export const test = bun ? (name, optionsOrRun, run) => {
  const options = typeof optionsOrRun === "function" ? {} : optionsOrRun
  const callback = run ?? optionsOrRun
  return runner.test(name, async () => {
    const cleanups = []
    try {
      await callback({ after(fn) { cleanups.push(fn) } })
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup()
    }
  }, options.timeout ?? 10000)
} : runner.test
