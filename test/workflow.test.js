import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { compileRun, helpers } from "../src/runtime.js"
import { digest, parseWorkflow, workflowFiles } from "../src/source.js"
import plugin, { checkVersion } from "../src/index.js"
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

test("names the missing codemode_agents flag instead of failing at the first agent call", async () => {
  const code = compileRun(parseWorkflow(`${header}return args`), { id: "test", token: "token" }, { concurrency: 1, maximumCalls: 2 })
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
  await assert.rejects(new AsyncFunction("agent", "tools", code)(undefined, {}), /codemode_agents/)
})

test("rejects unsupported OpenCode versions and skips non-release builds", (t) => {
  const warn = t.mock.method(console, "warn", () => {})
  for (const version of ["2.4.6", "2.5.1", "2.5.9", "", "0.0.0", "2.6.0-dev"]) checkVersion(version)
  assert.equal(warn.mock.callCount(), 0)
  checkVersion("2.6.0")
  assert.equal(warn.mock.callCount(), 1)
  for (const version of ["2.4.5", "2.3.9", "3.0.0", "1.9.9"]) assert.throws(() => checkVersion(version), /2\.4\.6 through 2\.x/)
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

test("a run left active by an earlier process does not block new launches, but a live run does", async () => {
  const store = new Map()
  const hooks = {}
  let handlers
  const noop = async () => {}
  const ctx = {
    app: { version: "" },
    options: {},
    location: { project: { id: "p", directory: tmpdir() }, directory: tmpdir() },
    storage: {
      get: async (key) => store.get(key),
      set: async (key, value) => void store.set(key, value),
      scan: async ({ prefix }) => ({
        entries: [...store].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
      }),
    },
    rpc: {
      register: async (_, methods) => {
        handlers = methods
        return { events: { emit: noop } }
      },
    },
    session: { context: async () => [], get: async () => ({ model: "m", permissions: [] }) },
    tool: { transform: noop, hook: async (name, fn) => void (hooks[name] = fn) },
    permission: { assert: noop },
    agent: { transform: noop },
    skill: { transform: noop },
    command: { transform: noop },
  }
  await plugin.setup(ctx)
  const launch = (id) =>
    hooks["execute.before"]({
      tool: "workflow_run",
      info: {},
      agent: "build",
      sessionID: "s",
      messageID: `m${id}`,
      id: `c${id}`,
      input: { script: `${header}return args` },
    })
  await launch(1)
  const [key, first] = [...store].find(([, run]) => run.status === "running")
  // Simulate a crash: the stored run is still active but no live process owns it.
  store.delete(key)
  store.set(key.replace(first.id, "00000000-0000-0000-0000-000000000000"), { ...first, id: "00000000-0000-0000-0000-000000000000" })
  assert.deepEqual((await handlers.list({ sessionID: "s", activeOnly: true })).runs, [])
  await launch(2)
  await assert.rejects(launch(3), /Stop or finish the active workflow/)
})
