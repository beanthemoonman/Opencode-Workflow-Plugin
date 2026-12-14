# Workflow authoring

Use this skill when the user explicitly asks for a workflow, including in a follow-up turn. Scout first to find the actual work list, then write one small JavaScript script for the work that benefits from independent agents. Pass it inline to `workflow_run` as `script`. Use `name` or `scriptPath` to run a saved workflow. Pass structured input as JSON `args`, not a string containing JSON.

Start scripts with a literal `export const meta`. `name` is a lowercase slug, `description` is one line, and `phases` optionally lists titles and details shown before launch. `replayable: true` opts into read-only replay: use `agent()` for all external access; the runner selects the plugin's read-only `workflow-reader`. Omit it for workflows that can change anything. Saved scripts are in `.opencode/workflows/` and editable as normal JavaScript files.

```js
export const meta = {
  name: 'map-subsystems',
  description: 'Map project subsystems and verify the summaries',
  replayable: true,
  phases: [{ title: 'Map' }, { title: 'Verify' }],
}

const summaries = await pipeline(args,
  (directory) => agent(`Summarize ${directory} and cite source paths.`, { phase: 'Map', label: directory }),
  (summary, directory) => agent(`Check this summary against ${directory}:\n${summary}`, { phase: 'Verify', label: directory }),
)
await log(`${summaries.filter((item) => item !== null).length} verified`)
return summaries
```

- `agent(prompt, { agent, model, label, schema, phase, retries })` returns text or a validated structure. `agentType` also maps to OpenCode's `agent`. In replayable scripts, omit `agent`; the runtime uses `workflow-reader` and treats `explore` as an alias for it. A direct call throws on failure; helpers retain failed slots as `null` and log partial failures. If branches fail and no agent returns a result, the workflow fails with the first error. Calls past the plugin's `maximumCalls` limit (default 100) fail the same way, and the run logs that calls were skipped.
- `pipeline(items, ...stages)` advances each item independently. Each stage receives `(previous, originalItem, index)`. Use it when later stages only need that item's result.
- `parallel(thunks)` waits for the whole group in input order. Use it when a later step needs every result, such as to deduplicate or synthesize. Skip failed slots explicitly; report missing coverage.
- `phase(title)` sets the default for future calls. Inside parallel branches pass `phase` per call to avoid sharing mutable phase state. `await log(message)` adds a progress entry.
- Choose a clear stopping condition and size the fan-out to the request. Scout → verify → synthesize is usually enough. Use independent perspectives when they can catch different mistakes.
- `/workflows` shows the SHA-256 revision, source, and per-call status. To replay, pass `resumeFromRunId`. To replay an edited script pass both that ID and the updated `script`, `name`, or `scriptPath`. With unchanged source, every matching completed call is reused; after an edit, the first cache miss starts live work and subsequent calls also run live. If the user stopped a run, don't relaunch it unless they ask.
- After a run finishes, handle follow-up requests directly. Call `workflow_run` again only if the user asks to run, rerun, or replay a workflow.
