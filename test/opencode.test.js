import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import { test } from "node:test"
import { setTimeout } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const binary = process.env.WORKFLOW_TEST_OPENCODE

test("OpenCode runs, saves, replays, approves, cancels, and deletes workflows", { skip: !binary, timeout: 60_000 }, async (t) => {
  const root = await mkdtemp(path.join(process.env.WORKFLOW_TEST_TMP ?? tmpdir(), "workflow-opencode-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = `export const meta = { name: "demo", description: "Demo", replayable: true }
const result = await agent("SCRIPT_CHILD", { label: "A", agent: "explore" })
await log("verification complete")
return { result, args }
`
  let next = { script: source, args: { expected: true } }
  let children = 0
  let blockedChild
  const requests = []
  const model = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    const input = JSON.parse(body || "{}")
    const tools = input.tools?.map((tool) => tool.function?.name) ?? []
    requests.push({ path: req.url, tools, parent: req.headers["x-opencode-parent-session-id"] })
    const chunks = []
    if (req.headers["x-opencode-parent-session-id"]) {
      children++
      if (blockedChild) {
        blockedChild.resolve()
        return
      }
      chunks.push({ delta: { content: "Child result" }, finish_reason: null })
    } else if (tools.includes("workflow_run") && next) {
      chunks.push({
        delta: {
          tool_calls: [
            {
              index: 0,
              id: `call_workflow_${requests.length}`,
              type: "function",
              function: { name: "workflow_run", arguments: JSON.stringify(next) },
            },
          ],
        },
        finish_reason: null,
      })
      next = undefined
    } else {
      chunks.push({ delta: { content: "Done" }, finish_reason: null })
    }
    const finish = chunks[0].delta.tool_calls ? "tool_calls" : "stop"
    const output = chunks.map((chunk) => ({ choices: [{ index: 0, ...chunk }] }))
    output.push({
      choices: [{ index: 0, delta: {}, finish_reason: finish }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    })
    res.writeHead(200, { "Content-Type": "text/event-stream" })
    res.end(
      output
        .map(
          (chunk) =>
            `data: ${JSON.stringify({ id: "chatcmpl-demo", object: "chat.completion.chunk", created: 1, model: "test", ...chunk })}\n\n`,
        )
        .join("") + "data: [DONE]\n\n",
    )
  })
  // spawn() throws when the binary cannot run, before the try below; an open server would keep the test process alive.
  t.after(() => {
    model.closeAllConnections()
    model.close()
  })
  model.listen(0, "127.0.0.1")
  await once(model, "listening")
  const config = {
    plugins: [fileURLToPath(new URL("../", import.meta.url))],
    experimental: { codemode_agents: true, full_codemode: true, codemode_repl: false },
    model: "workflow-test/test",
    providers: {
      "workflow-test": {
        env: ["WORKFLOW_TEST_API_KEY"],
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `http://127.0.0.1:${model.address().port}/v1` },
        models: { test: { capabilities: { tools: true }, limit: { context: 32768, output: 4096 } } },
      },
    },
  }
  await writeFile(path.join(root, "opencode.json"), JSON.stringify(config))
  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    APPDATA: root,
    LOCALAPPDATA: root,
    WORKFLOW_TEST_API_KEY: "local-test",
    OPENCODE_PASSWORD: "workflow-test",
  }
  for (const key of ["DATA", "CONFIG", "STATE", "CACHE"]) env[`XDG_${key}_HOME`] = path.join(root, key.toLowerCase())
  const server = spawn(
    binary,
    ["serve", "--hostname", "127.0.0.1", "--port", "0", "--print-logs", "--log-level", "warn"],
    { cwd: root, env },
  )
  let logs = ""
  server.stderr.on("data", (data) => {
    logs += data
  })
  const stdout = createInterface({ input: server.stdout })
  const listening = Promise.withResolvers()
  stdout.on("line", (line) => {
    const url = line.match(/server listening on (http:\/\/\S+)/)?.[1]
    if (url) listening.resolve(url)
  })
  const exited = once(server, "exit")
  const timeout = AbortSignal.timeout(45_000)
  timeout.addEventListener("abort", () => listening.reject(timeout.reason), { once: true })
  try {
    const url = await Promise.race([
      listening.promise,
      exited.then(([code]) => {
        throw Error(`OpenCode exited: ${code}`)
      }),
    ])
    const api = async (endpoint, data) => {
      const headers = { authorization: `Basic ${btoa("opencode:workflow-test")}`, "content-type": "application/json" }
      const response = await fetch(new URL(endpoint, url), {
        headers,
        signal: timeout,
        ...(data === undefined ? {} : { method: "POST", body: JSON.stringify(data) }),
      })
      const text = await response.text()
      assert.ok(response.ok, `${endpoint}: ${response.status} ${text}`)
      return text ? JSON.parse(text) : undefined
    }
    const modelRef = { providerID: "workflow-test", id: "test" }
    const { data: session } = await api("/api/session", {
      location: { directory: root },
      title: "Workflow test",
      model: modelRef,
      permissions: [
        { action: "workflow_run", resource: "*", effect: "allow" },
        { action: "subagent", resource: "workflow-reader", effect: "allow" },
      ],
    })
    const prompt = (text, sessionID = session.id) => api(`/api/session/${sessionID}/prompt`, { text })
    const wait = (sessionID = session.id) => api(`/api/experimental/session/${sessionID}/wait`, {})
    const execute = async (text) => {
      await prompt(text)
      await wait()
    }
    const rpc = async (method, input = {}) =>
      (
        await api(`/api/rpc/workflow/${method}?location%5Bdirectory%5D=${encodeURIComponent(root)}`, {
          input: { sessionID: session.id, ...input },
        })
      ).output
    const until = async (read) => {
      for (;;) {
        const value = await read()
        if (value) return value
        await setTimeout(30, undefined, { signal: timeout })
      }
    }
    await execute("Run the workflow")
    const first = (await rpc("list")).runs[0]
    assert.equal(first?.status, "completed", JSON.stringify(await api(`/api/session/${session.id}/context`)))
    assert.deepEqual(first.progress, { total: 1, completed: 1, running: 0, queued: 0 })
    assert.ok(first.finishedAt >= first.startedAt)
    const details = await rpc("get", { runId: first.id })
    assert.equal(details.source, source)
    assert.equal(details.calls[0]?.value, "Child result")
    assert.equal(details.calls[0]?.prompt, "SCRIPT_CHILD")
    const childTitle = details.calls[0].childTitle
    const childrenList = await api(
      `/api/session?parentID=${session.id}&search=${encodeURIComponent(childTitle.split("[")[1].slice(0, -1))}`,
    )
    assert.equal(childrenList.data[0]?.title, childTitle)
    assert.equal(details.logs[0]?.message, "verification complete")
    assert.equal(children, 1)
    await rpc("save", { runId: first.id })
    assert.deepEqual((await rpc("list")).workflows, ["demo"])

    next = { name: "demo", resumeFromRunId: first.id }
    await execute("Replay the saved workflow")
    const replay = (await rpc("list")).runs[0]
    assert.equal(replay.status, "completed")
    assert.equal((await rpc("get", { runId: replay.id })).calls[0]?.cached, true)
    assert.equal(children, 1)

    next = { script: source.replace("SCRIPT_CHILD", "SCRIPT_EDITED"), resumeFromRunId: first.id }
    await execute("Replay with an edited prompt")
    const edited = (await rpc("list")).runs[0]
    assert.equal(edited.status, "completed")
    assert.equal((await rpc("get", { runId: edited.id })).calls[0]?.cached, undefined)
    assert.equal(children, 2)

    next = {
      script: source.replace(
        'await agent("SCRIPT_CHILD", { label: "A", agent: "explore" })',
        'await parallel([() => agent("Not started", { agent: "general" })])',
      ),
    }
    await execute("Try an unsupported agent in a replayable workflow")
    const failed = (await rpc("list")).runs[0]
    assert.equal(failed.status, "failed")
    assert.match(failed.error, /1 workflow branch failure.*Omit the agent option/s)
    assert.equal(children, 2)

    const { data: approveSession } = await api("/api/session", {
      location: { directory: root },
      title: "Approval test",
      model: modelRef,
      permissions: [{ action: "workflow_run", resource: "*", effect: "ask" }],
    })
    next = { script: source }
    await prompt("Ask before launching", approveSession.id)
    const permission = await until(async () => (await api(`/api/session/${approveSession.id}/permission`)).data[0])
    assert.equal(permission.action, "workflow_run")
    assert.equal(permission.metadata.source, source)
    assert.equal(children, 2)
    await api(`/api/session/${approveSession.id}/permission/${permission.id}/reply`, { decision: "reject" })
    await wait(approveSession.id)
    assert.equal((await rpc("list", { sessionID: approveSession.id })).runs[0]?.status, "failed")
    assert.equal(children, 2)

    const { data: deniedSession } = await api("/api/session", {
      location: { directory: root },
      title: "Code Mode denied",
      model: modelRef,
      permissions: [
        { action: "workflow_run", resource: "*", effect: "allow" },
        { action: "execute", resource: "*", effect: "deny" },
      ],
    })
    next = { script: source }
    await prompt("Do not bypass Code Mode permissions", deniedSession.id)
    await wait(deniedSession.id)
    assert.ok(!(await rpc("list", { sessionID: deniedSession.id })).runs.some((run) => run.status === "completed"))
    assert.equal(children, 2)

    blockedChild = Promise.withResolvers()
    next = {
      script: source.replace(
        'const result = await agent("SCRIPT_CHILD", { label: "A", agent: "explore" })',
        'const result = await parallel(Array.from({ length: 9 }, () => () => agent("SCRIPT_CHILD", { label: "A" })))',
      ),
      background: true,
    }
    await prompt("Start a background workflow")
    await Promise.race([
      blockedChild.promise,
      setTimeout(10_000, undefined, { ref: false }).then(() => {
        throw Error("Child did not start")
      }),
    ])
    const running = await until(async () =>
      (await rpc("list", { activeOnly: true })).runs.find(
        (run) => run.status === "running" && run.jobID && run.progress.running === 8 && run.progress.queued === 1,
      ),
    )
    assert.deepEqual(running.progress, { total: 9, completed: 0, running: 8, queued: 1, phase: "Workflow" })
    await assert.rejects(rpc("remove", { runId: running.id }), /rpc\.internal/)
    assert.equal((await rpc("get", { runId: running.id })).calls.length, 9)
    await api(`/api/experimental/job/${running.jobID}/cancel`, {})
    const cancelled = await until(async () => {
      const detail = await rpc("get", { runId: running.id })
      return detail.status !== "running" && detail
    })
    assert.equal(cancelled.status, "stopped")
    assert.equal(cancelled.calls.length, 9)
    assert.ok(cancelled.calls.every((call) => call.status === "interrupted"))

    await rpc("remove", { runId: edited.id })
    assert.ok(!(await rpc("list")).runs.some((run) => run.id === edited.id))
    await assert.rejects(rpc("get", { runId: edited.id }), /rpc\.internal/)
  } catch (error) {
    throw new Error(`${error.message}\nOpenCode logs:\n${logs}\nModel requests: ${JSON.stringify(requests)}`, {
      cause: error,
    })
  } finally {
    server.kill()
    await exited.catch(() => {})
  }
})
