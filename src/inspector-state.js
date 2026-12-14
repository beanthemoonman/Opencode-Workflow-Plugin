// Pure inspector logic, kept free of Solid and JSX so node:test can import it.

export const active = (run) =>
  run?.status === "running" || run?.status === "paused" || run?.status === "awaiting approval"

export const elapsed = (start, end) => {
  const seconds = Math.max(0, Math.floor((end - start) / 1000))
  const minutes = Math.floor(seconds / 60)
  return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`
}

export const progress = (done, total) => `${done}/${total} agents completed`

// Declared phases keep their order; calls in undeclared phases append new groups.
export const groupPhases = (run) => {
  const groups = new Map((run?.meta.phases ?? []).map((phase) => [phase.title, { ...phase, calls: [] }]))
  for (const call of run?.calls ?? []) {
    if (!groups.has(call.phase)) groups.set(call.phase, { title: call.phase, calls: [] })
    groups.get(call.phase).calls.push(call)
  }
  return [...groups.values()]
}

export const step = (items, current, offset) =>
  items[Math.max(0, Math.min(items.length - 1, items.indexOf(current) + offset))]

export const visible = (items, selected, limit) => {
  const start = Math.max(0, items.indexOf(selected) - limit + 1)
  return items.slice(start, start + limit)
}

export const replayable = (run) => run?.meta.replayable && !active(run)
export const stoppable = (run) => active(run) && run?.jobID
export const pausable = (run) => run?.status === "running" || run?.status === "paused"
export const deletable = (run) => Boolean(run) && !active(run)

// Child titles end in "[runId:index]"; search on that suffix, then match the full title.
export const childSearch = (title) => title.slice(title.lastIndexOf("[") + 1, -1)
export const findChild = (children, title) => children.find((entry) => entry.title === title)

export const logText = (run) =>
  [...(run?.logs ?? []).map((item) => `${item.phase}: ${item.message}`), run?.error].filter(Boolean).join("\n") ||
  "No log entries yet."
