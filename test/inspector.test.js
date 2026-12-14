import assert from "node:assert/strict"
import { test } from "node:test"
import {
  active,
  childSearch,
  deletable,
  elapsed,
  findChild,
  groupPhases,
  logText,
  pausable,
  progress,
  replayable,
  step,
  stoppable,
  visible,
} from "../src/inspector-state.js"

test("formats elapsed time and progress for the status line", () => {
  assert.equal(elapsed(0, 999), "0s")
  assert.equal(elapsed(0, 59_999), "59s")
  assert.equal(elapsed(0, 60_000), "1m 0s")
  assert.equal(elapsed(0, 3_725_000), "62m 5s")
  // Clock skew between server start time and the local clock must not show negative time.
  assert.equal(elapsed(5_000, 0), "0s")
  assert.equal(progress(2, 5), "2/5 agents completed")
})

test("treats running, paused and awaiting-approval runs as active", () => {
  assert.equal(active({ status: "running" }), true)
  assert.equal(active({ status: "paused" }), true)
  assert.equal(active({ status: "awaiting approval" }), true)
  for (const status of ["completed", "failed", "stopped"]) assert.equal(active({ status }), false)
  assert.equal(active(undefined), false)
})

test("groups calls under declared phases in order and appends undeclared phases", () => {
  const calls = [
    { index: 0, phase: "Verify" },
    { index: 1, phase: "Extra" },
    { index: 2, phase: "Summarize" },
    { index: 3, phase: "Verify" },
  ]
  const phases = groupPhases({ meta: { phases: [{ title: "Summarize" }, { title: "Verify" }, { title: "Empty" }] }, calls })
  assert.deepEqual(
    phases.map((phase) => [phase.title, phase.calls.map((call) => call.index)]),
    [
      ["Summarize", [2]],
      ["Verify", [0, 3]],
      ["Empty", []],
      ["Extra", [1]],
    ],
  )
  assert.deepEqual(groupPhases(undefined), [])
})

test("steps through rows and clamps at both ends", () => {
  const items = ["a", "b", "c"]
  assert.equal(step(items, "a", 1), "b")
  assert.equal(step(items, "c", 1), "c")
  assert.equal(step(items, "a", -1), "a")
  assert.equal(step(items, "b", 10), "c")
  assert.equal(step(items, "c", -10), "a")
  // Nothing selected yet: down picks the first row.
  assert.equal(step(items, undefined, 1), "a")
  assert.equal(step([], undefined, 1), undefined)
})

test("windows long lists so the selected row stays visible", () => {
  const items = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]
  assert.deepEqual(visible(items, 0, 3), [0, 1, 2])
  assert.deepEqual(visible(items, 2, 3), [0, 1, 2])
  assert.deepEqual(visible(items, 3, 3), [1, 2, 3])
  assert.deepEqual(visible(items, 9, 3), [7, 8, 9])
  assert.deepEqual(visible(items, "missing", 3), [0, 1, 2])
  assert.deepEqual(visible([0, 1], 1, 3), [0, 1])
})

test("enables replay only for finished replayable runs and stop only for active runs with a job", () => {
  const meta = { replayable: true }
  assert.equal(Boolean(replayable({ status: "completed", meta })), true)
  assert.equal(Boolean(replayable({ status: "failed", meta })), true)
  assert.equal(Boolean(replayable({ status: "stopped", meta })), true)
  assert.equal(Boolean(replayable({ status: "paused", meta })), false)
  assert.equal(Boolean(replayable({ status: "stopped", meta: {} })), false)
  assert.equal(Boolean(replayable({ status: "running", meta })), false)
  assert.equal(Boolean(replayable({ status: "awaiting approval", meta })), false)
  assert.equal(Boolean(replayable({ status: "completed", meta: { replayable: false } })), false)
  assert.equal(Boolean(replayable({ status: "completed", meta: {} })), false)
  assert.equal(Boolean(replayable(undefined)), false)

  assert.equal(Boolean(stoppable({ status: "running", jobID: "job_1", meta })), true)
  assert.equal(Boolean(stoppable({ status: "awaiting approval", jobID: "job_1", meta })), true)
  assert.equal(Boolean(stoppable({ status: "paused", jobID: "job_1", meta })), true)
  // Foreground and background runs get a jobID once OpenCode starts the execute call; before that, nothing to cancel.
  assert.equal(Boolean(stoppable({ status: "running", meta })), false)
  assert.equal(Boolean(stoppable({ status: "completed", jobID: "job_1", meta })), false)
  assert.equal(Boolean(stoppable(undefined)), false)

  // Deleting an active run would orphan its records; remove() refuses it server-side too.
  assert.equal(deletable({ status: "completed", meta }), true)
  assert.equal(deletable({ status: "failed", meta }), true)
  assert.equal(deletable({ status: "stopped", meta }), true)
  assert.equal(deletable({ status: "running", jobID: "job_1", meta }), false)
  assert.equal(deletable({ status: "awaiting approval", meta }), false)
  assert.equal(deletable({ status: "paused", meta }), false)
  assert.equal(deletable(undefined), false)
})

test("pauses running runs of any kind and resumes paused ones", () => {
  assert.equal(pausable({ status: "running", meta: {} }), true)
  assert.equal(pausable({ status: "paused", meta: {} }), true)
  for (const status of ["awaiting approval", "completed", "failed", "stopped"])
    assert.equal(pausable({ status }), false)
  assert.equal(pausable(undefined), false)
})

test("finds the child session by its full title when two calls share a label", () => {
  // Same shape as index.js: `${label.slice(0, 90)} [${run.id}:${input.index}]`
  const first = "Review [docs] [run_1:1]"
  const second = "Review [docs] [run_1:11]"
  assert.equal(childSearch(first), "run_1:1")
  assert.equal(childSearch(second), "run_1:11")
  // A substring search for "run_1:1" also returns run_1:11, so the exact title must decide.
  const children = [
    { id: "ses_b", title: second },
    { id: "ses_a", title: first },
  ]
  assert.equal(findChild(children, first).id, "ses_a")
  assert.equal(findChild(children, second).id, "ses_b")
  assert.equal(findChild(children, "Review [docs] [run_1:2]"), undefined)
})

test("renders the run log with the error last and a placeholder when empty", () => {
  const run = {
    logs: [
      { phase: "Summarize", message: "started" },
      { phase: "Verify", message: "checked 3 files" },
    ],
    error: "Workflow agent call limit reached.",
  }
  assert.equal(logText(run), "Summarize: started\nVerify: checked 3 files\nWorkflow agent call limit reached.")
  assert.equal(logText({ logs: [] }), "No log entries yet.")
  assert.equal(logText(undefined), "No log entries yet.")
})
