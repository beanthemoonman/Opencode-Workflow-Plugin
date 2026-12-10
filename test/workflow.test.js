import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { compileRun, helpers } from "../src/runtime.js"
import { digest, parseWorkflow, workflowFiles } from "../src/source.js"
import plugin from "../src/index.js"
import tui from "../src/tui.js"

const header = 'export const meta = { name: "demo", description: "Demo", replayable: true }\n'

test("imports both plugin entry points and only accepts literal metadata and replayable JS", () => {
  assert.equal(plugin.id, tui.id)
  const source = `${header}return args`
  const workflow = parseWorkflow(source)
  assert.equal(workflow.sha256, digest(source))
  assert.equal(workflow.body.split("\n")[1], "return args")
  assert.throws(() => parseWorkflow(header.replace('"Demo"', "call()")), /literals/)
  assert.throws(() => parseWorkflow(`${header}return globalThis.fetch('https://example.com')`), /external data/)
  assert.throws(() => parseWorkflow(`${header}return import('node:fs')`), /external data/)
})

test("saves the exact revision and refuses traversal and overwrite", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "workflow-files-"))
  try {
    const files = workflowFiles(root)
    const source = `${header}return args`
    await files.save(parseWorkflow(source))
    assert.deepEqual(await files.list(), ["demo"])
    assert.equal((await files.load(".opencode/workflows/demo.js")).source, source)
    await assert.rejects(files.load("../demo"), /workflow name/)
    await assert.rejects(files.save(parseWorkflow(source)), { code: "EEXIST" })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("injects JSON arguments as data and preserves the exact source body", async () => {
  const workflow = parseWorkflow(`${header}return args`)
  const args = { text: '"\\\n); throw Error("unexpected")' }
  const code = compileRun(workflow, { id: "test", token: "token", args }, { concurrency: 1, maximumCalls: 2 })
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
  assert.deepEqual(await new AsyncFunction("agent", "tools", code)(() => assert.fail("unexpected call"), {}), args)
})

test("pipelines stream stages independently and retain failure slots", async () => {
  const slow = Promise.withResolvers()
  const fastVerified = Promise.withResolvers()
  const api = helpers(
    async (prompt) => prompt,
    async () => ({ hit: false }),
    { concurrency: 2, maximumCalls: 10 },
  )
  const pipeline = api.pipeline(
    ["slow", "fast", "failure"],
    async (item) => {
      if (item === "slow") await slow.promise
      if (item === "failure") throw new Error("failure")
      return item
    },
    async (item) => {
      if (item === "fast") fastVerified.resolve()
      return `verified ${item}`
    },
  )
  await fastVerified.promise
  slow.resolve()
  assert.deepEqual(await pipeline, ["verified slow", "verified fast", null])
})

test("reuses the successful prefix and serializes replay lookups with parallel agents", async () => {
  const decisions = []
  const invoked = []
  const api = helpers(
    async (prompt) => {
      invoked.push(prompt)
      return prompt
    },
    async (event) => {
      if (event.action !== "start") return { hit: false }
      decisions.push(event.replay)
      return event.index === 0 ? { hit: true, value: "cached" } : { hit: false }
    },
    { concurrency: 1, maximumCalls: 3, resume: true, readOnly: true },
  )
  assert.deepEqual(await api.parallel(["A", "B", "C"].map((prompt) => () => api.agent(prompt))), ["cached", "B", "C"])
  assert.deepEqual(decisions, [true, true, false])
  assert.deepEqual(invoked, ["B", "C"])
  await assert.rejects(api.agent("D"), /call limit/)
})
