import assert from "node:assert/strict"
import { test } from "./harness.mjs"
import { applyParameters, compileParameters } from "../lib/parameters.mjs"

const original = () => ({
  model: "claude-sonnet-4-5",
  max_tokens: 8192,
  stream: true,
  system: [{ type: "text", text: "Keep my instructions", cache_control: { type: "ephemeral" } }],
  messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
  tools: [{ name: "read", description: "Read a file", input_schema: { type: "object" } }],
  tool_choice: { type: "auto" },
  metadata: { user_id: "user-owned-id" },
})

const apply = (body, options) => applyParameters(body, compileParameters(options))

test("empty parameters leave the original object and all client data untouched", () => {
  const body = original()
  assert.equal(apply(body, {}), body)
})

test("defaults fill missing fields but preserve zero, false, null and nested user values", () => {
  const body = { ...original(), temperature: 0, metadata: { user_id: null, debug: false } }
  const result = apply(body, { defaults: { max_tokens: 4096, temperature: 0.5, metadata: { user_id: "fallback", debug: true, tag: "added" } } })
  assert.equal(result.max_tokens, 8192)
  assert.equal(result.temperature, 0)
  assert.deepEqual(result.metadata, { user_id: null, debug: false, tag: "added" })
  assert.deepEqual(body.metadata, { user_id: null, debug: false })
})

test("explicit overrides win, deep-merge objects, replace arrays and keep unknown client fields", () => {
  const body = { ...original(), stop_sequences: ["before"], output_config: { format: { type: "json_schema", schema: {} }, effort: "low" }, future_vendor_field: { keep: true } }
  const result = apply(body, { defaults: { temperature: 0.3 }, overrides: { max_tokens: 4096, temperature: 0, stop_sequences: ["after"], output_config: { effort: "high" } } })
  assert.equal(result.max_tokens, 4096)
  assert.equal(result.temperature, 0)
  assert.deepEqual(result.stop_sequences, ["after"])
  assert.deepEqual(result.output_config, { format: body.output_config.format, effort: "high" })
  for (const key of ["model", "messages", "system", "tools", "tool_choice", "stream", "metadata", "future_vendor_field"]) assert.deepEqual(result[key], body[key])
  assert.equal(body.max_tokens, 8192)
  assert.equal(body.output_config.effort, "low")
})

test("remove runs last and targets exact object paths, not wildcard matches", () => {
  const body = { ...original(), temperature: 0.7, metadata: { user_id: "own", tag: "remove", nested: { keep: true } } }
  const result = apply(body, { overrides: { temperature: 0.5, metadata: { tag: "also-remove" } }, remove: ["temperature", "metadata.tag", "metadata.missing", "missing.child"] })
  assert.ok(!Object.hasOwn(result, "temperature"))
  assert.deepEqual(result.metadata, { user_id: "own", nested: { keep: true } })
  assert.equal(body.temperature, 0.7)
})

test("configured null means literal null, not deletion", () => {
  assert.equal(apply(original(), { overrides: { metadata: null } }).metadata, null)
})

test("changing thinking type replaces the tagged object instead of retaining an old budget", () => {
  const body = { ...original(), thinking: { type: "enabled", budget_tokens: 2048 } }
  const result = apply(body, { overrides: { thinking: { type: "adaptive" } } })
  assert.deepEqual(result.thinking, { type: "adaptive" })
  const disabled = apply(body, { overrides: { thinking: { type: "disabled" } } })
  assert.deepEqual(disabled.thinking, { type: "disabled" })
})

test("thinking with the same type can override a budget independently", () => {
  const body = { ...original(), thinking: { type: "enabled", budget_tokens: 2048 } }
  assert.deepEqual(apply(body, { overrides: { thinking: { budget_tokens: 4096 } } }).thinking, { type: "enabled", budget_tokens: 4096 })
})

test("body edits reject non-object requests", () => {
  for (const body of [null, [], "text", 4]) assert.throws(() => apply(body, { overrides: { max_tokens: 4096 } }), /object/)
})

test("max_tokens remains a nonnegative integer and preserves zero for cache prewarming", () => {
  for (const value of [-1, 1.5, null, "4096", Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => apply(original(), { overrides: { max_tokens: value } }), /max_tokens/)
  }
  assert.throws(() => apply(original(), { remove: ["max_tokens"] }), /max_tokens/)
  assert.equal(apply(original(), { overrides: { max_tokens: 1 } }).max_tokens, 1)
  assert.equal(apply({ ...original(), max_tokens: 0 }, { defaults: { max_tokens: 4096 } }).max_tokens, 0)
})

test("manual thinking validates budget shape without blocking the interleaved budget exception", () => {
  for (const budget of [0, 1023, 2048.5, "2048"]) {
    assert.throws(() => apply(original(), { overrides: { thinking: { type: "enabled", budget_tokens: budget } } }), /budget_tokens/)
  }
  for (const budget of [1024, 8191, 8192, 16000]) {
    assert.equal(apply(original(), { overrides: { thinking: { type: "enabled", budget_tokens: budget } } }).thinking.budget_tokens, budget)
  }
  assert.throws(() => apply(original(), { overrides: { thinking: { type: "enabled" } } }), /budget_tokens/)
})

test("known non-manual thinking modes cannot carry a manual budget", () => {
  for (const type of ["adaptive", "disabled", "between_tools"]) {
    assert.throws(() => apply(original(), { overrides: { thinking: { type, budget_tokens: 2048 } } }), /budget_tokens/)
    assert.equal(apply(original(), { overrides: { thinking: { type } } }).thinking.type, type)
  }
})

test("future thinking modes survive unrelated edits; malformed thinking still fails clearly", () => {
  const body = { ...original(), thinking: { type: "future-mode", setting: true } }
  assert.deepEqual(apply(body, { overrides: { max_tokens: 4096 } }).thinking, body.thinking)
  for (const thinking of [null, [], {}, { type: "" }, { type: 7 }]) {
    assert.throws(() => apply(original(), { overrides: { thinking } }), /thinking.type/)
  }
})

test("model-specific thinking combinations remain the upstream's decision, not a silent repair", () => {
  const parameters = { overrides: { thinking: { type: "enabled", budget_tokens: 2048 } } }
  assert.equal(apply({ ...original(), temperature: 0.5 }, parameters).temperature, 0.5)
  for (const choice of [{ type: "any" }, { type: "tool", name: "read" }]) {
    assert.deepEqual(apply({ ...original(), tool_choice: choice }, parameters).tool_choice, choice)
  }
  assert.equal(apply({ ...original(), temperature: 1 }, parameters).temperature, 1)
})

test("sampling numbers are bounded without treating zero as missing", () => {
  for (const key of ["temperature", "top_p"]) {
    for (const value of [-0.1, 1.1, "0.5", null]) assert.throws(() => apply(original(), { overrides: { [key]: value } }), new RegExp(key))
    for (const value of [0, 1]) assert.equal(apply(original(), { overrides: { [key]: value } })[key], value)
  }
  for (const value of [-1, 0.5, "2"]) assert.throws(() => apply(original(), { overrides: { top_k: value } }), /top_k/)
  assert.equal(apply(original(), { overrides: { top_k: 0 } }).top_k, 0)
})

test("routing, messages, stream and client tools cannot be rewritten by parameter options", () => {
  for (const key of ["model", "messages", "stream", "tools", "tool_choice"]) {
    for (const section of ["defaults", "overrides"]) assert.throws(() => compileParameters({ [section]: { [key]: null } }), /protected/)
    assert.throws(() => compileParameters({ remove: [`${key}.anything`] }), /protected/)
  }
})

test("Codex and Responses fields are not accepted as Messages overrides", () => {
  for (const key of ["store", "include", "instructions", "input", "reasoning", "max_output_tokens", "parallel_tool_calls", "prompt_cache_key", "response_format", "stream_options"]) {
    assert.throws(() => compileParameters({ overrides: { [key]: false } }), /Messages/)
  }
  assert.doesNotThrow(() => compileParameters({ remove: ["store", "include"] }))
})

test("malformed configuration fails clearly instead of silently disabling overrides", () => {
  for (const value of [null, [], "x", 1]) assert.throws(() => compileParameters(value), /parameters/)
  for (const section of ["defaults", "overrides"]) {
    for (const value of [null, [], "x"]) assert.throws(() => compileParameters({ [section]: value }), new RegExp(section))
  }
  for (const remove of ["temperature", [null], [""], ["metadata..tag"], ["metadata.0"]]) assert.throws(() => compileParameters({ remove }), /remove/)
  assert.throws(() => compileParameters({ override: { max_tokens: 100 } }), /Unknown/)
})

test("prototype-polluting option paths and cyclic/non-JSON values are rejected", () => {
  for (const key of ["__proto__", "constructor", "prototype"]) {
    assert.throws(() => compileParameters(JSON.parse(`{"overrides":{"metadata":{"${key}":{"polluted":true}}}}`)), /Unsafe/)
    assert.throws(() => compileParameters({ remove: [`metadata.${key}.polluted`] }), /Unsafe/)
  }
  const cyclic = {}; cyclic.self = cyclic
  for (const value of [cyclic, { x: undefined }, { x: () => {} }, { x: Infinity }, { x: 1n }]) {
    assert.throws(() => compileParameters({ overrides: { metadata: value } }), /JSON|depth|cyclic/)
  }
  assert.equal({}.polluted, undefined)
})

test("compiled settings and concurrent results do not share writable request data", () => {
  const options = { overrides: { metadata: { nested: { tag: "new" } } } }
  const parameters = compileParameters(options)
  options.overrides.metadata.nested.tag = "outside"
  const a = applyParameters(original(), parameters)
  a.metadata.nested.tag = "changed"
  const b = applyParameters(original(), parameters)
  assert.equal(b.metadata.nested.tag, "new")
})
