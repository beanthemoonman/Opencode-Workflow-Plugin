import { useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, createResource, createSignal, For, onCleanup, Show } from "solid-js"
import { Workflow } from "./rpc.js"

const active = (run) => run?.status === "running" || run?.status === "awaiting approval"
const elapsed = (start, end) => {
  const seconds = Math.max(0, Math.floor((end - start) / 1000))
  const minutes = Math.floor(seconds / 60)
  return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`
}
const progress = (done, total) => `${done}/${total} agents completed`
const compact = new Intl.NumberFormat(undefined, { notation: "compact" })
const asText = (value) => (typeof value === "string" ? value : JSON.stringify(value, null, 2))
const summarize = (model) => (typeof model === "string" ? model : (model?.id ?? model?.modelID))
const color = (theme, status) => {
  if (status === "completed") return theme.text.feedback.success.base
  if (status === "failed") return theme.text.feedback.error.base
  if (status === "running") return theme.text.feedback.info.base
  return theme.text.muted
}

// Coalesce bursts of checkpoints. The active-only refresh also covers a missed background receipt.
function watch(ctx, rpc, sessionID, callback) {
  let timer
  const refresh = () => {
    if (timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      callback()
    }, 120)
  }
  onCleanup(
    rpc.events.on("updated", (event) => {
      if (event.data.sessionID === sessionID()) refresh()
    }),
  )
  onCleanup(
    ctx.data.on("session.status", (event) => {
      if (event.data.sessionID === sessionID()) refresh()
    }),
  )
  onCleanup(ctx.data.on("server.connected", refresh))
  onCleanup(() => clearTimeout(timer))
}

function useClock(enabled, refresh) {
  const [now, setNow] = createSignal(Date.now())
  createEffect(() => {
    if (!enabled()) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    const fallback = setInterval(refresh, 3000)
    onCleanup(() => clearInterval(timer))
    onCleanup(() => clearInterval(fallback))
  })
  return now
}

export function setup(ctx) {
  const rpc = ctx.client.rpc(Workflow)
  const session = () => {
    const route = ctx.ui.router.current()
    return route.type === "session" ? route.sessionID : undefined
  }
  const options = (sessionID) => ({ location: ctx.data.session.get(sessionID)?.location ?? ctx.location })
  const open = (sessionID, runID) => {
    ctx.ui.dialog.show(() => <Inspector {...{ ctx, rpc, sessionID, runID }} options={options(sessionID)} />)
    ctx.ui.dialog.set({ size: "xlarge", centered: true })
  }
  ctx.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "workflow.runs",
        title: "Workflows",
        description: "Inspect, save, stop, and replay workflow runs",
        group: "Workflows",
        palette: true,
        slash: { name: "workflows" },
        enabled: () => Boolean(session()),
        run() {
          const id = session()
          if (id) open(id)
        },
      },
    ],
  }))
  ctx.ui.slot({
    append: "session.composer.top",
    render: (props) => (
      <Show when={props.sessionID} keyed>
        {(sessionID) => <Status {...{ ctx, rpc, sessionID, open }} options={options(sessionID)} />}
      </Show>
    ),
  })
}

function Status(props) {
  const [result, { refetch }] = createResource(() =>
    props.rpc.list({ sessionID: props.sessionID, activeOnly: true }, props.options).catch(() => undefined),
  )
  const run = () => result.latest?.runs[0]
  const now = useClock(() => Boolean(run()), refetch)
  watch(props.ctx, props.rpc, () => props.sessionID, refetch)
  return (
    <Show when={run()}>
      {(current) => (
        <box paddingX={1} flexShrink={0} onMouseUp={() => props.open(props.sessionID, current().id)}>
          <text fg={color(props.ctx.theme, current().status)} truncate wrapMode="none">
            {`Workflow: ${current().meta.name} · ${current().status} · ${[
              current().progress?.phase,
              current().progress?.total ? progress(current().progress.completed, current().progress.total) : undefined,
              current().progress?.queued ? `${current().progress.queued} queued` : undefined,
              elapsed(current().startedAt, now()),
              "/workflows",
            ]
              .filter(Boolean)
              .join(" · ")}`}
          </text>
        </box>
      )}
    </Show>
  )
}

function Inspector(props) {
  const { ctx, rpc, sessionID, options } = props
  const theme = ctx.theme
  const dimensions = useTerminalDimensions()
  const [runID, setRunID] = createSignal(props.runID)
  const [selectedRun, setSelectedRun] = createSignal(props.runID)
  const [phaseID, setPhaseID] = createSignal()
  const [agentID, setAgentID] = createSignal()
  const [pane, setPane] = createSignal("phases")
  const [detail, setDetail] = createSignal()
  const [message, setMessage] = createSignal()
  const [busy, setBusy] = createSignal(false)
  let scroll
  const report = (error) => setMessage(String(error?.message ?? error))
  const read = (promise) =>
    promise.catch((error) => {
      report(error)
      return undefined
    })
  const input = (id = runID()) => ({ sessionID, runId: id })
  const [listed, list] = createResource(() => read(rpc.list({ sessionID }, options)))
  const [loaded, runResource] = createResource(runID, (id) => read(rpc.get(input(id), options)))
  const run = () => (loaded.latest?.id === runID() ? loaded.latest : undefined)
  const rows = createMemo(() => [
    ...(listed.latest?.runs ?? []).map((run) => ({ key: run.id, run })),
    ...(listed.latest?.workflows ?? []).map((name) => ({ key: `saved:${name}`, name })),
  ])
  const currentRow = () => rows().find((row) => row.key === selectedRun()) ?? rows()[0]
  const phases = createMemo(() => {
    const groups = new Map((run()?.meta.phases ?? []).map((phase) => [phase.title, { ...phase, calls: [] }]))
    for (const call of run()?.calls ?? []) {
      if (!groups.has(call.phase)) groups.set(call.phase, { title: call.phase, calls: [] })
      groups.get(call.phase).calls.push(call)
    }
    return [...groups.values()]
  })
  const phase = () => phases().find((entry) => entry.title === phaseID()) ?? phases()[0]
  const calls = () => phase()?.calls ?? []
  const call = () => calls().find((entry) => entry.index === agentID()) ?? calls()[0]
  const [activity, activityResource] = createResource(
    () => detail() === "agent" && call()?.childTitle,
    async (title) => {
      const children = await ctx.client.session.list({
        parentID: sessionID,
        search: title.slice(title.lastIndexOf("[") + 1, -1),
      })
      const child = children.data.find((entry) => entry.title === title)
      if (!child) return { title }
      const messages = await ctx.client.session.context({ sessionID: child.id })
      const steps = messages.filter((message) => message.type === "assistant")
      const usage = steps.flatMap((step) => (step.tokens ? [step.tokens] : []))
      return {
        title,
        child,
        tokens: usage.length
          ? usage.reduce(
              (sum, item) => sum + item.input + item.output + item.reasoning + item.cache.read + item.cache.write,
              0,
            )
          : undefined,
        tools: steps.flatMap((step) => step.content.filter((part) => part.type === "tool")),
      }
    },
  )
  const child = () => {
    if (activity.error) return undefined
    const value = activity.latest
    return value?.title === call()?.childTitle ? value : undefined
  }
  const refresh = () => {
    if (runID()) void runResource.refetch()
    else void list.refetch()
    if (detail() === "agent" && !activity.loading) void activityResource.refetch()
  }
  watch(ctx, rpc, () => sessionID, refresh)
  const now = useClock(() => active(run()) || rows().some((row) => active(row.run)), refresh)
  const showRun = (id) => {
    if (id) setSelectedRun(id)
    setRunID(id)
    setPhaseID(undefined)
    setAgentID(undefined)
    setPane("phases")
    setDetail(undefined)
    setMessage(undefined)
  }
  const action = async (fn) => {
    if (busy()) return
    setBusy(true)
    setMessage(undefined)
    try {
      await fn()
    } catch (error) {
      report(error)
    } finally {
      setBusy(false)
    }
  }
  const prompt = (text) => ctx.client.session.prompt({ sessionID, text })
  const openSaved = (name) =>
    action(async () => {
      const value = await ctx.ui.dialog.prompt({
        title: `Run ${name}`,
        description: "Optional JSON arguments",
        value: "",
      })
      if (value === undefined) return
      try {
        const source = { name, ...(value.trim() ? { args: JSON.parse(value) } : {}) }
        await prompt(`Run the saved workflow. Call workflow_run with ${JSON.stringify(source)}.`)
      } catch (error) {
        await ctx.ui.dialog.alert({ title: "Could not run workflow", message: String(error.message ?? error) })
      }
    })
  const openRow = (row) => {
    if (row?.run) showRun(row.run.id)
    if (row?.name) void openSaved(row.name)
  }
  const choosePhase = (entry) => {
    setPhaseID(entry.title)
    setAgentID(undefined)
  }
  const openAgent = (entry) => {
    setAgentID(entry.index)
    setPane("agents")
    setDetail("agent")
    scroll?.scrollTo(0)
  }
  const back = () => {
    if (detail()) return void setDetail(undefined)
    if (runID()) {
      showRun(undefined)
      refresh()
      return
    }
    ctx.ui.dialog.clear()
  }
  const move = (offset) => {
    const step = (items, current) => items[Math.max(0, Math.min(items.length - 1, items.indexOf(current) + offset))]
    if (detail() && detail() !== "agent") return void scroll?.scrollBy(offset)
    if (!runID()) return void setSelectedRun(step(rows(), currentRow())?.key)
    if (pane() === "phases") {
      const next = step(phases(), phase())
      if (next !== undefined && next !== phase()) choosePhase(next)
      return
    }
    const next = step(calls(), call())
    if (next === undefined) return
    setAgentID(next.index)
    scroll?.scrollTo(0)
  }
  const enter = () => {
    if (!runID()) return openRow(currentRow())
    if (detail()) return
    if (pane() === "phases" && calls().length) return void setPane("agents")
    if (call()) openAgent(call())
  }
  const selected = () => (runID() ? run() : currentRow()?.run)
  const replayable = () => selected()?.meta.replayable && !active(selected())
  const stoppable = () => active(selected()) && selected()?.jobID
  const deletable = () => selected() && !active(selected())
  const commands = () => [
    { bind: "up", run: () => move(-1) },
    { bind: "down", run: () => move(1) },
    { bind: "pageup", run: () => (detail() ? scroll?.scrollBy(-height()) : move(-height())) },
    { bind: "pagedown", run: () => (detail() ? scroll?.scrollBy(height()) : move(height())) },
    { bind: "return", run: enter },
    { bind: "right", run: enter },
    { bind: "left", run: () => (!detail() && pane() === "agents" ? void setPane("phases") : back()) },
    { bind: "escape", run: back },
    {
      bind: "s",
      enabled: Boolean(selected()) && !busy(),
      run: () =>
        action(async () => {
          const result = await rpc.save(input(selected().id), options)
          setMessage(`Saved: ${result.path}`)
          void list.refetch()
        }),
    },
    {
      bind: "r",
      enabled: Boolean(replayable()) && !busy(),
      run: () =>
        action(async () => {
          await prompt(`Replay workflow run ${selected().id} with workflow_run and resumeFromRunId.`)
          ctx.ui.dialog.clear()
        }),
    },
    {
      bind: "x",
      enabled: Boolean(stoppable()) && !busy(),
      run: () =>
        action(async () => {
          await ctx.client.experimental.job.cancel({ id: selected().jobID })
          refresh()
        }),
    },
    {
      bind: "d",
      enabled: Boolean(deletable()) && !busy(),
      run: () =>
        action(async () => {
          const target = selected()
          const confirmed = await ctx.ui.dialog.confirm({
            title: "Delete workflow run",
            message: `Delete ${target.meta.name} with its stored prompts, results, and logs? This can't be undone.`,
            label: { confirm: "Delete" },
          })
          if (!confirmed) return
          await rpc.remove(input(target.id), options)
          if (runID()) showRun(undefined)
          void list.refetch()
        }),
    },
    { bind: "v", enabled: Boolean(run()), run: () => setDetail("source") },
    { bind: "l", enabled: Boolean(run()), run: () => setDetail("log") },
  ]
  ctx.keymap.layer(() => ({ mode: "modal", priority: 100, commands: commands() }))

  const height = () => Math.max(3, Math.min(36, dimensions().height - 13))
  const narrow = () => dimensions().width < 85
  const duration = (entry) =>
    entry?.startedAt && (entry.finishedAt || active(entry))
      ? elapsed(entry.startedAt, entry.finishedAt ?? now())
      : undefined
  const detailText = () => {
    if (detail() === "source") return run()?.source
    if (detail() === "log")
      return (
        [...(run()?.logs ?? []).map((item) => `${item.phase}: ${item.message}`), run()?.error]
          .filter(Boolean)
          .join("\n") || "No log entries yet."
      )
    return undefined
  }
  const Row = (props) => (
    <box
      flexDirection="row"
      gap={1}
      backgroundColor={props.focused ? theme.background.raised.high : undefined}
      onMouseUp={props.onClick}
    >
      <text fg={props.focused ? theme.text.base : theme.text.muted} flexShrink={0}>
        {props.focused ? "›" : " "}
      </text>
      <text
        fg={props.status ? color(theme, props.status) : theme.text.base}
        flexGrow={1}
        flexBasis={0}
        truncate
        wrapMode="none"
      >
        {props.title}
      </text>
      <Show when={props.meta}>
        <text fg={theme.text.muted} truncate wrapMode="none" flexShrink={0}>
          {props.meta}
        </text>
      </Show>
    </box>
  )
  const visible = (items, selected, limit = height()) => {
    const start = Math.max(0, items.indexOf(selected) - limit + 1)
    return items.slice(start, start + limit)
  }
  const phaseRows = () => (
    <For each={visible(phases(), phase())}>
      {(entry) => (
        <Row
          title={entry.title}
          meta={`${entry.calls.filter((item) => item.status === "completed").length}/${entry.calls.length}`}
          focused={phase()?.title === entry.title}
          onClick={() => {
            choosePhase(entry)
            setPane(entry.calls.length ? "agents" : "phases")
          }}
        />
      )}
    </For>
  )
  const agentRows = () => (
    <For each={visible(calls(), call())}>
      {(entry) => (
        <Row
          title={entry.label}
          meta={
            detail()
              ? undefined
              : [entry.status, summarize(entry.model), entry.cached ? "reused" : duration(entry)]
                  .filter(Boolean)
                  .join(" · ")
          }
          focused={call()?.index === entry.index && pane() === "agents"}
          onClick={() => openAgent(entry)}
          status={entry.status}
        />
      )}
    </For>
  )

  return (
    <box flexDirection="column" paddingX={2} paddingY={1} gap={1}>
      <box>
        <text fg={theme.text.base} truncate wrapMode="none">
          {run()?.meta.name ?? "Dynamic workflows"}
        </text>
        <text fg={theme.text.muted} truncate wrapMode="none">
          {run()
            ? [
                run().status,
                progress(run().calls.filter((entry) => entry.status === "completed").length, run().calls.length),
                duration(run()),
              ]
                .filter(Boolean)
                .join(" · ")
            : `${rows().filter((entry) => entry.run?.status === "completed").length} completed`}
        </text>
        <Show when={run()}>
          <text fg={theme.text.muted} truncate wrapMode="none">
            {run()?.meta.description}
          </text>
        </Show>
      </box>
      <Show when={!runID()}>
        <box flexDirection="column">
          <For each={visible(rows(), currentRow())}>
            {(entry) => (
              <Row
                title={entry.run?.meta.name ?? entry.name}
                meta={
                  entry.run
                    ? [
                        entry.run.status,
                        entry.run.progress && `${entry.run.progress.total} agents`,
                        duration(entry.run),
                      ]
                        .filter(Boolean)
                        .join(" · ")
                    : "saved script"
                }
                focused={currentRow()?.key === entry.key}
                onClick={() => openRow(entry)}
                status={entry.run?.status}
              />
            )}
          </For>
          <Show when={!rows().length}>
            <text fg={theme.text.muted}>{listed.loading ? "Loading…" : "No workflow runs or saved scripts."}</text>
          </Show>
        </box>
      </Show>
      <Show when={runID() && !run()}>
        <text fg={theme.text.muted}>{loaded.loading ? "Loading run…" : "Run unavailable."}</text>
      </Show>
      <Show when={run()}>
        <Show when={!detail()}>
          <box flexDirection="row" gap={2}>
            <Show when={!narrow() || pane() === "phases"}>
              <box flexDirection="column" width={narrow() ? "100%" : 25}>
                <text fg={theme.text.muted}>Phases</text>
                {phaseRows()}
              </box>
            </Show>
            <Show when={!narrow() || pane() === "agents"}>
              <box flexDirection="column" flexGrow={1} flexBasis={0}>
                <text
                  fg={theme.text.muted}
                  truncate
                  wrapMode="none"
                >{`${phase()?.title ?? "Workflow"} · ${calls().length} agents`}</text>
                {agentRows()}
                <Show when={!calls().length}>
                  <text fg={theme.text.muted}>No agent calls yet.</text>
                </Show>
              </box>
            </Show>
          </box>
        </Show>
        <Show when={detail()} keyed>
          {(section) => (
            <box flexDirection="row" gap={2}>
              <Show when={section === "agent" && !narrow()}>
                <box flexDirection="column" width={32}>
                  <text fg={theme.text.muted} truncate wrapMode="none">
                    {phase()?.title}
                  </text>
                  {agentRows()}
                </box>
              </Show>
              <scrollbox
                flexGrow={1}
                flexBasis={0}
                height={height()}
                ref={(value) => {
                  scroll = value
                }}
              >
                <Show
                  when={section === "agent"}
                  fallback={
                    <box gap={1}>
                      <text fg={theme.text.muted}>{section === "source" ? "Workflow source" : "Run log"}</text>
                      <text fg={theme.text.base}>{detailText()}</text>
                    </box>
                  }
                >
                  <box flexDirection="column" gap={1}>
                    <box>
                      <text fg={theme.text.base}>{call()?.label}</text>
                      <text fg={color(theme, call()?.status)}>
                        {[
                          call()?.status,
                          summarize(child()?.child?.model ?? call()?.model),
                          child()?.tokens !== undefined ? `${compact.format(child().tokens)} tokens` : undefined,
                          call()?.cached ? "reused from an earlier run" : duration(call()),
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </text>
                    </box>
                    <text fg={theme.text.muted}>Prompt</text>
                    <text fg={theme.text.base}>{call()?.prompt ?? "Prompt was not recorded for this run."}</text>
                    <text fg={theme.text.muted}>Activity</text>
                    <text fg={theme.text.base}>
                      {child()?.tools?.length
                        ? child()
                            .tools.map((tool) => `${tool.name} · ${tool.state.status}`)
                            .join("\n")
                        : "No tool activity available."}
                    </text>
                    <text fg={theme.text.muted}>Outcome</text>
                    <text fg={theme.text.base}>{call()?.error ?? asText(call()?.value) ?? "No outcome yet."}</text>
                  </box>
                </Show>
              </scrollbox>
            </box>
          )}
        </Show>
      </Show>
      <Show when={message()}>
        <text fg={theme.text.base} truncate wrapMode="none">
          {message()}
        </text>
      </Show>
      <text fg={theme.text.muted} wrapMode="word">
        {[
          detail() === "agent" ? "↑/↓ agent · PgUp/PgDn scroll" : detail() ? "↑/↓ scroll" : "↑/↓ navigate · Enter view",
          !detail() && pane() === "agents" && "← phases",
          selected() && "s save",
          replayable() && "r replay",
          stoppable() && "x stop",
          deletable() && "d delete",
          run() && "v source · l log",
          runID() ? "Esc back" : "Esc close",
        ]
          .filter(Boolean)
          .join(" · ")}
      </text>
    </box>
  )
}
