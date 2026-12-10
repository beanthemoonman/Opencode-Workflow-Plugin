import { Workflow } from "./rpc.js"

/** @satisfies {import('@opencode/plugin/tui').Plugin.Definition} */
const plugin = {
  id: "opencode-workflow",
  setup(ctx) {
    const session = () => {
      const route = ctx.ui.router.current()
      return route.type === "session" ? route.sessionID : undefined
    }
    ctx.keymap.layer(() => ({
      commands: [
        {
          id: "workflow.runs",
          title: "Workflows",
          description: "Inspect, save, stop, and replay workflow runs",
          group: "Workflows",
          palette: true,
          slash: { name: "workflows" },
          enabled: () => Boolean(session()),
          async run() {
            const sessionID = session()
            if (!sessionID) return
            const rpc = ctx.client.rpc(Workflow)
            const options = { location: ctx.location }
            const dialog = ctx.ui.dialog
            try {
              const listed = await rpc.list({ sessionID }, options)
              const selected = await dialog.select({
                title: "Workflows",
                options: [
                  ...listed.runs.map((run) => ({
                    title: run.meta.name,
                    description: run.status,
                    value: { runId: run.id },
                    category: "Runs",
                  })),
                  ...listed.workflows.map((name) => ({ title: name, value: { name }, category: "Saved workflows" })),
                ],
              })
              if (!selected) return
              if (selected.name) {
                const args = await dialog.prompt({
                  title: `Run ${selected.name}`,
                  description: "Optional JSON arguments",
                  value: "",
                })
                if (args === undefined) return
                const input = { name: selected.name, ...(args.trim() ? { args: JSON.parse(args) } : {}) }
                await ctx.client.session.prompt({
                  sessionID,
                  text: `Run the saved workflow. Call workflow_run with ${JSON.stringify(input)}.`,
                })
                return
              }
              const input = { sessionID, runId: selected.runId }
              const run = await rpc.get(input, options)
              const active = ["awaiting approval", "running"].includes(run.status)
              const action = await dialog.select({
                title: `${run.meta.name} · ${run.status}`,
                options: [
                  { title: "View progress", value: "progress", description: `${run.calls.length} agent calls` },
                  { title: "View source", value: "source" },
                  { title: "Save to project", value: "save" },
                  { title: "Replay completed calls", value: "resume", disabled: active || !run.meta.replayable },
                  { title: "Stop background workflow", value: "stop", disabled: !active || !run.jobID },
                ],
              })
              if (action === "source") await dialog.alert({ title: run.sha256, message: run.source })
              if (action === "progress") {
                const entry = await dialog.select({
                  title: `${run.meta.name} · ${run.calls.length} agent calls`,
                  options: [
                    ...run.calls.map((call) => ({
                      title: call.label,
                      category: call.phase,
                      description: `${call.status}${call.cached ? " (cached)" : ""}`,
                      value: call,
                    })),
                    { title: "Run log", value: "log" },
                  ],
                })
                if (entry === "log") {
                  const logs = run.logs.map((log) => `${log.phase}: ${log.message}`)
                  await dialog.alert({
                    title: run.meta.name,
                    message: [...logs, run.error].filter(Boolean).join("\n") || "No log entries yet.",
                  })
                } else if (entry) {
                  const result =
                    entry.error ??
                    (typeof entry.value === "string" ? entry.value : JSON.stringify(entry.value, null, 2))
                  await dialog.alert({ title: entry.label, message: result ?? entry.status })
                }
              }
              if (action === "save")
                await dialog.alert({ title: "Workflow saved", message: (await rpc.save(input, options)).path })
              if (action === "resume")
                await ctx.client.session.prompt({
                  sessionID,
                  text: `Replay workflow run ${run.id} with workflow_run and resumeFromRunId.`,
                })
              if (action === "stop") await ctx.client.experimental.job.cancel({ id: run.jobID })
            } catch (error) {
              await dialog.alert({ title: "Workflows", message: String(error.message ?? error) })
            }
          },
        },
      ],
    }))
  },
}

export default plugin
