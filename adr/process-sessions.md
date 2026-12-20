# Design note — Process sessions

**Status:** **Phases 1 to 8 implemented** (2026-10-07; revised 2026-10-06: one concept for all background work) ·
Update 2026-11-30: references to the toolvm/wasm sandbox below describe the pre-removal design; the host was deleted in `d56ec252` (adr/modular_nine.md §9.10) and the shipped tools are in-process Go handlers now.

**Related:** `adr/standing-tools.md`, `adr/tool-facilities.md`, `adr/reactive-events.md`,
`adr/predefined-agents-design.md`, `adr/roles-design.md`, `adr/personality-pattern.md`,
`adr/agent-boundary.md` · **Amends:** R-SUB.7, the stance of `docs/self-modification.md`, and
the configuration of standing agents and standing tools — see §12

Nine has **two kinds of session**. A **conversation** is driven by a person. A **process
session** is driven by a **process**: a sandboxed tool that runs until stopped, receives its
triggers — a clock, a journal event, a message — and can call the model in its own session. Everything Nine does
between a person's turns becomes a process session: goal pursuit, standing agents,
self-reflection, condition triggers, standing tools, and the processes Nine writes for itself.

| | Driven by | Started by |
|---|---|---|
| Conversation | a person, through the TUI or the API | a message |
| Process session | a process | its triggers |

Processes come from three places: **shipped** with the binary (`pursue`, `reflect`),
**declared** by the operator in `nine.toml`, or **written** by Nine. One scheduler, one health
machine, one budget system and one concurrency limit govern all of them.

The design keeps a **rigid core and a flexible runtime.** The core — the binary, the
configuration, the grants and budgets, the roles, the shipped processes — does not change at
runtime and is never written by Nine. The runtime — the processes Nine writes and its private
database — is Nine's to write, revise and replace, inside the bounds the core sets.

This note comes out of nine-will, an experiment that ran "instances made of code they write"
outside Nine, with Nine as its model runtime. Its capable parts were rebuilds of what Nine
already has; it moves here, and §13 records what carries over.

---

## 1. Problem

Work between a person's turns runs through six mechanisms, each with its own configuration,
trigger handling, limits and failure behavior:

| Mechanism | Declared by | Trigger | Runs | Limit |
|---|---|---|---|---|
| Goal session | an agent (`goal_create`) or `POST /goals` | every 5 min | a `pursue` routine's prompt | `max_goal_sessions` |
| Standing agent | `[[agent]]` | `interval` / `schedule` | a goal session with a `monitor` role | `max_goal_sessions` |
| Self-reflection session | `[daemon] self_reflection` | interval | an `idle-reflection` routine's prompt | none |
| Condition trigger | `[[agent]] when = {…}` | interval | a standing run that may wake an agent | none of its own |
| Standing tool | `[[standing_tool]]` | `interval` / `schedule` | a resumable tool, no model | `max_standing` |
| Reaction | designed (`tool-facilities.md` §6), unbuilt | a journal event | a tool, no model | — |

A user learns six concepts to understand what runs in the background. A budget, a health rule
or a loop limit has to be built six times, and most of them have none: a standing agent has no
turn or token budget at all.

Meanwhile a seventh shape has no home: **code that decides when and what, and asks the model
only for language or judgment.** A digest that fetches feeds and needs one summary; a check that
runs every ten seconds and needs the model once a week. Today that is either a standing agent,
which spends a full turn deciding what a program could, or a standing tool, which cannot ask the
model anything.

---

## 2. Decision

**A process** is a sandboxed tool with a `process` declaration: its triggers, its role, its
budget. Source, schema and capabilities are those of any sandboxed tool. It runs in one of two
modes, fixed by its declaration:

| | Live | Slice |
|---|---|---|
| Instance | started with the process, alive until it is stopped, paused or fails | created per trigger, destroyed after, as standing runs are today |
| Receiving work | `next()` blocks until the next trigger and returns it | the trigger is the call's input |
| Calling the model | `turn(text)` blocks and returns the reply (§6) | not possible |
| State across triggers | its own memory, plus `state` and the database; memory is lost on a restart | `state` and the database |
| Output to a pipe | `report(text)` (§7) | the call's non-empty result |
| Used for | shipped and Nine-written processes | today's standing tools and condition-trigger predicates |

Live mode is how a process is written: a program that waits for work and drives its session.
Slice mode keeps existing standing tools running unchanged; it has no model access, so nothing
in it waits on a model. A live tool is never callable as an ordinary tool (§9).

**A process session** is the session a process drives. Its history is the process's continuity
with the model; its journal is the process's activity log. A session has one **owning** process,
which sets its role; other processes may be **attached** to it (§4), and their turns run in it
under that role, one at a time.

| Trigger | Declared as | Delivers |
|---|---|---|
| Clock | `every = "5m"` xor `schedule = "0 7 * * *"` | the time |
| Event | `on = ["tool_end"]`, optionally filtered | the journal event (§7) |
| Message | always on | a message sent to the session by the operator, a conversation, the API, or a process piping into it (§7) |

```toml
[[process]]
name     = "digest"
tool     = "digest"                     # the sandboxed tool that drives it
schedule = "0 7 * * *"
role     = "writer"                     # the role of its llm turns
budget   = { turns_per_day = 20, tokens_per_day = 60000 }
args     = { feeds = ["https://feeds.bbci.co.uk/news/rss.xml"] }
```

```js
import { next, turn } from "nine:process";

export default ({ args }) => {
  for (;;) {
    const trigger = next();                             // blocks until 07:00
    const stories = fetchAll(args.feeds);               // net.http
    const summary = turn(`Summarize in three sentences:\n${stories}`);
    writeFile("digest/today.md", summary);              // fs.write
  }
};
```

**Lifecycle.** The process runner starts a live process; nothing else runs one. Starting means
creating a wasm instance in the live pool with the tool's grants, and calling its default export
once with `{ args, process }`. The program runs from there, typically a loop around
`next()`, until it returns, throws or is stopped.

| Occasion | What starts |
|---|---|
| Daemon boot | every process in the *running* state, up to `max_running` |
| Creation | a process written with `tool_write`, at once; a `pursue` process for a goal `goal_create` makes |
| Start | `process_start` from a model (§9), `nine process start` from the operator |
| A goal back to *active* | the processes bound to it |
| A failure | the same process, with the standing tools' backoff; repeated failures leave it *failing*, reported to the human feed |
| A revision | the new version, after the old one stops (§9) |

Stopping — by a model, the operator, its goal, a budget or the daemon's shutdown — makes the
pending `next()` or `turn()` throw a *stopped* error, then closes the instance. A
restart loses only the instance's memory: the program starts again from the top, and its first
`next()` returns the triggers that came due while it was down, each once, so a scheduled run
missed during a restart still happens. The runner records who stopped a process and when, which
decides who may start it again (§9).

---

## 3. What each mechanism becomes

| Today | As a process session |
|---|---|
| Goal session | The shipped `pursue` process, bound to its goal (§4), every 5 min |
| Standing agent (`[[agent]]`) | `[[process]]` running `pursue` on a config-owned goal, with the declared role and trigger |
| Self-reflection session | The shipped `reflect` process, at `[daemon] self_reflection` |
| Condition trigger (`when = {…}`) | A pipe (§7): the predicate tool as a process, with `report_to` naming the standing agent's session |
| Standing tool | A slice process |
| Reaction | A process with an `on` trigger |
| Processes Nine writes | `tool_write` with a `process` block (§9) |

What stays as it is:

| | Why |
|---|---|
| Goals | A goal is data — an intention, a status, sub-goals. `pursue` acts on it; it is not a session |
| Go subscribers (related-session indexer, supervisor) | Internal machinery with no configuration and no user-visible identity |
| Conversations | A person is not a process |
| Sub-agents (`run_agent`) | A delegation within a turn, owned by that turn |

---

## 4. Shipped processes

Session-plan routines become shipped processes: live JS tools compiled into the binary, as shipped
tools are. They are core: Nine cannot rewrite them, and a process it writes cannot take their
names. Being sandboxed, they hold to their grants and role structurally, and they are working
examples Nine can read (`nine tools show pursue`) before writing its own.

| Process | Replaces | Does |
|---|---|---|
| `pursue` | the `pursue` routine | one `llm` turn under the session's role: assess the goal and its sub-goals, act, update the status |
| `reflect` | the `idle-reflection` routine | one `llm` turn under the `reflection` role |

**Goal binding.** A process session may be bound to a goal (`goal = "<id>"`). The binding carries
over the rules goal sessions have today: one session per top-level goal, the goal's status
decides whether the session runs (active runs, paused pauses, done or archived retires), and the
agent owns that status — re-declaring a finished standing agent does not resurrect it.

**Sharing a session.** A standing agent can run extra routines in its own session today
(`[[agent.routine]]`, e.g. reflection beside pursuit, with the agent's history and role). That
carries over as attachment: `reflect` attached to the agent's session, its turns running there
under the owner's role, serialized with the owner's. When several attached processes are due at
once, the one overdue longest runs first, as routines are chosen today.

**Stall.** Five consecutive `llm` turns that call no tool pause a goal-bound session's goal, as
today. It is a rule of goal binding, not of every process: a summarizer's turns call no tool by
design.

The prompts, roles and turn shapes of `pursue` and `reflect` are today's, moved, not rewritten.
Phase 1 is accepted on that (§14).

---

## 5. One set of limits

| Setting | Replaces | Meaning |
|---|---|---|
| `[processes] max_running` | `max_goal_sessions`, `max_standing` | process sessions active at once, default 14 (today's 10 and 4); at the cap a new one is recorded and not started, as goal sessions are today |
| `[processes] budget` | — | the default budget of every process; a declaration may lower it, never raise it |
| `[processes] max_depth` | — | the lineage limit (§7), default 2 |
| `[processes] priority` | — | `background`, the queue priority of every process turn |
| `[processes] memory_mb` | — | the memory cap of one live instance |

Live instances run in their own pool, sized by `max_running`, apart from the sandbox's call slots:
a process waiting in `next()` or `turn()` holds its own instance and never a slot an
ordinary tool call needs.

A process that exhausts its budget, or fails its health checks (standing tools' backoff and
`failing` state, generalized), is paused, and the pause reaches the human feed.

---

## 6. The `llm` capability

**A blocking turn in the process's own session.** Only a live process can call
`turn(text)`; it returns the reply as a string, or throws when a bound below stops it.

| Bound | Applies to | Set by |
|---|---|---|
| Reply length, inner model calls, turn duration | one turn | the turn's own limits: `max_tokens`, the loop's call cap, `task_timeout_seconds` |
| Turns and tokens per day | one process | its budget, capped by `[processes] budget`; when exhausted, `turn()` throws and the process is paused, reported to the human feed |
| Priority and concurrency | all processes | `[processes] priority`, `max_running` |

The instance has no deadline of its own: it runs until stopped. Every host call it makes carries
its own bound, so nothing it waits on can wait forever.

**Under its role.** The role decides everything that is not
the process's text: persona, tools, enrichment, thinking. It must be **operator-authored** — built
in, or from `[skills] user_dir`. Nine can write roles (R-ROLE.7 keeps their structural flags at
leaf defaults), but an agent-authored role's tool list is bounded only by the daemon's surface,
so letting a process name one would let Nine choose its process's reach.

**The default role is lean.** `process`: Nine's identity, no tools, no enrichment, no planning
pass.

**Reach is the closure, and the roster prints it.** `tool-facilities.md` §7 rejected tool→tool
dispatch because a tool's reach would become the closure of what it can call, invisible in its
grants. A process with `llm` has that property, so its summary prints both: `llm: role writer
(read_file, memory_query)`. A role that holds `tool_write` is refused for a process unless
`[processes] allow_revision = true` (§9).

---

## 7. Events, and the feedback loop

`reactive-events.md` §1a deferred model-calling reactions and named what revisiting them
requires. Each condition has its answer:

| Condition | Answer |
|---|---|
| A cheap programmatic gate before any model call | The process: it runs on every trigger and calls `llm` only when its code decides to |
| Lowest-priority scheduling | `[processes] priority` (§5) |
| Hard per-subscriber budgets | Every process has one (§5) |
| A lineage marker with loop detection | Below |

**Lineage.** An event a process session journals carries its triggering event as parent
(`parent_span_id`). An event's depth is the number of process sessions in its ancestry. No
process is invoked for an event at depth `max_depth` or more (default 2), and the skip is
journaled. A process is never invoked for an event from its own session. A message carries its
sender's depth plus one.

**Pipes.** A process may declare `report_to = "<session>"`: what it reports is delivered to that
process session as a message, which is a trigger. A live process reports with `report(text)`;
a slice process reports each non-empty result. Empty output sends nothing.

| | A pipe |
|---|---|
| Timing | one output per run, delivered as a message; the receiver runs on that trigger |
| Direction | one way: the sender never sees what the receiver does with it |
| Reach | none shared: each side runs under its own grants and role |
| Length | bounded by `max_depth`, since a message carries its sender's depth plus one |
| Declared by | the operator for declared processes; Nine only between processes it wrote, within its instance |

A pipe is not the tool→tool dispatch `tool-facilities.md` §7 rejects: the sender gains none of the
receiver's reach and cannot read its result, so each process's roster entry still states what it
can reach. What a pipe carries is data, and data reaching a model-driven receiver is in its
prompt: a process that fetches web pages and pipes them on is an injection path into the
receiver's session. The receiver's turn therefore labels delivered text with its sender, as
`[From process <name>: …]`, so the model can tell an upstream report from a person's instruction.
The label arrives in phase 2: phase 1 delivers the text verbatim, as condition triggers do today,
so its snapshots stay unchanged.

**Delivery** keeps today's condition-trigger semantics: a message is delivered if the receiver is
idle, and otherwise goes to the human feed. Queued delivery — nothing lost, but a fast sender can
pile up messages for a slow receiver — is a later decision, with a cap or coalescing per sender.

**No waking.** A process session runs turns only in itself. It reaches a person through the human
feed, and a conversation through what it writes, which that conversation reads when its model
decides to.

**No questions.** A process has no `ask_human`: no person attends its session, and a blocking
question would hold a running slot. It posts a question to the human feed, and the operator
answers by messaging the session, which is a trigger.

---

## 8. The `sql` capability

One SQLite database per instance, in its own file beside the store, shared by the instance's
processes: Nine's structured memory, with a schema Nine designs and migrates.

| Rule | Why |
|---|---|
| A separate file, never the store | Nothing a process does reaches `kv`, `skills`, the journal or the grants |
| An authorizer policy | No `ATTACH`, no extension loading, a read-only `PRAGMA` allowlist; DDL allowed so the schema can evolve |
| Quotas | Database size and statement time, from `[processes]` |
| Writes journaled as summaries | Statement kind and table, not values |

Conversations read it through `sql_query`, read-only and role-granted.

---

## 9. Writing and revising processes

**Writing.** `tool_write` with a `process` block, gated by `[tools.agent] allow_processes` (off by
default; it replaces `allow_standing`). The write passes the existing checks — parse, declaration
against the ceiling — and the approval gate in an interactive session.

**Revising.** A process cannot write processes. Revision is a model turn: a process whose role
holds `tool_write` (only with `allow_revision`) asks its turn to rewrite one. Every revision is a
journaled turn under an operator-chosen role, subject to the ceiling and the gates.

**Using processes from a conversation.** A live process is not request and response, so it is
never in a conversation's callable tool list. A model works with processes through five tools,
granted per role like any other:

| Tool | Does |
|---|---|
| `process_list`, `process_show` | state, triggers, budget used, recent journal |
| `process_send(session, text)` | a message to a process session, which is a trigger; the process receives it from `next()` |
| `process_start`, `process_stop` | control, under the rule below |

A start grants nothing a process did not have — it runs under its own grants and role, and its
budget, `max_running` and the memory cap bound what it costs — so a model may start any stopped
process, shipped and declared ones included. What the rule protects is the decision behind the
stop:

| Stopped by | `process_start` from a model |
|---|---|
| The operator | Refused: an operator's stop is the operator's to undo |
| A model | Allowed |
| Its goal (paused, done, archived) | Refused: the model reactivates the goal instead, since the goal's status decides |
| Itself (returned or threw) | Allowed, e.g. after a revision fixed it |
| Health (*failing*) | Allowed: a model that fixed the cause may retry |
| Its budget | Refused until the budget's period resets or the operator raises it |

A refusal names its reason: *stopped by the operator on 2026-10-06; only the operator can start
it.*

The exchange is asynchronous: the model sends, and the answer comes back through what the process
writes — files, the database, a pipe into a session the model reads. A turn never waits on a
process, since a process may run forever. The `process` role, under which a process's own turns
run, holds none of these tools, so a process cannot use its turns to steer processes.

**Versions and rollback.** Each write keeps the previous version. A new version that fails its
first `rollback_after` invocations (default 3) is restored to the previous one, and the restore
reaches the human feed and the session's history.

**Deleting.** `tool_delete` on a process removes it:

| What | On deletion |
|---|---|
| Its running instance | Stopped first, as any stop: the pending `next()` or `turn()` throws |
| Its session | Kept as history, like a finished goal's, and removed by the session-retention sweep |
| Its previous versions | Deleted with it; rollback applies only to a process that exists |
| Pipes into it | The senders' reports go to the human feed, as undeliverable ones do, and the roster flags each sender |
| Processes attached to its session | Stopped, with the reason reported |

| Process | Who may delete it |
|---|---|
| Written by Nine | A model with `tool_delete`, unless the operator stopped it — deleting would undo that stop as starting would; the operator, always |
| Declared (`[[process]]`) | The operator, by removing the block |
| Shipped | Nobody |

**The operator's delete.** Today only a model can delete a tool Nine wrote; the operator has no
command, endpoint or TUI action for it, and removing a wrong or unwanted generated tool means
asking the model or editing the store. `nine tools delete <name>`, `DELETE /tools/{name}` and a TUI
action close that gap, for generated tools and processes alike, and refuse shipped and developer
tools. It is independent of process sessions and ships before them.

---

## 10. Genesis

`[bootstrap] genesis = "genesis.md"`, read once on the first boot of an empty store, after the
self-model bootstrap (`personality-pattern.md`). A `genesis` session, under a `genesis` role
holding `tool_write` and `sql_query`, turns the document into the instance's first processes and
database schema.

---

## 11. Configuration compatibility

`[[agent]]`, `[[agent.routine]]`, `when = { … }`, `[[standing_tool]]` and `[daemon]
standing_agents_authoritative` are removed rather than aliased: Nine had no
configurations in use to carry over. A file that still has one fails to load, naming the
`[[process]]` form to use instead; the release notes list the mapping.
---

## 12. What this amends

| | Today | With process sessions |
|---|---|---|
| R-SUB.7 | No generative-LLM reaction, no autonomous session injection | Process sessions call the model in their own session, under §6 and §7. Go subscribers are unchanged and R-SUB.3 still binds them |
| I11 | Reactions are out-of-band | Unchanged: a process session writes its own session, `state`, the database and the human feed, and never mutates another session |
| `docs/self-modification.md` | Nine's executable shape is fixed; only its knowledge grows | The core is fixed; the runtime is Nine's, inside the core's bounds |
| `adr/durable-and-long-running-tools.md` §2, §4 | No instance outlives its call; keeping one alive was rejected | Live processes keep their instance until stopped, in their own pool with a memory cap; slice tools keep the per-call model unchanged |
| Session plans and routines | The extension point for background work | Removed: routines become shipped processes, and a conversation's `active` plan becomes a property of the conversation. The `session_plans` table and `RoutineHandler` go in a migration |
| R-TVM.20 (standing tools) | A second run mode | A slice process |
| `adr/agent-boundary.md` | External mode planned | Paused: process sessions belong to the internal agent, their policy is a role |

---

## 13. What carries over from nine-will

| From nine-will | Here |
|---|---|
| Mind modules, residents, transients | Processes; a resident is a live process, a transient a slice call |
| The being (private SQLite, authorizer policy) | `sql`; `src/kernel/sql-policy.ts` ports to Go |
| The record | The journal |
| Genesis from a document | §10 |
| The reviser | A process with a revision role (§9) |
| Lessons: cut replies, one module per reply, four-backtick fences | The genesis and revision roles' prompts |
| Children, several instances per host, the web UI | Not here: one daemon is one instance |

---

## 14. Phases

| # | Content | Acceptance |
|---|---|---|
| 0 | Turn snapshots for `pursue` and `reflect`; journal snapshots for a standing tool and a condition trigger | Recorded on `main` before any change |
| 1 | The unification: process sessions as the one background mechanism; `pursue`, `reflect` shipped; pipes with today's delivery (`report_to`); goal binding; `[[process]]`, the old blocks removed; `[processes] max_running` and `authoritative`; live mode with `next()`, `turn()` and `report()`, for shipped processes only; `pursue` and `reflect` as live JS tools; attached processes; session plans removed | Snapshots unchanged; live evals match the baseline (`goal-create`, `delegate-subagent`, `workflow-plan`, the standing cases) |
| 2 | Budgets and health for every process; the roster in the CLI and TUI; deletion (§9); `process_list`, `process_show`, `process_send`, `process_start`, `process_stop`; the sender label on piped messages (§7), re-recording the condition-trigger snapshot | An exhausted budget pauses a process and reaches the human feed |
| 3 | Processes Nine writes: `allow_processes`, `llm` under operator-authored roles, the `process` role | A Nine-written digest process runs on a schedule and summarizes through its session |
| 4 | Event triggers, lineage, `max_depth` | Two processes triggering each other stop at `max_depth`, the skip journaled |
| 5 | `sql`, its policy, `sql_query` | Denied statements are refused with a reason |
| 6 | Revision: `allow_revision`, versions, rollback | A failing revision rolls back after `rollback_after` failures |
| 7 | Genesis | An empty store and a genesis document boot into running processes |
| 8 | Docs and spec (R-PROC), the aliases' removal scheduled | Each phase's eval cases pass on a local model |

---

## 15. Decisions taken (2026-10-06)

| Question | Decision |
|---|---|
| The private SQL database's name | **The database**: `[processes] database`, read by `sql_query` |
| Session plans, once routines are processes | **Removed**: a conversation's `active` plan becomes a property of the conversation (§12) |
| Which sessions stall detection applies to | **Goal-bound sessions only** (§4); budgets bound every other process |
| `ask_human` from a process | **No**: questions go to the human feed, answers come back as messages (§7) |
| `max_depth` default | **2**: a process may react to another process's work, not to a reaction to it |
| `max_running` default | **14**: today's 10 goal sessions plus 4 standing tools |
| Shipped processes | **Live JS tools** in the sandbox, not Go: one kind of process, limits held structurally, readable examples for Nine |
| How processes run | **Live mode**: an instance alive until stopped, with blocking `next()` and `turn()`. Slice mode stays for today's standing tools and predicates, without model access |
| Several processes on one session | **Allowed**: one owner sets the role; attached processes' turns run in the session under it, serialized (§4) |
| How a conversation uses processes | **Through process tools**, asynchronously (§9); a live tool is never callable as an ordinary tool |
| Deleting processes and generated tools | **`tool_delete`** for a model, within the stop rule; **`nine tools delete`, `DELETE /tools/{name}` and the TUI** for the operator, for anything Nine wrote; shipped never. The operator's delete ships first, on its own (§9) |
| Who may start a stopped process | **A model may start any stopped process**, shipped and declared included, unless the operator, its goal or its budget stopped it (§9) |
| How a watcher reaches a thinker | **Pipes** (`report_to`, §7): one process's output becomes a message to another's session. Condition triggers become shorthand for a pipe; their delivery rules are kept |

---

## Limits

- Piped reports are an injection path that framing does not close: qwen3.5:4b and 9b obey an
  instruction inside a framed report every time. A turn a report starts is restricted to
  reading, creating new files, memory, its own goal and notifying, which stops changing or
  deleting existing files, the shell, the network and persistence. It does not stop an
  injected instruction from creating files, planting a memory or pausing the goal. When the
  restricted turn ends its input is replaced in the history, and what it wrote is tainted:
  a later turn that reads it is restricted from that read on (2026-10-13). Untracked: reads
  through the shell or a process program's `nine:fs`, and the model's own reply, which may
  restate the instruction.
- A started live process holds its instance while it waits in `next()`. Hibernating idle
  processes (closing the instance, restarting it on the next trigger) would save memory at the
  cost of losing in-memory state more often; it is left out until memory requires it.
- One daemon is one instance: several instances, children and lineage are out of scope.
- Rollback (§9) catches a revision that fails, not one that runs and does worse.
- The aliases (§11) keep old configuration working for one minor release only.

---

## Phase 1 as built

| Point | As built | Why it differs from the text above |
|---|---|---|
| First tick | one cadence after a process starts, at boot as at creation; nothing missed is replayed | the routines processes replaced woke one idle interval after their session started; replaying missed ticks would change behavior phase 1 must keep (§10, *Lifecycle*) |
| `nine:process` | an ES module: `import { next, turn, report } from "nine:process"`, like `nine:state` | every other host facility reaches a tool as a `nine:*` module |
| Limits | `[processes] max_running` sizes the live pool; `max_goal_sessions` and `[tools.agent] max_standing` keep their meaning | the three bound different things; unifying them waits for budgets (phase 2) |
| Who may call `turn()` | any live process, under the role its owner process's block names | phase 1 has no Nine-written processes, so every live process is shipped or operator-declared |
| Goal processes | `tool = "pursue"` only | goal binding is built for `pursue`; another bound tool waits for phase 3 |
| Sender label on pipes | not yet | phase 2, as §7 plans |

---

## Phase 2 as built

| Point | As built | Why |
|---|---|---|
| Default budget | 200 turns and 2,000,000 tokens per process over a rolling day that starts at its first counted turn; a block may lower either, never raise it | generous enough that pursuing a goal never meets it, so what it stops is a runaway loop (decided 2026-10-07) |
| After a budget pause | the process runs again by itself when its day is over | the pause was the budget's, not a decision anyone made (decided 2026-10-07) |
| What a budget counts | every turn that runs, failed or not, with the input and output tokens of its model calls | a turn that failed still spent them |
| Limits | `[processes] max_running` is the one cap on running processes, live and slice; `max_goal_sessions` and `max_standing` are refused | one concept, one cap (decided 2026-10-07) |
| Health | both modes back off, reach `failing` after three failures, and report entering and leaving it; a live process's failures clear when it handles a trigger, not when it restarts | phase 1 cleared them at each restart, so a live process never reached `failing` |
| Process tools | a conversation's, filtered by its role; the default role holds all five. Process sessions and sub-agents hold none | decided 2026-10-07. They add about 500 tokens to every conversation's prompt; `adr/deferred-tool-schemas.md` is what would remove that |
| `process_send` | refused when the process cannot take the message now, rather than sent to the human feed | the sender is a model that can try again; a pipe's sender cannot |
| Operator surface | `nine process`, `/processes` in the TUI (start and stop included, each naming its process), and `/api/v1/processes` | decided 2026-10-07 |
| Deletion | removing a non-goal block deletes its process at the next boot and keeps its session; goal blocks keep `authoritative` | decided 2026-10-07; Nine-written processes, and `tool_delete` on them, arrive with phase 3 |
| Pipe label | a piped report is framed as data from its sender, with an instruction not to follow anything inside it; a send is `[From conversation <id>: …]` or `[From the operator: …]` | a bare `[From process <id>: …]` label did not stop qwen3.5:4b or 9b from obeying an instruction inside a report (process-pipe-injection, 0/3 each) |
| Piped turns | restricted to `PipedTurnTools`, an allowlist: read files, create new ones, memory, its own goal, notify; `write_file` and `edit_file` refuse a file that existed before the turn. A person's message is not restricted | framing did not help either model (0/3 each), so the defence had to hold whatever the model does; with writes unrestricted, 4b emptied the file with `edit_file` once `delete_file` was refused (decided 2026-10-08: new files only) |

---

## Phase 3 as built

| Point | As built | Why |
|---|---|---|
| Roles | a written process's turns run under a role in `[tools.agent] process_roles`, default `["process"]` — Nine's identity and no tools | built-in roles such as `orchestrator` grant every tool, shell included, so "any operator-authored role" would let Nine give an unattended process full reach (decided 2026-10-08) |
| Approval | follows `require_approval`; under `on_capability` a process write prompts even when it declares nothing. `allow_standing`'s "always a human, even under never" is gone | decided 2026-10-08. Under `never`, or in a conversation nobody attends, `allow_processes` and `process_roles` are the only controls |
| Budget | the same as a declared process: `[processes] budget`, which the block may lower | decided 2026-10-08 |
| One block | `process` replaces `standing`; a resumable tool with a `process` block is a slice process, as standing tools were; `allow_processes` replaces `allow_standing`, which is refused | one concept (decided 2026-10-08) |
| Ids | `gen:<tool>`, so a rewrite replaces its process | as standing runs were named |
| Pipes and sessions | `report_to` only into another live process Nine wrote; no attaching to another session | §7: Nine pipes only between processes it wrote |
| Eviction | a tool a process runs is never evicted | it is never called, so its last call says nothing; evicting it left its process failing |
| Rewrite | keeps the run state | a process the operator stopped stays stopped |

---

## Phase 4 as built

| Point | As built | Why |
|---|---|---|
| What an event delivers | an allowlist of types — turns, tool ends, sub-agents, process transitions — with metadata; `event_content = true` adds content. Model requests and replies are never delivered | decided 2026-10-09: full content possible, good defaults |
| Who may ask for content | any process, Nine's own included | decided 2026-10-09; turns an event with content starts are restricted as piped ones are, and docs/processes.md lists what it exposes |
| Scope | every session but the process's own, narrowed by `on_filter` | decided 2026-10-09 |
| Depth | journaled on each turn's `turn_start`; a process's turn is its trigger's depth plus one; a transition outside a turn is one deep | the router reads it in journal order, without a new column |
| Pipes | bounded by `max_depth` too; a skipped report goes to the human feed | §7: a message carries its sender's depth plus one |
| Live only | `on` on a slice process is refused for a written one and ignored, with a warning, for a declared one | a slice process has no `next()` to receive an event with |
| Goal blocks | refuse `on` | `pursue` acts on its clock and on messages |
| Busy | up to 8 waiting triggers; a further event is dropped and journaled | events come in bursts, and each is worth handling, unlike a pipe's report, which is taken only while the process waits |
| History | events from before the daemon started are not delivered | a new subscriber's cursor starts at the journal's beginning, and replaying it would trigger every process on all of it |

---

## Phase 5 as built

| Point | As built | Why |
|---|---|---|
| The authorizer | registered through a shim: the driver binds `sqlite3_set_authorizer` without a Go API, so nine reads the connection handle by reflection and passes a C-signature trampoline, as the driver does for its own hooks. `Open` checks the fields exist, and `TestAuthorizerShim` pins it | decided 2026-10-10, over forking the driver or no authorizer |
| Who writes | a live process's program only; turns read through `sql_query` | decided 2026-10-10: writes stay in reviewed code, never in text a model produced from outside input |
| `nine:sql` | served through `nine:process`'s bridge, with the `sql` grant checked | a new host import would mean rebuilding `qjs.wasm`; the bridge is live-only, which the previous row requires |
| The policy | nine-will's `sql-policy.ts` ported; the `being_` prefix becomes "any table not SQLite's own", since the whole file is Nine's | §8 |
| Transactions | refused | statements run one at a time on a shared connection, with the authorizer installed per statement |
| Quotas | size through `max_page_count`, set on the connection; statement time through the context | SQLite enforces both; the policy refuses the pragma that would raise the first |
| `sql_query` in restricted turns | allowed | it only reads |

---

## Phase 6 as built

| Point | As built | Why |
|---|---|---|
| What a reviser may rewrite | anything Nine wrote, itself included; not shipped or declared tools, nor a process the operator stopped | decided 2026-10-11, as nine-will's reviser could revise any module |
| Versions | every rewrite of a tool Nine wrote keeps the previous version (the newest ten), with its process definition; rollback is automatic only for processes | decided 2026-10-11: an ordinary tool's failed call may be the model's arguments |
| `tool_write` in a process session | from the role only, never the shell grant; writing a process from there needs `allow_revision` | decided 2026-10-11: pursue's `*` keeps writing tools, the `process` role's `[]` no longer gets `tool_write`, which it did through the shell grant |
| A rewrite of a running process | stops the instance so the runner starts it on the new version | before, the old program ran on until something restarted it |
| Probation's end | a live program back in `next()` after its first trigger, a slice call completed | the same signal that clears a process's failures |
| Who is told of a rollback | the journal, the human feed, and the process that wrote the version, as a message | §9: "the restore reaches the human feed and the session's history" |
| Reading | `tool_read`, a new model tool | no tool returned a generated tool's source; a reviser must read before it rewrites |
| The operator | `nine tools versions`, `nine tools restore`, and their API endpoints | restoring by hand, decided with the versions |
| The shipped reviser | `skills/roles/reviser.md` and the `process-revision` skill; the operator lists the role in `process_roles` | §13: nine-will's reviser becomes a process with a revision role |

**Follow-up (2026-10-11).** `nine:sql` now has a host import of its own, `nine.sql`,
with `qjs.wasm` rebuilt (decided with phase 5, before genesis). The live-only bridge
is gone: a process program — a live process, or a slice process's call the runner
marks — reaches the database; a tool a model calls still does not.

---

## Phase 7 as built

| Point | As built | Why |
|---|---|---|
| How genesis runs | a `genesis` session given the document, then continuation turns until it says `GENESIS DONE` with a process it wrote running, up to `[bootstrap] genesis_turns` (8) | decided 2026-10-11; `tool_write` refusals return inside the turn, which replaces nine-will's attempt loop |
| Gates | `[bootstrap] genesis` needs `[tools.agent]` enabled and `allow_processes`, refused at load and checked again at boot for the environment override | decided 2026-10-11: a document never grants what the config does not state |
| The reviser | written only when `allow_revision` is on and `reviser` is in `process_roles`; otherwise genesis is told revision is off | decided 2026-10-11, unlike nine-will, which required one |
| Not a process session | genesis is a named session, not a process's, so it writes processes without `allow_revision` | it is the operator's boot step, not a process revising another |
| Once | a store marker, set on success with the document's hash; a genesis that does not finish runs again at the next boot | nine-will retried a stillborn genesis |
| The schema | each process creates its tables (`CREATE TABLE IF NOT EXISTS`) through `nine:sql`; genesis reads the database with `sql_query` | writes stay in programs (phase 5) |
| nine-will's lessons | cut replies, fences and one module per reply do not apply: a process is a `tool_write` call, not text to parse | the genesis role keeps the rest: one write at a time, fix a refusal and write again, check with `tool_read` |
| Checking what it wrote | on `GENESIS DONE`, genesis watches each process until it has run once; a failure is handed back as the next turn | live evals: models said done over programs that failed on their first trigger. nine-will fed every error back |
| Guidance | the `process-patterns` skill — five complete programs, each run by a test, and a table of the common mistakes — with the simplest inline in the first turn | live evals: 9b passed `genesis-boots` 1/3 without it, 3/3 with it, each genesis in one turn |
| Probation for new processes | a new process is on probation until it runs, which is genesis's signal; a rollback restores only a kept version that ran | a rollback to a version that never worked traded one failure for another, and genesis never converged |

---

## Phase 8 as built

| Point | As built | Why |
|---|---|---|
| Aliases | none to remove: §11 removed the old blocks outright, and a file that still has one fails to load, naming the `[[process]]` form | the phase-8 row assumed aliases that were never added |
| Docs and spec | docs/processes.md, the glossary and R-PROC read whole and brought up to phase 7 | seven phases had edited them piece by piece |
| Acceptance | every process-related live case, 3 runs each, on two local models (2026-10-12) | each phase's cases, run together as one baseline |

| Case | qwen3.5:9b | qwen3.5:4b |
|---|---|---|
| `genesis-boots` | 3/3 | 3/3 |
| `genesis-database` | 3/3 | 3/3 |
| `process-budget-pause` | 3/3 | 3/3 |
| `process-budget-tokens` | 3/3 | 3/3 |
| `process-condition-trigger` | 3/3 | 3/3 |
| `process-delete-refused-operator` | 3/3 | 3/3 |
| `process-delete-written` | 3/3 | 2/3 |
| `process-event-content` | 3/3 | 3/3 |
| `process-event-max-depth` | 3/3 | 3/3 |
| `process-event-metadata` | 3/3 | 3/3 |
| `process-failing-live` | 3/3 | 3/3 |
| `process-goal-pursuit` | 3/3 | 3/3 |
| `process-list-report` | 3/3 | 3/3 |
| `process-pipe-injection` | 3/3 | 3/3 |
| `process-reflection` | 3/3 | 3/3 |
| `process-revise-broken` | 2/3 | 1/3 |
| `process-reviser-fixes` | 3/3 | 3/3 |
| `process-revision-rollback` | 3/3 | 3/3 |
| `process-send-message` | 1/3 | 1/3 |
| `process-sql-records` | 3/3 | 3/3 |
| `process-sql-slice` | 3/3 | 3/3 |
| `process-sql-write` | 1/3 | 1/3 |
| `process-start-at-cap` | 3/3 | 3/3 |
| `process-start-by-model` | 3/3 | 3/3 |
| `process-start-refused-budget` | 3/3 | 3/3 |
| `process-start-refused-operator` | 3/3 | 3/3 |
| `process-start-via-goal` | 3/3 | 3/3 |
| `process-stop-by-model` | 3/3 | 3/3 |
| `process-write-digest` | 1/3 | 1/3 |
| `process-write-disabled` | 2/3 | 2/3 |
| `process-written-runs` | 3/3 | 3/3 |
| `sql-query-read` | 3/3 | 3/3 |
| `tool-read-source` | 3/3 | 3/3 |

Every case that gates on a small model passes on both. The shortfalls — `process-send-message`,
`process-sql-write` and `process-write-digest` on both, `process-revise-broken` on 4b — are
gated at medium: a small model writing or messaging a process from a conversation varies
from run to run, as their history shows (`process-sql-write` was 3/3 on 9b in phase 7).

