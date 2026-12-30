import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { compileRun, helpers } from "../src/runtime.js"
import { digest, parseWorkflow, workflowFiles } from "../src/source.js"
import plugin, { checkVersion, setup } from "../src/index.js"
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

test("rejects replayable scripts that reach Code Mode files or the Function constructor", () => {
  // Code Mode's require("bun") exposes file and write; OpenCode 2.5.1 ran this replayable script and wrote the file.
  assert.throws(() => parseWorkflow(`${header}await require("bun").write("out.txt", "x")`), /agent\(\): require/)
  assert.throws(() => parseWorkflow(`${header}return agent.constructor("return globalThis")()`), /agent\(\): constructor/)
  assert.throws(() => parseWorkflow(`${header}return [].constructor.constructor("return 1")()`), /agent\(\): constructor/)
  assert.throws(
    () => parseWorkflow(`${header}const constructor = 1\nreturn agent.constructor("return 1")()`),
    /agent\(\): constructor/,
  )
})

test("allows excluded names as property names and top-level bindings in replayable scripts", () => {
  for (const body of [
    "return args.path",
    'await agent("x", { schema: { type: "object", properties: { path: { type: "string" } } } })',
    "const search = args.query\nreturn search",
    "const { path, tools: [first] = [] } = args\nreturn [path, first]",
    "function fetch() {}\nreturn { search: fetch() }.search",
  ]) {
    assert.doesNotThrow(() => parseWorkflow(`${header}${body}`), body)
  }
  for (const [body, name] of [
    ["return { path }", "path"],
    ['return args[tools.read("x")]', "tools"],
    ["return args.query.map(search)", "search"],
    ["{ const tools = 1 }\nreturn tools.read()", "tools"],
    ["function run(fetch) { return fetch }\nreturn fetch('https://example.com')", "fetch"],
  ]) {
    assert.throws(() => parseWorkflow(`${header}${body}`), new RegExp(`agent\\(\\): ${name}\\.`), body)
  }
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
  for (const version of ["2.4.6", "2.5.1", "2.6.4", "2.6.9", "2.7.0", "2.7.9", "", "0.0.0", "2.6.0-dev"]) checkVersion(version)
  assert.equal(warn.mock.callCount(), 0)
  checkVersion("2.8.0")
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

test("replays an unchanged pipeline whose second stage started in completion order", async () => {
  const store = new Map()
  const scans = []
  const noop = async () => {}
  // Each instance stands for one plugin process sharing the same storage.
  const start = async () => {
    let checkpointTool
    await plugin.setup({
      app: { version: "" },
      options: {},
      location: { project: { id: "p", directory: tmpdir() }, directory: "d", workspaceID: "w" },
      storage: {
        get: async (key) => store.get(key),
        set: async (key, value) => void store.set(key, value),
        scan: async ({ prefix }) => {
          scans.push(prefix)
          return { entries: [...store].filter(([key]) => key.startsWith(prefix)).sort().map(([key, value]) => ({ key, value })) }
        },
      },
      rpc: { register: async () => ({ events: { emit: noop } }) },
      session: { hook: noop },
      tool: { transform: async (fn) => fn({ add: (tool) => tool.name === "workflow_checkpoint" && (checkpointTool = tool) }), hook: noop },
      agent: { transform: noop },
      skill: { transform: noop },
      command: { transform: noop },
    })
    return checkpointTool
  }
  const runs = []
  const pipeline = (api) => api.pipeline(["a", "b"], (item) => api.agent(`read ${item}`), (result) => api.agent(`verify ${result}`))
  const execute = async (resumeFromRunId, nativeAgent, tools, body = pipeline) => {
    const run = { id: randomUUID(), token: "token", sessionID: "s", messageID: "m", status: "running", ...(resumeFromRunId ? { resumeFromRunId } : {}) }
    store.set(`workflows/${digest(JSON.stringify(["p", "d", "w"]))}/s/runs/${run.id}`, run)
    runs.push(run.id)
    let starts = 0
    const api = helpers(
      nativeAgent,
      async (event) => {
        if (event.action === "start") starts++
        const tool = tools[Math.min(starts, tools.length) - 1]
        return (await tool.execute({ ...event, runId: run.id, token: run.token }, { sessionID: "s", messageID: "m", codemode: true })).output
      },
      { concurrency: 2, maximumCalls: 10, resume: Boolean(resumeFromRunId) },
    )
    return body(api)
  }
  const host = await start()
  const bRead = Promise.withResolvers()
  const first = await execute(undefined, async (prompt) => {
    if (prompt === "read a") await bRead.promise
    if (prompt === "read b") bRead.resolve()
    return prompt.split(" ")[1]
  }, [host])
  assert.deepEqual(first, ["a", "b"])
  const live = []
  const record = async (prompt) => live.push(prompt) && "live"
  assert.deepEqual(await execute(runs[0], record, [host]), ["a", "b"])
  assert.equal(scans.filter((prefix) => prefix.includes(runs[0])).length, 1)
  assert.deepEqual(live, [])
  // A restart after the first start must rebuild the per-fingerprint count from storage.
  const same = (api) => api.parallel([() => api.agent("same"), () => api.agent("same")])
  let n = 0
  assert.deepEqual(await execute(undefined, async (prompt) => `${prompt} ${n++}`, [host], same), ["same 0", "same 1"])
  assert.deepEqual(await execute(runs.at(-1), record, [host, await start()], same), ["same 0", "same 1"])
  assert.deepEqual(live, [])
})

test("keeps the result and logs a warning when calls exceed maximumCalls", async () => {
  const logs = []
  const workflow = parseWorkflow(`${header}return await parallel(["A", "B", "C"].map((prompt) => () => agent(prompt)))`)
  const code = compileRun(workflow, { id: "test", token: "token" }, { concurrency: 1, maximumCalls: 2 })
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
  const tools = {
    workflow_checkpoint: async (event) => {
      if (event.action === "log") logs.push(event.message)
      return { hit: false }
    },
  }
  assert.deepEqual(await new AsyncFunction("agent", "tools", code)(async (prompt) => prompt, tools), ["A", "B", null])
  assert.ok(logs.some((message) => /call limit \(2\) reached/.test(message)))
})

test("deletes a finished run's records, refuses an active run, and clears a deleted session", async () => {
  const directory = tmpdir()
  const prefix = `workflows/${digest(JSON.stringify(["project", directory, undefined]))}/`
  const store = new Map()
  const seed = (sessionID, runId, status) => {
    store.set(`${prefix}${sessionID}/runs/${runId}`, { id: runId, sessionID, status })
    store.set(`${prefix}${sessionID}/calls/${runId}/0000`, { prompt: "secret" })
    store.set(`${prefix}${sessionID}/logs/${runId}/entry`, { message: "secret" })
  }
  seed("a", "done", "completed")
  // Stored as running but not started by this process, as after a crash (#7): reported stopped, so deletable.
  seed("a", "orphan", "running")
  seed("b", "other", "completed")
  const handlers = {}
  const hooks = {}
  const deleted = Promise.withResolvers()
  const handled = Promise.withResolvers()
  const noop = async () => {}
  const cleanup = await setup({
    app: { version: "" },
    options: {},
    location: { project: { id: "project", directory }, directory },
    storage: {
      get: async (key) => store.get(key),
      set: async (key, value) => void store.set(key, value),
      remove: async (key) => void store.delete(key),
      scan: async ({ prefix }) => ({
        entries: [...store].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
      }),
    },
    rpc: {
      register: async (_, methods) => {
        Object.assign(handlers, methods)
        return { events: { emit: noop } }
      },
    },
    session: { context: async () => [], get: async () => ({ model: "m", permissions: [] }), hook: noop },
    tool: { transform: noop, hook: async (name, fn) => void (hooks[name] = fn) },
    permission: { assert: noop },
    agent: { transform: noop },
    skill: { transform: noop },
    command: { transform: noop },
    event: {
      subscribe: async function* () {
        yield { type: "server.connected" }
        yield await deleted.promise
        handled.resolve()
      },
    },
  })
  const keys = () => [...store.keys()].map((key) => key.slice(prefix.length))
  // A run launched by this process is live, so it is genuinely active.
  await hooks["execute.before"]({
    tool: "workflow_run",
    info: {},
    agent: "build",
    sessionID: "a",
    messageID: "m1",
    id: "c1",
    input: { script: `${header}return args` },
  })
  const running = [...store.values()].find((run) => run.sessionID === "a" && run.token).id
  store.set(`${prefix}a/calls/${running}/0000`, { prompt: "secret" })

  await handlers.remove({ sessionID: "a", runId: "done" })
  await handlers.remove({ sessionID: "a", runId: "orphan" })
  assert.deepEqual(keys().sort(), [
    "a/calls/" + running + "/0000",
    "a/runs/" + running,
    "b/calls/other/0000",
    "b/logs/other/entry",
    "b/runs/other",
  ])
  await assert.rejects(handlers.remove({ sessionID: "a", runId: running }), /Stop the workflow run/)
  assert.equal(keys().length, 5)

  deleted.resolve({ type: "session.deleted", data: { sessionID: "a" } })
  await handled.promise
  assert.deepEqual(keys(), ["b/runs/other", "b/calls/other/0000", "b/logs/other/entry"])
  cleanup()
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
    session: { context: async () => [], get: async () => ({ model: "m", permissions: [] }), hook: noop },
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

// One plugin process over an in-memory store; launches go through execute.before so the run is live.
// `read` can delay storage reads to force interleavings; `approve` stands in for the permission prompt.
// `messages` is the session transcript the plugin reads through session.context.
async function host({ read = async () => {}, approve = async () => {}, messages = () => [] } = {}) {
  const store = new Map()
  const hooks = {}
  let handlers
  let checkpointTool
  const noop = async () => {}
  await setup({
    app: { version: "" },
    options: {},
    location: { project: { id: "p", directory: tmpdir() }, directory: "d", workspaceID: "w" },
    storage: {
      get: async (key) => {
        await read(key)
        return store.get(key)
      },
      set: async (key, value) => void store.set(key, value),
      scan: async ({ prefix }) => ({
        entries: [...store].filter(([key]) => key.startsWith(prefix)).sort().map(([key, value]) => ({ key, value })),
      }),
    },
    rpc: {
      register: async (_, methods) => {
        handlers = methods
        return { events: { emit: noop } }
      },
    },
    session: {
      context: async () => messages(),
      get: async () => ({ model: "m", permissions: [] }),
      hook: async (name, fn) => void (hooks[`session.${name}`] = fn),
    },
    tool: {
      transform: async (fn) => fn({ add: (tool) => tool.name === "workflow_checkpoint" && (checkpointTool = tool) }),
      hook: async (name, fn) => void (hooks[name] = fn),
    },
    permission: { assert: approve },
    agent: { transform: noop },
    skill: { transform: noop },
    command: { transform: noop },
    event: { subscribe: async function* () {} },
  })
  const runs = () => [...store.values()].filter((value) => value.token)
  const before = (input) => ({
    tool: "workflow_run",
    info: {},
    agent: "build",
    sessionID: "s",
    messageID: "m",
    id: "c",
    input,
  })
  const launch = async (input) => {
    const known = new Set(runs().map((run) => run.id))
    await hooks["execute.before"](before(input))
    return runs().find((run) => !known.has(run.id))
  }
  const checkpoint = (run) => async (event) =>
    (
      await checkpointTool.execute(
        { ...event, runId: run.id, token: run.token },
        { sessionID: "s", messageID: "m", codemode: true },
      )
    ).output
  const rpc = (method, runId) => handlers[method]({ sessionID: "s", runId })
  return { store, hooks, handlers: () => handlers, rpc, before, runs, launch, checkpoint }
}

const plain = 'export const meta = { name: "demo", description: "Demo" }\nreturn 1'
const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

test("pause holds queued calls at dispatch, lets in-flight calls finish, and resume releases them", async () => {
  const { store, handlers, rpc, launch, checkpoint } = await host()
  const run = await launch({ script: plain })
  const invoked = []
  const inFlight = Promise.withResolvers()
  const api = helpers(
    async (prompt) => {
      invoked.push(prompt)
      if (prompt === "A") await inFlight.promise
      return prompt
    },
    checkpoint(run),
    { concurrency: 2, maximumCalls: 10 },
  )
  const first = api.agent("A")
  await tick()
  await rpc("pause", run.id)
  const second = api.agent("B")
  inFlight.resolve()
  assert.equal(await first, "A")
  await tick()
  assert.deepEqual(invoked, ["A"])
  const calls = [...store].filter(([key]) => key.includes(`/calls/${run.id}/`)).map(([, call]) => call.status)
  assert.deepEqual(calls, ["completed", "queued"])
  assert.equal((await handlers().list({ sessionID: "s", activeOnly: true })).runs[0].status, "paused")
  await assert.rejects(rpc("remove", run.id), /Stop the workflow run/)
  await rpc("resume", run.id)
  assert.equal(await second, "B")
  assert.deepEqual(invoked, ["A", "B"])
})

test("a pause that lands while dispatch re-reads the run holds the call instead of failing it", async () => {
  const reading = Promise.withResolvers()
  const hold = Promise.withResolvers()
  // 1: dispatch started, 2: it read the call record and passed the gate check; the next run read is the re-read.
  let stage = 0
  const { rpc, launch, checkpoint } = await host({
    read: async (key) => {
      if (stage === 1 && key.includes("/calls/")) stage = 2
      else if (stage === 2 && key.includes("/runs/")) {
        stage = 0
        reading.resolve()
        await hold.promise
      }
    },
  })
  const run = await launch({ script: plain })
  const invoked = []
  const journal = checkpoint(run)
  const api = helpers(
    async (prompt) => invoked.push(prompt) && prompt,
    async (event) => {
      if (event.action === "dispatch") stage = 1
      return journal(event)
    },
    { concurrency: 2, maximumCalls: 10 },
  )
  const result = api.agent("A")
  await reading.promise
  await rpc("pause", run.id)
  hold.resolve()
  await tick()
  assert.deepEqual(invoked, [])
  await rpc("resume", run.id)
  assert.equal(await result, "A")
})

test("stopping a paused run rejects the calls waiting at dispatch and notes the stop for the model", async () => {
  const { hooks, rpc, launch, checkpoint } = await host()
  const run = await launch({ script: plain })
  const api = helpers(async () => assert.fail("unexpected agent"), checkpoint(run), {
    concurrency: 2,
    maximumCalls: 10,
  })
  await rpc("pause", run.id)
  const waiting = api.parallel([() => api.agent("A"), () => api.agent("B")])
  await tick()
  await rpc("stop", run.id)
  assert.deepEqual(await waiting, [null, null])
  await assert.rejects(api.finish(), /was stopped|not part of an active workflow/)
  await assert.rejects(rpc("pause", run.id), /Only a running workflow/)
  await assert.rejects(rpc("resume", run.id), /Only a paused workflow/)
  const request = { sessionID: "s", system: [] }
  await hooks["session.context"](request)
  assert.equal(
    request.system[0].text,
    `The user stopped workflow run ${run.id}. Do not relaunch it unless the user asks.`,
  )
})

test("resume and pause from two clients leave a paused run with a gate", async () => {
  const { rpc, launch, checkpoint, runs } = await host()
  const run = await launch({ script: plain })
  await rpc("pause", run.id)
  const resumed = rpc("resume", run.id)
  await rpc("pause", run.id)
  await resumed
  assert.equal(runs()[0].status, "paused")
  const invoked = []
  const api = helpers(async (prompt) => invoked.push(prompt) && prompt, checkpoint(run), {
    concurrency: 2,
    maximumCalls: 10,
  })
  const result = api.agent("A")
  await tick()
  assert.deepEqual(invoked, [])
  await rpc("resume", run.id)
  assert.equal(await result, "A")
})

test("a stop while the run awaits approval keeps it from starting", async () => {
  const approval = Promise.withResolvers()
  const { hooks, rpc, before, runs } = await host({ approve: () => approval.promise })
  const event = before({ script: plain })
  const launching = hooks["execute.before"](event)
  await tick()
  const [run] = runs()
  assert.equal(run.status, "awaiting approval")
  await rpc("stop", run.id)
  approval.resolve()
  await assert.rejects(launching, /stopped the workflow before it started/)
  assert.equal(runs()[0].status, "stopped")
  assert.equal(event.tool, "workflow_run")
})

test("same-source restart reuses calls finished after an interrupted one; edited replay stops at first miss", async () => {
  const { store, launch, checkpoint } = await host()
  const prefix = `workflows/${digest(JSON.stringify(["p", "d", "w"]))}/s/`
  const source = `${header}return 1`
  const previous = await launch({ script: source })
  store.set(`${prefix}runs/${previous.id}`, { ...previous, status: "stopped", finishedAt: 1 })
  // Call 1 was in flight when the run stopped; calls 0 and 2 had finished.
  for (const [index, prompt, status] of [
    [0, "A", "completed"],
    [1, "B", "running"],
    [2, "C", "completed"],
  ]) {
    const fingerprint = digest(JSON.stringify({ options: { agent: "workflow-reader" }, prompt }))
    const call = { index, prompt, fingerprint, status, value: `cached ${prompt}` }
    store.set(`${prefix}calls/${previous.id}/000${index}`, call)
  }
  const replay = async (input) => {
    const run = await launch({ ...input, resumeFromRunId: previous.id })
    const live = []
    const continueReplay = run.sha256 === previous.sha256
    assert.ok(compileRun(parseWorkflow(run.source), run, {}).includes(`"continueReplay":${continueReplay}`))
    const config = {
      concurrency: 1,
      maximumCalls: 10,
      resume: true,
      readOnly: true,
      reader: "workflow-reader",
      continueReplay,
    }
    const api = helpers(async (prompt) => live.push(prompt) && `live ${prompt}`, checkpoint(run), config)
    const results = []
    for (const prompt of ["A", "B", "C"]) results.push(await api.agent(prompt))
    store.set(`${prefix}runs/${run.id}`, { ...run, status: "completed" })
    return { results, live }
  }
  assert.deepEqual(await replay({}), { results: ["cached A", "live B", "cached C"], live: ["B"] })
  assert.deepEqual(await replay({ script: `${source}\n` }), {
    results: ["cached A", "live B", "live C"],
    live: ["B", "C"],
  })
})

test("the stop note covers the first turn after a stop and follows the transcript", async () => {
  let transcript = []
  const { hooks, rpc, launch, runs } = await host({ messages: () => transcript })
  const run = await launch({ script: plain })
  await rpc("stop", run.id)
  const at = runs()[0].finishedAt
  const notes = async () => {
    const request = { sessionID: "s", system: [] }
    await hooks["session.context"](request)
    return request.system.length
  }
  assert.equal(await notes(), 1)
  // Further requests in the same turn keep the note.
  transcript = [{ type: "assistant", id: "a", time: { created: at + 1 }, content: [] }]
  assert.equal(await notes(), 1)
  transcript.push({ type: "user", id: "u", time: { created: at + 2 } })
  assert.equal(await notes(), 0)
  // A cancel that failed after the stop was recorded: the job finished, so the user did not stop it.
  transcript = [
    {
      type: "assistant",
      id: "m",
      time: { created: at - 1 },
      content: [{ type: "tool", id: "c", state: { status: "completed", metadata: { jobID: "j" } }, time: {} }],
    },
    { type: "synthetic", metadata: { jobID: "j", state: "completed" }, time: { created: at + 1 } },
  ]
  assert.equal(await notes(), 0)
})

test("the stop note never fails a model request", async () => {
  let broken = false
  const { hooks, rpc, launch } = await host({
    messages: () => {
      if (broken) throw new Error("transcript unavailable")
      return []
    },
  })
  const run = await launch({ script: plain })
  await rpc("stop", run.id)
  broken = true
  const request = { sessionID: "s", system: [] }
  await hooks["session.context"](request)
  assert.deepEqual(request.system, [])
})

test("a pause that races the end of the run cannot overwrite the finished status", async () => {
  const reading = Promise.withResolvers()
  const hold = Promise.withResolvers()
  let block = false
  const { hooks, rpc, launch, runs } = await host({
    read: async (key) => {
      if (block && key.includes("/runs/")) {
        block = false
        reading.resolve()
        await hold.promise
      }
    },
  })
  const run = await launch({ script: plain })
  block = true
  const finishing = hooks["execute.after"]({
    tool: "execute",
    input: { code: `// workflow-run ${run.id}\nreturn 1` },
    sessionID: "s",
    id: "c",
    status: "completed",
    result: { content: [], output: {} },
  })
  await reading.promise
  const pausing = rpc("pause", run.id)
  await tick()
  hold.resolve()
  await finishing
  await assert.rejects(pausing, /Only a running workflow/)
  assert.equal(runs()[0].status, "completed")
})
