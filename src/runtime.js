// This function is serialized into Code Mode; it must not close over host bindings.
export function helpers(nativeAgent, checkpoint, config) {
  let title = "Workflow"
  let count = 0
  let overflow = false
  let completed = 0
  let failures = 0
  let firstFailure
  let running = 0
  let lookups = Promise.resolve()
  let replay = config.resume
  const waiting = []

  async function agent(prompt, options = {}) {
    if (count >= config.maximumCalls) {
      overflow = true
      throw new Error("Workflow agent call limit reached.")
    }
    const index = count++
    const { phase = title, agentType, ...nativeOptions } = options
    if (agentType !== undefined && nativeOptions.agent === undefined) nativeOptions.agent = agentType
    if (config.readOnly) {
      if (
        nativeOptions.agent !== undefined &&
        nativeOptions.agent !== config.reader &&
        nativeOptions.agent !== "explore"
      ) {
        throw new Error("Replayable workflows select the read-only reader automatically. Omit the agent option.")
      }
      nativeOptions.agent = config.reader
    }
    const input = { index, phase, prompt, options: nativeOptions }
    // Serialize cache decisions in start order even when later agents complete first.
    const lookup = lookups.then(async () => {
      const result = await checkpoint({ action: "start", ...input, replay, queued: true })
      if (!result.hit && !config.continueReplay) replay = false
      return result
    })
    lookups = lookup.catch(() => {
      replay = false
    })
    const result = await lookup
    if (result.hit) {
      completed++
      return result.value
    }

    if (running >= config.concurrency) await new Promise((resolve) => waiting.push(resolve))
    else running++
    try {
      await checkpoint({ action: "dispatch", index })
      const options = result.childTitle ? { ...nativeOptions, label: result.childTitle } : nativeOptions
      const value = await nativeAgent(prompt, options).catch(async (error) => {
        await checkpoint({ action: "fail", index, message: String(error.message ?? error) })
        throw error
      })
      await checkpoint({ action: "complete", index, value })
      completed++
      return value
    } finally {
      const next = waiting.shift()
      if (next) next()
      else running--
    }
  }

  async function parallel(thunks) {
    if (!Array.isArray(thunks) || thunks.length > 4096) throw new Error("parallel expects at most 4096 callbacks.")
    return (await Promise.allSettled(thunks.map(async (run) => run()))).map((result) => {
      if (result.status === "fulfilled") return result.value
      failures++
      firstFailure ??= String(result.reason?.message ?? result.reason)
      return null
    })
  }

  function pipeline(items, ...stages) {
    if (!Array.isArray(items) || items.length > 4096) throw new Error("pipeline expects at most 4096 items.")
    return parallel(
      items.map((item, index) => async () => {
        let result = item
        for (const stage of stages) result = await stage(result, item, index)
        return result
      }),
    )
  }

  return {
    agent,
    parallel,
    pipeline,
    phase(value) {
      title = String(value)
    },
    log(message) {
      return checkpoint({ action: "log", phase: title, message: String(message) })
    },
    async finish() {
      // Keep the partial result: the completed calls already spent their tokens.
      if (overflow)
        await checkpoint({
          action: "log",
          phase: "Workflow",
          message: `Workflow agent call limit (${config.maximumCalls}) reached; some calls were skipped.`,
        })
      if (!failures) return
      const message = `${failures} workflow branch failure(s). First error: ${firstFailure}`
      if (!completed) throw new Error(message)
      await checkpoint({ action: "log", phase: "Workflow", message })
    },
  }
}

export const marker = /^\/\/ workflow-run ([a-f0-9-]{36})\r?\n/

// OpenCode defines `agent` in Code Mode only when experimental.codemode_agents is on; the server plugin cannot read flags.
const agentGuard = `if (typeof agent !== "function") throw new Error(${JSON.stringify(
  "Workflows need OpenCode's experimental.codemode_agents flag. Set it to true in opencode.jsonc and restart OpenCode.",
)})`

export function compileRun(workflow, run, config) {
  const settings = JSON.stringify({
    ...config,
    readOnly: workflow.meta.replayable === true,
    resume: Boolean(run.resumeFromRunId),
    continueReplay: run.continueReplay === true,
  })
  const args = run.args === undefined ? "undefined" : `JSON.parse(${JSON.stringify(JSON.stringify(run.args))})`
  const adapter = `(${helpers.toString()})(agent, (event) => tools.workflow_checkpoint({ ...event, runId: ${JSON.stringify(run.id)}, token: ${JSON.stringify(run.token)} }), ${settings})`
  return `// workflow-run ${run.id}\n${agentGuard}\nreturn await (async (workflow, args) => {\nconst result = await (async ({ agent, parallel, pipeline, phase, log }) => {\n${workflow.body}\n})(workflow)\nawait workflow.finish()\nreturn result\n})(${adapter}, ${args})`
}
