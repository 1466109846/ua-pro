import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
const scratch = join(root, "runtime", "scratch")
mkdirSync(scratch, { recursive: true })
const home = mkdtempSync(join(scratch, "test-"))
const env = { ...process.env }
for (const key of Object.keys(env)) {
  if (/^(ANTHROPIC|CLAUDE|CODEX|OPENAI|MAGPIE|XDG)_/i.test(key) || /^(NODE_OPTIONS|BUN_OPTIONS|NODE_V8_COVERAGE)$/i.test(key)) delete env[key]
}
Object.assign(env, {
  HOME: home,
  USERPROFILE: home,
  APPDATA: join(home, "appdata"),
  LOCALAPPDATA: join(home, "localappdata"),
  XDG_CONFIG_HOME: join(home, ".config"),
  XDG_CACHE_HOME: join(home, ".cache"),
  XDG_DATA_HOME: join(home, ".local", "share"),
  TMP: join(home, "tmp"),
  TEMP: join(home, "tmp"),
  TMPDIR: join(home, "tmp"),
  PLUGIN_TEST_SCRATCH: home,
  MAGPIE_CLAUDE_PROFILE_FILE: join(home, 'profile.json'),
  UA_PRO_FILE: join(home, 'ua-pro.json'),
  BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(home, 'bun-cache'),
})
mkdirSync(env.TMPDIR, { recursive: true })

const bun = process.argv.includes("--bun")
const files = readdirSync(join(root, "tests"))
  .filter((file) => file.endsWith(".test.mjs"))
  .filter((file) => !bun || ["parameters.test.mjs", "plugin.test.mjs", "ua-draft-models.test.mjs", "ua-model-catalog.test.mjs", "ua-model-parity.test.mjs", "ua-proxy-context.test.mjs", "ua-test-model-selection.test.mjs", "ua-test-picker.test.mjs", "ua-test-plan.test.mjs", "ua-test-plan-integration.test.mjs", "ua-test-workflow.test.mjs", "ua-claude-session.test.mjs", "ua-model-route.test.mjs", "account-usage-contract.test.mjs", "ua-key-usage.test.mjs", "ua-usage-binding.test.mjs", "ua-usage-native-scope.test.mjs", "ua-checkin-ui.test.mjs", "anyrouter-signin.test.mjs", "anyrouter-balance.test.mjs", "anyrouter-checkin-recovery.test.mjs", "anyrouter-pat-checkin.test.mjs", "checkin-waf-and-password.test.mjs", "account-password-save.test.mjs", "account-password-backend.test.mjs", "account-proxy.test.mjs", "account-proxy-ui.test.mjs", "agentrouter-checkin.test.mjs", "ua-agentrouter-site-scope.test.mjs", "ua-checkin-unknown-state.test.mjs", "ua-product.test.mjs", "ua-provider-exports.test.mjs", "ua-product-entry-ui.test.mjs", "ua-balance-regression.test.mjs", "ua-account-credential-regression.test.mjs", "ua-balance-page-ui.test.mjs", "ua-management-navigation.test.mjs", "ua-connection-account-create.test.mjs", "ua-connection-account-ui.test.mjs", "ua-independent-lifecycle.test.mjs", "ua-native-template-auth.test.mjs", "ua-native-template-runtime.test.mjs", "ua-host-account-lifecycle.test.mjs", "ua-host-account-ui.test.mjs", "ua-host-management-binding.test.mjs", "ua-host-stale-account.test.mjs", "ua-host-storage.test.mjs", "ua-host-connection-sync.test.mjs", "ua-host-native-stale.test.mjs", "ua-host-status-ui.test.mjs", "ua-messages-prompt-cache.test.mjs", "ua-prompt-cache-ui.test.mjs", "sub2api-checkin.test.mjs", "sub2api-balance.test.mjs", "sub2api-accounts.test.mjs", "sub2api-ui.test.mjs"].includes(file))
  .sort()
  .map((file) => join(root, "tests", file))
const coverage = process.argv.includes("--coverage")
const args = bun ? ["test"] : ["--test", "--test-concurrency=4"]
if (coverage) {
  if (bun) args.push("--coverage")
  else args.push(
    "--experimental-test-coverage",
    "--test-coverage-lines=80",
    "--test-coverage-branches=80",
    "--test-coverage-functions=80",
    "--test-coverage-include=index.mjs",
    "--test-coverage-include=lib/*.mjs",
    "--test-coverage-include=src/*.mjs",
  )
}
try {
  if (!files.length) throw new Error("No test files found")
  const executable = bun ? process.env.BUN_BINARY || (process.versions.bun ? process.execPath : "bun") : process.execPath
  if (bun) console.log("Bun: provider, parameter, model catalog and proxy-context tests. Run npm test for the Node HTTP/artifact suite, and host smoke scripts for real Bun host HTTP.")
  // Older Bun versions bind a shared test import to the first file; isolate files.
  for (const group of bun ? files.map((file) => [file]) : [files]) {
    const result = spawnSync(executable, [...args, ...group], {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: 60000,
      maxBuffer: 16 * 1024 * 1024,
    })
    if (result.stdout) process.stdout.write(result.stdout)
    if (result.stderr) process.stderr.write(result.stderr)
    if (result.error) throw result.error
    if (bun && !/\b[1-9][0-9]* pass\b/.test(result.stderr + result.stdout)) throw new Error("Bun did not execute any passing tests")
    if (result.status !== 0) { process.exitCode = result.status ?? 1; break }
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
