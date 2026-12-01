# Workflows

## What a workflow is

A workflow is a named, persistent execution plan the LLM creates before delegating multi-step work to sub-agents. It lives in the `workflows` table of the in-process SQLite store and is visible to both the LLM and the operator at any time.

A workflow has:
- A **name** — short human-readable label
- An ordered list of **steps**, each with a label and a status
- A **status** — `active`, `done`, `failed`, or `cancelled`

Steps have their own statuses: `pending`, `running`, `done`, `failed`, or `skipped`.

**A workflow is passive.** It has no session, no scheduler, and no driver, so it
advances only when a model calls a `workflow_*` tool inside a turn. That is what
separates it from a [goal](goal-sessions.md), which owns a session and wakes
itself on a timer. The axis is autonomy, not ordering: a workflow is a ledger of
delegated work the model keeps, and a goal is an intention something acts on
between your turns.

## When Nine uses workflows

The LLM decides when to create a workflow. The system prompt steers it toward workflows for any request that requires multiple independent sub-agents. Simple one-turn requests need no workflow.

When a workflow is active, the LLM calls `workflow_list` at the start of each turn to check for in-progress work, then `workflow_get` to read the current step statuses before deciding what to do next.

## Inspecting workflows

```bash
nine workflows
```

Shows all active workflows and the 10 most recently completed ones across all agents:

```
abc12345678  [active]  Refactor database layer
  [done   ] s0: analyse existing schema
  [running] s1: rewrite queries
  [pending] s2: update tests
  [pending] s3: write migration

def98765432  [failed]  Build release pipeline
  [done   ] s0: compile binaries
  [failed ] s1: run integration tests
  [skipped] s2: publish artifacts
```

In the web UI, Goals & workflows lists them beside the goals.

## Running steps

`workflow_run_step` runs a **pending** step for the first time in one call: it marks the step `running`, spawns a sub-agent for the step's label, and marks the step `done` (with the sub-agent's result) or `failed` (with the error) when the sub-agent returns. A step that is not `pending` is refused before anything spawns — use `workflow_update` for manual bookkeeping, and `workflow_retry_step` to re-run a `failed` step (it resets the step to `pending` and takes the same atomic path). If the step's dependencies are not met, the run is refused at the `running` transition, before a sub-agent is spawned.

## Stopping and failing workflows

### `nine workflow stop <id>`

Cancels an **ongoing** workflow while the daemon is running. This:
- Marks the workflow as `cancelled`
- Marks all `pending` steps as `skipped`
- Marks all `running` steps as `failed` (reason: `stopped`)

Sub-agents that are already mid-flight continue to completion but their results are discarded. The daemon must be running for stop to work.

### `nine workflow fail <id>` / `--all`

Marks one or all active workflows as `failed`. Use this for cleanup after a crash or when a workflow will never complete.

Works whether the daemon is running or not:
- **Daemon running** — sends a message to the daemon, which updates the workflow via the in-process store
- **Daemon down** — the CLI opens the store in-process (`memory.Open`) and updates it directly (memory is an in-process package, not a subprocess)

```bash
nine workflow fail abc12345678      # mark one workflow as failed
nine workflow fail --all            # mark every active workflow as failed
```

The difference from stop:
- `stop` is for live cancellation of an ongoing workflow (daemon must be up)
- `fail` is for post-mortem cleanup (works when daemon is down)

## Stale recovery

If Nine is stopped ungracefully (OOM, SIGKILL, power loss), any `running` step is permanently stuck — no process will ever update it.

On every daemon start, Nine automatically runs a **startup scrub** that:
- Marks all `running` steps as `failed` (reason: `interrupted`)
- Closes any workflow where all steps are now terminal

Workflows that still have `pending` steps are left `active` so the LLM can resume them on the next turn. The scrub requires no user action.

## Limits

| Limit | Detail |
|-------|--------|
| Cancellation mode follows spawn mode | `workflow stop` marks steps as cancelled. With the default `[agents].spawn = "process"` a running child is hard-cancelled (SIGTERM→SIGKILL, adr/agent-processes.md §5); with `"goroutine"` an in-process child continues to its natural completion and its result is discarded. |
| Single-owner | A workflow belongs to the agent that created it. The `workflow_*` tools are registered only for a delegating role with depth remaining, the same gate `run_agent` sits behind, so a leaf sub-agent cannot create a child workflow. |
| No real-time streaming | Step status changes are delivered as notifications at the start of the next turn, not mid-turn. True real-time push is deferred. |
| Nothing drives a workflow | A workflow with `pending` steps and no model calling `workflow_*` sits at `active` indefinitely. It is a record of intent, not a scheduler — `nine workflow fail` is the cleanup path when one will never complete. |
