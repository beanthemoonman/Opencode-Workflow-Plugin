# OpenCode Workflow Plugin

Author a JavaScript script for a multi-agent task, run it in OpenCode’s native Code Mode, and save useful scripts for reuse. Read-only workflows can replay the completed prefix of a previous run, including after you edit the script.

![The /workflows dialog for a running workflow, showing each phase's progress and the status and duration of every agent in the Gather phase](docs/images/workflows-dialog.png)

## Install locally

Use OpenCode **2.4.6 through 2.7.x** and Node **22.19 or newer** for npm commands. From this repository, run `npm ci`. Add the plugin directory to the `opencode.jsonc` of a project where you want to use it:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["C:/development/opencode/Opencode-Workflow-Plugin"],
  "experimental": {
    "codemode_agents": true,
    "full_codemode": true,
  },
}
```

`codemode_agents` enables native agent calls. `full_codemode` enables background runs and targeted cancellation. Both flags are required. Without `codemode_agents`, every run fails at the start with an error that names the flag.

Use an agent and model with tool calling and permission to use Code Mode. OpenCode evaluates the `workflow_run` permission against `<name>@<source-sha256>` and still checks the permissions for the script’s tools and agents. If you already have a broad allow rule and want an approval for every run, add a final `workflow_run` rule with resource `*` and effect `ask`.

The plugin relies on experimental OpenCode APIs, so it only loads on OpenCode 2.4.6 through 2.x. Code Mode's `agent()` first shipped in 2.4.3, and on 2.4.3 through 2.4.5, stopping a background run leaves it stuck as running. On 2.8 or later the plugin loads, but it logs a warning because only 2.4.6 through 2.7.x are tested. CI runs the tests against 2.4.6, 2.5.1, 2.6.4, and 2.7.0 on every push, and against the latest OpenCode release on every push and every Monday. A failure on the latest leg is an early warning and doesn't block merges.

## Use it

1. In a session, enter `/workflow Map the documentation in docs and verify each summary`. The authoring skill guides OpenCode to scout the project and write a script for the work it finds.
2. Approve the run through OpenCode’s permission UI. The request carries the workflow description, declared phases, hash, and exact source. The run is also listed in `/workflows`, where you can inspect the source.
3. While a workflow runs, the status above the session prompt shows its phase, progress, and elapsed time. Click it to open that run, or use `/workflows` to browse the session's runs and saved scripts. Use **↑/↓** to select a run, phase, or agent, **Enter** to drill in, and **Esc** to go back. Agent details show the prompt, tool activity, outcome, and token usage where available.
4. Press **s** to save exact source as `.opencode/workflows/<name>.js`, **v** to view source, and **l** to view logs. Press **p** to pause a running workflow and again to resume it: agents already running finish, and queued agents wait until you resume. A paused run still counts as active, and pause doesn't survive an OpenCode restart. Use **x** to stop a run, foreground or background; on the next turn the model is told you stopped it and not to relaunch it unless you ask. Use **r** to replay a finished or stopped replayable run; non-replayable runs can't be restarted after a stop. Use `/workflow run <name>` or select the saved workflow to run it again. Saving won't overwrite an existing file.
5. Press **d** to delete a finished run with its stored prompts, results, and logs. Stop an active run first. A run that was replayed from a deleted run keeps its own copies of the reused results.

The `/workflow` command asks the session model to make the tool call. The plugin reads and executes the saved body itself; it doesn’t ask the model to rewrite the body for a rerun.

## Script contract

```js
export const meta = {
  name: "map-docs",
  description: "Summarize each documentation section and verify its summary",
  replayable: true,
  phases: [{ title: "Summarize" }, { title: "Verify" }],
}

return await pipeline(
  args?.directories ?? ["docs"],
  (directory) => agent(`Summarize ${directory} and cite paths.`, { phase: "Summarize", label: directory }),
  (summary, directory) =>
    agent(`Check this summary against ${directory}:\n${summary}`, { phase: "Verify", label: directory }),
)
```

`workflow_run` accepts one of `script`, `name`, or a project-relative `scriptPath` under `.opencode/workflows/`, plus optional JSON `args`, `background`, and `resumeFromRunId`. With only `resumeFromRunId`, it reuses the stored source and arguments. A new source and `resumeFromRunId` replay an edited workflow. Runs and results are stored by project, location, and session. Prompts and results can contain file contents. They are kept until you delete the run or the session; deleting a session removes its workflow data while OpenCode is running with the plugin loaded. SHA-256 identifies the exact source revision; replay matches individual calls by order and normalized inputs.

`agent()` supports OpenCode’s `agent`, `label`, `model`, `schema`, and `retries`, plus a workflow `phase`. `pipeline()` advances each item as soon as its previous stage finishes. `parallel()` waits for the full group and returns results in input order. Both helpers put `null` in a failed slot. `phase()` changes the default phase; use an explicit phase inside concurrent branches. `await log(text)` records a progress entry.

Replay is opt-in (`replayable: true`). Replayable scripts run their agents as the plugin’s read-only `workflow-reader`, and the parser rejects names that reach Code Mode’s tools, files, network, or clock, such as `tools`, `fetch`, `require`, `Date`, and `constructor`. That check catches mistakes in honest scripts and is not a sandbox, so read the source in the approval prompt before running a workflow you did not write. Relaunch in the same session to reuse completed calls. With unchanged source, every completed call whose prompt and options match is reused, even after a failed or interrupted one, so a stopped run restarts where it left off. After an edit, reuse ends at the first changed, failed, or unfinished call. Start a fresh run if you need fresh answers from changed project files. Workflows that change anything can be rerun from the saved source, but their results cannot be replayed.

The default limits are eight concurrent agents and 100 calls per run. A call past the limit throws like a failed call, so `parallel()` and `pipeline()` return `null` in its slot; the run keeps its result and logs that calls were skipped. Override them on the plugin entry with `options: { "concurrency": 16, "maximumCalls": 200 }` if needed. Nested workflows, per-agent restart controls, token budgets, and worktree isolation are outside this release.

## Verify

Run `npm test` for parser, file, argument, pipeline, and replay tests. Set `WORKFLOW_TEST_OPENCODE` to the absolute path of the OpenCode 2.7.0 executable to include the integration test. It starts an isolated OpenCode server and a local fake model, so it uses no provider account. The `./rpc` export exposes session-scoped `list`, `get`, `save`, `remove`, `pause`, `resume`, `stop`, and the `updated` event for other clients.
