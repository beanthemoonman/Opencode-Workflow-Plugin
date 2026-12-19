import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { Plugin, Skill } from "@opencode/plugin"
import { Tool } from "@opencode/schema/tool"
import { Workflow } from "./rpc.js"
import { compileRun, marker } from "./runtime.js"
import { digest, parseWorkflow, workflowFiles } from "./source.js"

const id = "opencode-workflow"
const reader = "workflow-reader"
const readerTools = new Set(["read", "glob", "grep", "structured_output"])
const runTool = "workflow_run"
const checkpointTool = "workflow_checkpoint"
const skillPath = fileURLToPath(new URL("./workflow-authoring.md", import.meta.url))
const string = { type: "string" }
const object = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false })
const runInput = object({
  name: string,
  scriptPath: string,
  script: string,
  args: {},
  resumeFromRunId: string,
  background: { type: "boolean" },
})
const checkpointInput = object(
  {
    runId: string,
    token: string,
    action: { enum: ["start", "dispatch", "complete", "fail", "log"] },
    index: { type: "integer", minimum: 0, maximum: 999 },
    phase: string,
    prompt: string,
    options: { type: "object" },
    replay: { type: "boolean" },
    queued: { type: "boolean" },
    value: {},
    message: string,
  },
  ["runId", "token", "action"],
)
const launching = new Set()
// Runs this process made active. Its permission prompt or Code Mode call cannot outlive the process.
const live = new Set()
const active = (run) => run.status === "awaiting approval" || run.status === "running" || run.status === "paused"
// Pause gates per run ID. Queued calls wait on one at dispatch; it is in-process state, so a restart drops it.
const gates = new Map()
const release = (runId) => {
  gates.get(runId)?.resolve()
  gates.delete(runId)
}
// Serializes pause, resume, and stop per run so a stored "paused" status always has a gate.
const queues = new Map()
const exclusive = (runId, fn) => {
  const result = (queues.get(runId) ?? Promise.resolve()).then(fn)
  const settled = result.catch(() => {})
  queues.set(runId, settled)
  void settled.then(() => queues.get(runId) === settled && queues.delete(runId))
  return result
}

const canonical = (value) => {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    )
  return value
}

function bounds(options) {
  const concurrency = options.concurrency ?? 8
  const maximumCalls = options.maximumCalls ?? 100
  if (
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > 64 ||
    !Number.isInteger(maximumCalls) ||
    maximumCalls < 1 ||
    maximumCalls > 1000
  ) {
    throw new Error("Expected concurrency 1–64 and maximumCalls 1–1000.")
  }
  return { concurrency, maximumCalls }
}

function publicRun(run, includeSource = false) {
  const { token, source, ...info } = run
  return includeSource ? { ...info, source } : info
}

// 2.4.3 added Code Mode agent(); before 2.4.6 cancelling a background job left the run stuck. Newer minors are untested.
export function checkVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)
  if (!match) return // Dev and test builds report an empty or non-release version.
  const [major, minor, patch] = match.slice(1).map(Number)
  if (major === 0) return
  if (major !== 2 || minor < 4 || (minor === 4 && patch < 6))
    throw new Error(`opencode-workflow supports OpenCode 2.4.6 through 2.x; this is ${version}.`)
  if (minor > 6) console.warn(`opencode-workflow is tested with OpenCode 2.4.6 through 2.6.x; ${version} may break it.`)
}

export async function setup(ctx) {
  checkVersion(ctx.app.version)
  const settings = { ...bounds(ctx.options), reader }
  const files = workflowFiles(ctx.location.project.directory)
  const prefix = `workflows/${digest(JSON.stringify([ctx.location.project.id, ctx.location.directory, ctx.location.workspaceID]))}/`
  const runKey = (sessionID, runId) => `${prefix}${sessionID}/runs/${runId}`
  const callPrefix = (run) => `${prefix}${run.sessionID}/calls/${run.id}/`
  const callKey = (run, index) => `${callPrefix(run)}${String(index).padStart(4, "0")}`
  const getRun = async (sessionID, runId) => {
    const run = await ctx.storage.get(runKey(sessionID, runId))
    if (!run) throw new Error(`Workflow run ${runId} was not found in this session.`)
    return run
  }
  async function scan(prefix, field = "value") {
    const entries = []
    let after
    do {
      const page = await ctx.storage.scan({ prefix, after, limit: 100 })
      entries.push(...page.entries.map((entry) => entry[field]))
      after = page.next
    } while (after)
    return entries
  }
  const runs = (sessionID) => scan(runKey(sessionID, ""))
  // Replay matching state per running run, loaded once; after a restart it is rebuilt from the stored calls.
  const replays = new Map()
  const loadReplay = async (run) => {
    const [calls, current] = await Promise.all(
      [run.resumeFromRunId, run.id].map((id) => scan(callPrefix({ ...run, id }))),
    )
    const group = (items) => Map.groupBy(items.sort((a, b) => a.index - b.index), (call) => call.fingerprint)
    return { calls: group(calls), started: new Map([...group(current)].map(([key, items]) => [key, items.length])) }
  }
  // Keys are collected before removal so deletes never shift a scan cursor.
  const removeAll = async (keys) => Promise.all(keys.map((key) => ctx.storage.remove(key)))
  async function removeRun(run) {
    const [calls, logs] = await Promise.all([
      scan(callPrefix(run), "key"),
      scan(`${prefix}${run.sessionID}/logs/${run.id}/`, "key"),
    ])
    await removeAll([...calls, ...logs])
    // The run record goes last so a partial failure leaves the run listed and deletable again.
    await ctx.storage.remove(runKey(run.sessionID, run.id))
  }

  // A run that ended without execute.after (a cancel or interrupt) must not keep its gate or replay state.
  function reconcile(run, messages) {
    const current = settle(run, messages)
    if (active(run) && !active(current)) {
      release(run.id)
      replays.delete(run.id)
    }
    return current
  }
  // The transcript is authoritative after a stop, a background receipt, or a server restart.
  function settle(run, messages) {
    const part = messages
      .find((message) => message.id === run.messageID && message.type === "assistant")
      ?.content.find((item) => item.type === "tool" && item.id === run.callID)
    const jobID = part?.state.metadata?.jobID ?? part?.state.data?.runID ?? run.jobID
    const notice =
      jobID && messages.find((message) => message.type === "synthetic" && message.metadata?.jobID === jobID)
    if (notice) {
      const state = notice.metadata.state
      return {
        ...run,
        jobID,
        status: state === "completed" ? "completed" : state === "cancelled" ? "stopped" : "failed",
        finishedAt: notice.time.created,
      }
    }
    if (active(run) && part?.state.status === "error")
      return { ...run, status: "stopped", finishedAt: part.time.completed ?? part.time.created }
    if (active(run) && part?.state.status === "completed" && !jobID)
      return { ...run, status: "failed", finishedAt: part.time.completed ?? part.time.created }
    if (!active(run) && !run.finishedAt && !jobID && part?.time.completed)
      return { ...run, finishedAt: part.time.completed }
    // A crash or restart can leave a run active with no tool part or job notice to settle it.
    if (active(run) && !live.has(runKey(run.sessionID, run.id)))
      return { ...run, ...(jobID ? { jobID } : {}), status: "stopped", finishedAt: run.finishedAt ?? Date.now() }
    if (jobID) return { ...run, jobID }
    return run
  }

  const rpc = await ctx.rpc.register(Workflow, {
    list: async ({ sessionID, activeOnly }) => {
      const [items, workflows, messages] = await Promise.all([
        runs(sessionID),
        activeOnly ? [] : files.list(),
        ctx.session.context({ sessionID }),
      ])
      const current = items.map((run) => reconcile(run, messages)).filter((run) => !activeOnly || active(run))
      const summaries = await Promise.all(
        current.map(async (run) => {
          const calls = await scan(callPrefix(run))
          const inFlight = calls.filter((call) => call.status === "running")
          return {
            ...publicRun(run),
            progress: {
              total: calls.length,
              completed: calls.filter((call) => call.status === "completed").length,
              running: active(run) ? inFlight.length : 0,
              queued: active(run) ? calls.filter((call) => call.status === "queued").length : 0,
              ...(inFlight.length ? { phase: inFlight.at(-1).phase } : {}),
            },
          }
        }),
      )
      return { runs: summaries.sort((a, b) => b.startedAt - a.startedAt), workflows }
    },
    get: async ({ sessionID, runId }) => {
      const [run, messages] = await Promise.all([getRun(sessionID, runId), ctx.session.context({ sessionID })])
      const [calls, logs] = await Promise.all([scan(callPrefix(run)), scan(`${prefix}${sessionID}/logs/${runId}/`)])
      const current = reconcile(run, messages)
      return {
        ...publicRun(current, true),
        calls: calls.map((call) =>
          !active(current) && ["running", "queued"].includes(call.status) ? { ...call, status: "interrupted" } : call,
        ),
        logs: logs.sort((a, b) => a.at - b.at),
      }
    },
    save: async ({ sessionID, runId }) => {
      const run = await getRun(sessionID, runId)
      return { path: await files.save(parseWorkflow(run.source)) }
    },
    remove: async ({ sessionID, runId }) => {
      const [run, messages] = await Promise.all([getRun(sessionID, runId), ctx.session.context({ sessionID })])
      if (active(reconcile(run, messages))) throw new Error("Stop the workflow run before deleting it.")
      await removeRun(run)
      await updated(run)
      return {}
    },
    pause: ({ sessionID, runId }) =>
      exclusive(runId, async () => {
        const run = await getRun(sessionID, runId)
        if (run.status !== "running" || !live.has(runKey(sessionID, runId)))
          throw new Error("Only a running workflow can be paused.")
        gates.set(run.id, Promise.withResolvers())
        await put({ ...run, status: "paused" })
        return {}
      }),
    resume: ({ sessionID, runId }) =>
      exclusive(runId, async () => {
        const run = await getRun(sessionID, runId)
        if (run.status !== "paused" || !live.has(runKey(sessionID, runId)))
          throw new Error("Only a paused workflow started by this OpenCode process can be resumed.")
        await put({ ...run, status: "running" })
        release(run.id)
        return {}
      }),
    // Recorded before the TUI cancels the job: it releases queued calls and tells the model through the context hook.
    stop: ({ sessionID, runId }) =>
      exclusive(runId, async () => {
        const run = await getRun(sessionID, runId)
        if (!active(run)) throw new Error("The workflow run is not active.")
        await put({ ...run, status: "stopped", finishedAt: Date.now() })
        release(run.id)
        replays.delete(run.id)
        return {}
      }),
  })
  const updated = (run) => rpc.events.emit("updated", { sessionID: run.sessionID, runId: run.id })
  const put = async (run) => {
    const key = runKey(run.sessionID, run.id)
    active(run) ? live.add(key) : live.delete(key)
    await ctx.storage.set(key, run)
    await updated(run)
  }

  await ctx.tool.transform((tools) => {
    tools.add({
      name: runTool,
      options: { codemode: false },
      input: runInput,
      description:
        "Run an explicitly requested workflow in native Code Mode. Provide one of inline script, name, or project scriptPath; optionally pass JSON args, resumeFromRunId, or background (requires full_codemode). With only resumeFromRunId, reuse the saved source and args. Don't rerun or replay a previous workflow for follow-up edits unless the user asks.",
      execute: async () => {
        throw new Tool.Error({ message: "Workflow execution requires native Code Mode in this session." })
      },
    })
    tools.add({
      name: checkpointTool,
      options: { codemode: true },
      input: checkpointInput,
      output: object({ hit: { type: "boolean" }, value: {}, childTitle: string }, ["hit"]),
      description: "Internal workflow journal. Only call through the workflow runtime.",
      execute: async (input, context) => {
        const run = await getRun(context.sessionID, input.runId)
        if (
          !context.codemode ||
          run.token !== input.token ||
          run.messageID !== context.messageID ||
          // In-flight agents of a paused run still record their results.
          (run.status !== "running" && run.status !== "paused")
        ) {
          throw new Tool.Error({ message: "This call is not part of an active workflow." })
        }
        if (input.action === "log") {
          // Logs are kept separately so parallel checkpoints never overwrite the run record.
          const key = `${prefix}${run.sessionID}/logs/${run.id}/${randomUUID()}`
          await ctx.storage.set(key, {
            phase: input.phase,
            message: String(input.message).slice(0, 1000),
            at: Date.now(),
          })
          await updated(run)
          return { output: { hit: false } }
        }
        if (!Number.isInteger(input.index) || input.index >= settings.maximumCalls)
          throw new Error("Invalid workflow call index.")
        const key = callKey(run, input.index)
        const previous = await ctx.storage.get(key)
        if (input.action === "start") {
          if (typeof input.prompt !== "string" || typeof input.phase !== "string" || !input.options)
            throw new Error("Invalid workflow agent call.")
          const fingerprint = digest(JSON.stringify(canonical({ prompt: input.prompt, options: input.options })))
          // Pipeline stages start in completion order, so match the Nth call with this fingerprint, not the index.
          let cached
          if (input.replay && run.resumeFromRunId) {
            if (!replays.has(run.id)) replays.set(run.id, loadReplay(run))
            const { calls, started } = await replays.get(run.id)
            const count = started.get(fingerprint) ?? 0
            started.set(fingerprint, count + 1)
            cached = calls.get(fingerprint)?.[count]
          }
          const hit = cached?.status === "completed" && cached.fingerprint === fingerprint
          // A same-source restart keeps matching after a miss; an edited script stops replay at the first miss.
          if (!hit && !run.continueReplay) replays.delete(run.id)
          const label = String(input.options.label ?? input.prompt).slice(0, 160)
          // Use an exact child title to distinguish parallel calls with the same label.
          const childTitle = hit
            ? cached.childTitle
            : input.queued && `${label.slice(0, 90)} [${run.id}:${input.index}]`
          await ctx.storage.set(key, {
            index: input.index,
            phase: input.phase.slice(0, 100),
            label,
            ...(childTitle ? { childTitle } : {}),
            fingerprint,
            prompt: input.prompt,
            ...(input.options.model ? { model: input.options.model } : {}),
            ...(input.options.agent ? { agent: input.options.agent } : {}),
            status: hit ? "completed" : input.queued ? "queued" : "running",
            ...(!hit && !input.queued ? { startedAt: Date.now() } : {}),
            ...(hit ? { cached: true, value: cached.value } : {}),
          })
          await updated(run)
          return {
            output: hit ? { hit: true, value: cached.value } : { hit: false, ...(childTitle ? { childTitle } : {}) },
          }
        }
        if (input.action === "dispatch") {
          if (previous?.status !== "queued") throw new Error("Workflow agent call is not queued.")
          // A pause can land between the wait and the re-read, so a paused run waits again.
          for (;;) {
            const gate = gates.get(run.id)
            if (gate)
              await new Promise((resolve, reject) => {
                gate.promise.then(resolve)
                context.signal?.addEventListener("abort", () => reject(context.signal.reason), { once: true })
              })
            const { status } = await getRun(run.sessionID, run.id)
            if (status === "running") break
            if (status !== "paused" || !gates.has(run.id))
              throw new Tool.Error({ message: "The workflow run was stopped." })
          }
          await ctx.storage.set(key, { ...previous, status: "running", startedAt: Date.now() })
          await updated(run)
          return { output: { hit: false } }
        }
        if (previous?.status !== "running") throw new Error("Workflow agent call is not active.")
        const finishedAt = Date.now()
        await ctx.storage.set(
          key,
          input.action === "complete"
            ? { ...previous, finishedAt, status: "completed", value: input.value ?? null }
            : { ...previous, finishedAt, status: "failed", error: String(input.message).slice(0, 1000) },
        )
        await updated(run)
        return { output: { hit: false } }
      },
    })
  })

  await ctx.tool.hook("execute.before", async (event) => {
    if (event.agent === reader && !readerTools.has(event.tool)) {
      throw new Tool.Error({ message: "Replayable workflow agents can only read project data and return a result." })
    }
    if (event.tool !== runTool || event.codemode || !event.info) return
    const input = event.input
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      Object.keys(input).some((key) => !Object.hasOwn(runInput.properties, key))
    )
      throw new Tool.Error({ message: "Invalid workflow input." })
    const refs = [input.name, input.scriptPath, input.script].filter((value) => value !== undefined)
    if (
      refs.length > 1 ||
      refs.some((value) => typeof value !== "string") ||
      (input.resumeFromRunId !== undefined && !/^[a-f0-9-]{36}$/.test(input.resumeFromRunId)) ||
      (input.background !== undefined && typeof input.background !== "boolean")
    )
      throw new Tool.Error({ message: "Provide at most one workflow source and a valid run ID." })

    const scope = runKey(event.sessionID, "")
    if (launching.has(scope))
      throw new Tool.Error({ message: "A workflow is already awaiting approval in this session." })
    launching.add(scope)
    let run
    try {
      const [items, messages] = await Promise.all([
        runs(event.sessionID),
        ctx.session.context({ sessionID: event.sessionID }),
      ])
      if (items.some((item) => active(reconcile(item, messages))))
        throw new Tool.Error({
          message: "Stop or finish the active workflow before launching another in this session.",
        })
      const previous = input.resumeFromRunId && (await getRun(event.sessionID, input.resumeFromRunId))
      if (!refs.length && !previous)
        throw new Tool.Error({ message: "Provide a workflow name, path, inline script, or resumeFromRunId." })
      const workflow =
        input.name !== undefined || input.scriptPath !== undefined
          ? await files.load(input.name ?? input.scriptPath)
          : parseWorkflow(input.script ?? previous.source)
      if (previous && (!previous.meta.replayable || !workflow.meta.replayable)) {
        throw new Tool.Error({ message: "Both workflow revisions must opt into read-only replay." })
      }
      // A different parent policy or model can change agent output even with the same prompt.
      const session = await ctx.session.get({ sessionID: event.sessionID })
      const identity = digest(
        JSON.stringify(canonical({ agent: event.agent, model: session.model, permissions: session.permissions })),
      )
      if (previous && previous.identity !== identity)
        throw new Tool.Error({ message: "The session model, agent, or permissions changed; start a fresh run." })
      const args = input.args === undefined ? previous?.args : input.args
      if (args !== undefined && Buffer.byteLength(JSON.stringify(args)) > 64 * 1024)
        throw new Tool.Error({ message: "Workflow args must be under 64 KiB." })
      run = {
        id: randomUUID(),
        token: randomUUID(),
        sessionID: event.sessionID,
        messageID: event.messageID,
        callID: event.id,
        source: workflow.source,
        sha256: workflow.sha256,
        meta: workflow.meta,
        identity,
        status: "awaiting approval",
        startedAt: Date.now(),
        ...(args === undefined ? {} : { args }),
        ...(previous ? { resumeFromRunId: previous.id } : {}),
        // Unchanged source: a call whose input depended on a re-run result gets a new fingerprint and runs live anyway.
        ...(previous?.sha256 === workflow.sha256 ? { continueReplay: true } : {}),
      }
      await put(run)
      await ctx.permission.assert({
        sessionID: event.sessionID,
        agent: event.agent,
        source: { type: "tool", messageID: event.messageID, id: event.id },
        action: runTool,
        resources: [`${workflow.meta.name}@${workflow.sha256}`],
        save: [],
        metadata: {
          title: workflow.meta.name,
          description: workflow.meta.description,
          phases: workflow.meta.phases ?? [],
          source: workflow.source,
          runId: run.id,
        },
      })
      if ((await getRun(event.sessionID, run.id)).status !== "awaiting approval") {
        run = undefined // The stop RPC already recorded the outcome.
        throw new Tool.Error({ message: "The user stopped the workflow before it started." })
      }
      await put({ ...run, status: "running" })
      event.tool = "execute"
      event.input = {
        code: compileRun(workflow, run, settings),
        ...(input.background === true ? { background: true } : {}),
      }
    } catch (error) {
      if (run) await put({ ...run, status: "failed", finishedAt: Date.now(), error: String(error.message ?? error) })
      throw error
    } finally {
      launching.delete(scope)
    }
  })

  await ctx.agent.transform((agents) =>
    agents.update(reader, (agent) => {
      agent.mode = "subagent"
      agent.description = "Reads project files for a replayable workflow."
      agent.system = "Use read-only project tools to complete the assigned task. Return only the requested result."
      agent.permissions = [
        { action: "*", resource: "*", effect: "deny" },
        ...["read", "glob", "grep"].map((action) => ({ action, resource: "*", effect: "allow" })),
        { action: "read", resource: "*.env", effect: "ask" },
        { action: "read", resource: "*.env.*", effect: "ask" },
        { action: "read", resource: "*.env.example", effect: "allow" },
      ]
    }),
  )
  await ctx.tool.hook("execute.after", async (event) => {
    const runId =
      event.tool === "execute" && typeof event.input?.code === "string" && marker.exec(event.input.code)?.[1]
    if (!runId) return
    // Serialized with pause, resume, and stop so a pause cannot overwrite the finished status.
    const { run, error } = await exclusive(runId, async () => {
      replays.delete(runId)
      release(runId)
      const run = await ctx.storage.get(runKey(event.sessionID, runId))
      if (!run || run.callID !== event.id || !active(run)) return {}
      const error =
        event.status === "error"
          ? event.error.message
          : event.result.output?.error
            ? event.result.output.output
            : undefined
      await put({
        ...run,
        finishedAt: Date.now(),
        status: error === undefined ? "completed" : "failed",
        ...(error === undefined ? {} : { error }),
      })
      return { run, error }
    })
    if (!run) return
    if (event.status === "completed") {
      event.result = {
        ...event.result,
        content: [
          ...event.result.content,
          {
            type: "text",
            // A failed script still needs fixing, so only a successful run tells the model to stop using workflows.
            text:
              error === undefined
                ? `Workflow run ID: ${run.id}\nThe workflow run is finished. Handle follow-up requests directly. Call workflow_run again only if the user asks to run, rerun, or replay a workflow.`
                : `Workflow run ID: ${run.id}`,
          },
        ],
      }
    }
  })

  // execute.after does not run for a cancelled or interrupted execute, and OpenCode writes that result itself.
  // A system note on later requests is what the model sees. Only the stop RPC stores "stopped".
  await ctx.session.hook("context", async (request) => {
    // The note is advisory; a read error here must not fail every model request in the session.
    try {
      const items = await runs(request.sessionID)
      const latest = items.sort((a, b) => b.startedAt - a.startedAt)[0]
      if (latest?.status !== "stopped") return
      const messages = await ctx.session.context({ sessionID: request.sessionID })
      // A cancel that failed after the stop was recorded leaves a run the transcript shows as finished.
      if (reconcile(latest, messages).status !== "stopped") return
      // The note covers the first turn after the stop; later turns are ordinary follow-ups.
      const reply = messages.find((message) => message.type === "assistant" && message.time.created > latest.finishedAt)
      if (reply && messages.some((message) => message.type === "user" && message.time.created > reply.time.created))
        return
      request.system.push({
        type: "text",
        text: `The user stopped workflow run ${latest.id}. Do not relaunch it unless the user asks.`,
      })
    } catch (error) {
      console.error(`opencode-workflow: could not check stopped workflow runs for session ${request.sessionID}`, error)
    }
  })

  const content = await readFile(skillPath, "utf8")
  await ctx.skill.transform((skills) =>
    skills.add({
      id: Skill.ID.make("workflow-authoring"),
      name: Skill.Name.make("workflow-authoring"),
      description: "Author dynamic JavaScript workflows for an explicitly requested multi-agent task.",
      path: Skill.Info.fields.path.make(skillPath),
      content,
    }),
  )
  await ctx.command.transform((commands) =>
    commands.add({
      name: "workflow",
      description: "Author, run, or replay a dynamic workflow",
      execute: async ({ sessionID, prompt, delivery }) => {
        await ctx.session.prompt({
          ...prompt,
          sessionID,
          delivery,
          text: `${prompt.text}\n\nUse the workflow-authoring skill and the workflow_run tool for this explicit request.`,
        })
      },
    }),
  )

  const subscription = new AbortController()
  void (async () => {
    for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: subscription.signal })) {
      if (event.type !== "session.deleted") continue
      try {
        await removeAll(await scan(`${prefix}${event.data.sessionID}/`, "key"))
      } catch (error) {
        console.error(`opencode-workflow: could not delete workflow data for session ${event.data.sessionID}`, error)
      }
    }
  })().catch((error) => {
    if (!subscription.signal.aborted) console.error("opencode-workflow: stopped watching for deleted sessions", error)
  })
  return () => subscription.abort()
}

export default Plugin.define({ id, setup })
