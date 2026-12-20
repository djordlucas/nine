# Deferred tool schemas

**Status:** Phases 0–2 implemented (2026-10-14); phase 3 under way, `hybrid` added and re-run at 9 runs (2026-10-15); phase 4 proposed — 2026-10-07 · **Builds on:** `adr/tool-exposition.md`
(the hybrid it shipped: passive top-K plus `tool_search` / `tool_list`) ·
**Amends:** R-ROLE.4 (what "advertised" means; see §6) · **Depends on:** the eval
work in §7 landing *before* the default flips

Nine should send a **small resident set** of tools with full schemas (~1,650
tokens; ~2,025 with `run_agent`), list **every other tool by name only** in the system
prompt (~170 tokens), and load a deferred tool's schema through `tool_search` only
when the model asks for it or calls it — the pattern Claude Code uses for its own
deferred tools. That cuts the base tool cost of an interactive orchestrator from
~8,000 tokens to **~2,000**. It ships behind `[context] tool_exposition = "deferred"` and
becomes the default only after an A/B run of the full eval corpus, plus eight new
cases (§7), shows no loss in tool-use outcomes.

Today every request carries the full JSON schema of nearly every tool the loop can
call. On an orchestrator that is the largest fixed cost in the request — larger
than the system prompt, self-model and enrichment combined — paid on every inner
iteration of every turn, whether the turn touches one tool or none.

## 1. Problem

### 1.1 Where the tokens go

Measured from the committed turn snapshots
(`tests/evals/runner/testdata/snapshots/`), using the builder's own estimator
(`countTokens`, 3.45 bytes/token — `internal/context/builder.go:367`):

| Session kind | Tools advertised | Tool tokens | System prompt tokens |
|---|---|---|---|
| orchestrator / pursue / executor | 50 | ~6,560 | ~830 |
| orchestrator-interactive | 51 | ~6,640 | ~820 |
| background goal session | 51 | ~6,690 | ~825 |
| standing agent / condition trigger | 24 | ~2,620 | ~375 |
| reflection | 14 | ~1,320 | ~750 |

The snapshot harness runs a thin plugin set. A production daemon adds its plugin and
MCP tools (shell, web, HTTP, browser, operator MCP servers) up to `ToolTopN`, which
puts a typical interactive orchestrator at **~8k tokens of tool definitions** before
the user has said anything.

The heaviest definitions in the orchestrator snapshot:

| Tool | ~Tokens | | Tool | ~Tokens |
|---|---|---|---|---|
| `run_agents` | 499 | | `goal_create` | 290 |
| `run_agent` | 395 | | `list_files` | 238 |
| `capability_request` | 391 | | `doc_search` | 233 |
| `write_file` | 386 | | `restore_file` | 209 |
| `read_file` | 326 | | `diff_file` | 193 |
| `edit_file` | 314 | | `doc_read` | 176 |

### 1.2 Why `ToolTopN` ranking does not reduce it

`tool-exposition.md` framed tool visibility as a top-K problem, and `selectTools`
does rank — but only the **non-always** tools, and almost nothing is non-always.
`alwaysTools` (`internal/runtime/builder.go:627-631`) is `coreToolNames` plus every
`shellTools` entry: job tools, delegation and workflow tools, goal tools, the catalog
meta-tools, the doc pair, the generated-tier meta-tools and `ask_human`. On the
orchestrator that is ~45 of 51 definitions pinned unconditionally. `ToolTopN = 20`
trims the plugin tail; it never touches the ~6.5k that is pinned.

Turning `ToolTopN` down would therefore save little.

### 1.3 Impact on small local models

- **Small local models are the target.** The eval matrix is led by `qwen3.5:4b`
  over Ollama. On an 8k–32k context window, 8k of fixed tool schema is a quarter to
  all of the room, and `ContextBudget` trimming takes it out of history and
  scratchpad — the things the model actually needs mid-task.
- **Attention, not just room.** Fifty schemas compete for a small model's attention
  on every step. Fewer definitions may *improve* tool selection; §7 tests this
  rather than assuming it.
- **Prefix reuse.** Ollama and llama.cpp reuse the KV cache for a matching prompt
  prefix, and the tool block is rendered into the prompt by the model's template.
  Today the block's content can change turn to turn as ranking reshuffles the
  plugin tail. A small, stable resident block followed by an append-only promoted
  block keeps more of the prefix reusable. Unmeasured; §7.4 measures it.

### 1.4 Existing hybrid

`tool-exposition.md` established the facts this design leans on:

- **Visibility and callability are decoupled.** `Dispatch` looks up
  `d.handlers[name]`; it does not check that the definition was shown. A tool the
  model was never sent a schema for is still callable if it survived `RestrictTo`.
- **`tool_search` already returns full schemas** for the loop's callable set.
- The one weakness that ADR named for on-demand lookup still stands: *"the model
  must realize it should search; if it doesn't know a capability could exist, it
  won't look for it."* §3.2 (the index) addresses it.

## 2. Decision

Introduce a second tool-exposition mode, `deferred`, behind a config flag, and make
it the default only once §7's acceptance criteria pass on the model matrix.

In `deferred` mode each request carries three things in place of today's ~50 full
definitions:

1. **Resident tools** — a small fixed set sent with full schemas, chosen for call
   frequency (§3.1). Budget: **≤ 2,000 tokens**.
2. **The tool index** — the name of every remaining callable tool, rendered into
   the system prompt, grouped by toolkit (§3.2). Measured at **~170 tokens** for the
   orchestrator's 40 deferred tools; capped at 600 so plugin and MCP names fit.
3. **Promoted tools** — deferred tools the model has loaded this session, sent with
   full schemas, appended after the resident set (§3.3).

Target: **~2,000 tokens** of base tool cost on an interactive orchestrator, down
from ~8,000 — measured from the snapshot: resident 1,650 (2,025 with `run_agent`)
plus a ~170-token index. The gate in §7.5 is ≤ 2,500, leaving room for production
plugin names. Tool-use outcomes must stay unchanged within the tolerance in §7.5.

`ranked` (today's behavior) stays selectable, and is the comparison arm for every
eval in §7.

## 3. Design

### 3.1 The resident set

The first cut, for interactive and orchestrator sessions, by role capability:

| Tool | Why resident | ~Tokens |
|---|---|---|
| `read_file`, `write_file`, `edit_file`, `list_files`, `file_search_text` | the workspace is the agent's only file namespace; nearly every task touches it | ~1,400 |
| `memory_get`, `memory_set` | cheap and frequent | ~120 |
| `skill_read` | the self-model already names relevant skills; reading one must not need a load | ~55 |
| `tool_search` | the load path (§3.3); rewritten description | ~170 |
| `ask_human` | interactive only; a missing `ask_human` turns into guessing | ~100 |
| `run_agent` | delegating roles only | ~395 |

~1,650 tokens without delegation, ~2,025 with it — the delegating case is the one
place the 2,000 budget is exceeded, and §3.5 trims `run_agent`'s schema to bring it
back under.

This list is a **starting point, not a decision**. Phase 1 (§8) replaces it with one
derived from data: per-tool call frequency over the eval journals and an opt-in
`session_events` query on a real store, keeping tools above a frequency threshold
whose schema is also non-trivial to guess. A tool that is called often but has a
one-argument schema (`time`, `memory_delete`) may be better off deferred — the index
line plus call-to-load (§3.4) is enough for it.

The resident set is configurable, because the right set is deployment-specific — a
browser-automation deployment wants its browser tools resident:

```toml
[context]
tool_exposition = "deferred"   # "ranked" (current) | "deferred"
resident_tools  = []           # extra tools to keep resident, by name; plugin and MCP names allowed
resident_budget = 2000         # resident + promoted schema budget, tokens
```

A role skill may also name resident tools for itself (`resident:` in its
frontmatter), which is how a narrow standing role keeps its handful of tools
resident without an operator editing config.

**Small catalogs are not deferred.** If a loop's whole advertised set fits in
`resident_budget`, every tool is resident and no index is rendered. That covers
reflection (~1.3k) and most allowlist roles, and closes the open item
`tool-exposition.md` left ("only advertising the search tools when the catalog
actually exceeds `ToolTopN`"): the catalog meta-tools only appear when there is
something deferred to find.

### 3.2 The tool index

The index lists every deferred tool by name, so the model never has to guess that a
capability exists before searching for it. It is rendered as a system-prompt section, after the role body and before enrichment:

```text
## More tools
Call any of these by name. Load the full schema first with
tool_search(names=[...]) if you are unsure of the arguments.

workspace: copy_file, move_file, delete_file (to trash), trash_list,
  restore_file, diff_file
memory: memory_list, memory_delete
skills: skill_list, skill_search, skill_write, skill_modify
delegation: run_agents, workflow_create, workflow_get,
  workflow_update, workflow_list, workflow_run_step, workflow_retry_step, goal_create
jobs: job_check, job_wait, job_cancel, job_list
...
mcp/fixture: fixture__mcp_echo — echo text back
```

- **Grouped by toolkit**, not alphabetical. Group membership comes from a `toolkit`
  field on intercepted definitions and from the plugin or MCP server name for
  external tools. Grouping makes the index shorter (shared prefixes collapse), lets
  the model reason "this is a workspace thing", and gives `tool_search` a unit to
  load (§3.3).
- **Names only.** Nine's own tool names describe themselves (`restore_file`,
  `trash_list`, `job_wait`), so the index carries no descriptions. The exceptions
  are a parenthetical where the name alone misleads — `delete_file (to trash)` —
  and plugin or MCP tools, whose names Nine does not control, which get their
  description's first clause, truncated to ~10 words. Whether names alone are
  enough for a small model is what `deferred-discover-from-index` and
  `deferred-mid-turn-drift` test; if they are not, glosses are the first thing
  to add back.
- **Derived, never hand-maintained.** The index is rendered from the same
  `ToolWithVector` slice `assembleTools` builds, so it is re-rendered whenever
  `toolsForTurn` re-assembles after a catalog change, and it cannot list a tool the
  role allowlist removed.
- **Stable order.** Toolkits in a fixed order, tools within a toolkit in
  registration order, so the index is identical turn to turn for a given catalog and
  stays in the reusable prefix.

### 3.3 Loading and promotion

`tool_search` gains a `names` argument alongside `query`:

```jsonc
{"query": "restore a deleted file"}            // ranked search, as today
{"names": ["restore_file", "trash_list"]}       // exact load
{"names": ["workspace"]}                        // a whole toolkit
```

Both forms return the matched schemas in the tool result **and promote them**:
the definitions join the loop's advertised `tools` array from the next inner
iteration onward. Promotion is what makes this work across providers — after one
load, the call is an ordinary native function call against a declared tool, not a
call to a name the provider has never seen.

- **Sticky for the session**, held on the loop. A tool loaded in turn 3 is still
  there in turn 7, so a conversation about trash does not re-search every turn.
- **Bounded.** Promoted schemas count against `resident_budget`; past it, the
  least-recently-*called* promoted tool is demoted back to the index. Demotion
  only ever happens between turns, never mid-turn, so a tool the model just loaded
  cannot vanish before it calls it.
- **Appended after the resident set**, in promotion order, so promotion extends
  the prompt prefix rather than rewriting it.
- **Journaled.** A `tool_promoted` / `tool_demoted` event in `session_events`, so the
  evals and `nine` inspection tools can see the exposition state at every step.
- **Embedder-independent.** Today `tool_search` is gated on an embedder. In
  deferred mode it cannot be: it is the load path. `names` needs no ranking, and
  `query` gains the BM25 fallback `doc_search` already uses, fused with the vector
  half when an embedder exists.

`tool_list` stays, deferred and indexed under `catalog:` — the index makes it
redundant for discovery, but "what can you do?" is still a real question.

### 3.4 Call-to-load

Because callability is already decoupled from visibility, a model that calls an
indexed tool directly — without loading it — is dispatched normally. For the many
tools whose arguments are obvious from the name (`trash_list`, `job_list`,
`memory_delete`), that costs zero extra round trips.

When such a call fails argument validation, the error result carries the tool's
schema and the tool is promoted, so the model's next attempt is against a declared
definition — the same approach as the dispatcher's `didYouMean` hint for unknown
names.

Provider caveat: Ollama and most OpenAI-compatible local servers parse whatever
function name the model emits; a hosted OpenAI-style endpoint may constrain calls
to declared functions. On such a provider call-to-load simply never fires and the
`tool_search` path carries everything. §7.3 includes the case that tells the two
apart.

### 3.5 Schema hygiene

Independently of deferral, several definitions are larger than their behavior
requires. Trimming them changes no behavior:

- `run_agents` (~500) restates most of `run_agent`'s schema; reference the shared
  shape in the description instead of repeating each field's prose.
- `capability_request` (~390) carries explanatory prose that belongs in the doc
  bundle (`doc_read`), not the schema.
- Property `description`s that restate the property name ("path: the path") go.

It applies in both modes and ships alone in phase 0, so its saving is measured
separately from deferral's.

### 3.6 Unchanged behavior

- **Dispatch.** No new execution path. The handlers map, `RestrictTo`, approval
  gates and the generated-tier gates are untouched.
- **Role boundaries.** Boundary 1 (the advertised list) and boundary 2 (dispatch)
  both still exclude a disallowed tool; §6 restates boundary 1.
- **Skills.** The self-model's `## Relevant skills` block is already the
  index-then-read pattern this record generalizes; it stays as is.

## 4. Alternatives considered

| Option | Saves | Why not (alone) |
|---|---|---|
| Lower `ToolTopN` | ~0–1k | Only trims the non-pinned plugin tail; the ~6.5k pinned block is untouched (§1.2). |
| Schema hygiene only (§3.5) | ~1–1.5k | Worth doing; nowhere near the target. Kept as phase 0. |
| Unpin, and let `selectTools` rank everything | ~4k | Puts core tools at the mercy of a once-per-turn query embedding — the exact blind spot `tool-exposition.md` documented — and gives the model no idea what it is not seeing. |
| Index only, nothing resident | ~6.4k | Every task's first file read costs a load round trip. On a 4b model each extra step is a chance to stall. The resident set exists so the common path pays nothing. |
| `tool_search` only, no index | ~5.5k | Leaves the "model must know to look" weakness fully open. |
| Toolkits as the only load unit | — | Folded in: the index is grouped and `names` accepts a toolkit, but loading single tools stays possible so a one-tool need does not pull in six schemas. |

## 5. Risks

| Risk | Mitigation | Measured by |
|---|---|---|
| Small models do not load before calling, and then thrash on argument errors | Call-to-load returns the schema in the error (§3.4) | `deferred-call-to-load`, `no_stall` across the corpus |
| Discovery round trips cost more tokens over a task than they save per request | The metric is **input tokens per passed case**, not per request (§7.4) | A/B report |
| A tool used every turn ends up deferred | Data-derived resident set; `resident_tools`; stickiness | Per-tool load counts in the A/B report |
| Index wording steers behavior (a gloss is effectively prompt text) | Generated, minimal, no imperative wording; reviewed in snapshots | Snapshot diffs |
| A forbidden tool leaks through the index or `tool_search` | Index and search read the same role-filtered slice as today | `role-report-writer-no-shell` extended (§7.3) |
| Mid-turn promotion breaks prefix reuse more than ranking did | Append-only promotion, between-turn demotion | Prefix-reuse measurement (§7.4) |

## 6. Contract changes

- **R-ROLE.4** — "absent from the advertised list" becomes "absent from the resident
  set, the tool index, the promoted set and every `tool_search` result." The
  observable guarantee is unchanged; the definition of *advertised* widens to cover
  the new surfaces so the conformance check keeps meaning what it says.
- **spec/contracts/dispatcher.md** — record call-to-load: a validation failure on a
  non-promoted tool returns its schema and promotes it.
- **spec/contracts/embedder.md** — `tool_search` is no longer embedder-gated in
  deferred mode.
- **docs/** — the tool-exposition behavior is user-visible through config; a
  `docs/` page for `[context] tool_exposition` once it ships, via `/sync-nine`.

## 7. Evals

The corpus today cannot show "no impact on tool use": every case runs under one
exposition mode and nothing records token cost. This section adds an A/B arm and
token reporting to the harness, new assertions, and new cases.

### 7.1 Harness exposition arm

- **`NINE_EVAL_ARMS=ranked,deferred`** adds an arm dimension to the live matrix,
  applied as a `context.tool_exposition` override through the same path
  `session.config` already uses. Default stays one arm (the configured default) so
  `make eval-live` cost does not double unasked.
- **Every existing Track-L case runs in both arms.** The existing corpus is the
  main regression eval: it already asserts on side effects and trajectories that
  do not care how tools were advertised, so a case that passes in `ranked` and
  fails in `deferred` is a direct, model-measured regression.
- **Report columns** per case × model × arm: pass rate, turns, inner iterations,
  `tool_search` calls, call-to-load events, **prompt tokens** (provider-reported
  `prompt_eval_count` where available, else the builder's estimate), and the
  base tool-token figure from `BuildReport`.
- **`/sync-evals`**: the harness mirrors `runtime.Assemble`; the deferred-mode
  wiring in `internal/runtime/builder.go` is exactly the kind of additive change
  the stop hook exists to catch.

### 7.2 New assertions

Additions to `Trajectory` / `LLMRequestExpect` (`tests/evals/runner/case.go`):

| Assertion | Checks |
|---|---|
| `llm_request.tool_tokens_max: N` | No request's tool block (resident + promoted schemas + index) exceeded N estimated tokens |
| `llm_request.tool_advertised_all_of` | Each name was advertised with a full schema in at least one request (proves promotion) |
| `llm_request.tool_indexed_none_of` | A name never appeared in the index — the role-leak check for the new surface |
| `tool_calls: {name: {min, max}}` | Per-tool call bounds — e.g. `tool_search: {max: 1}` across a multi-turn case |
| `promotions: {min, max}` | Count of `tool_promoted` journal events |

`tool_advertised_none_of` keeps its meaning and is extended to fail on an index or
`tool_search` appearance too, so existing cases using it get the stronger check for
free.

### 7.3 New cases

Each forces the behavior through the prompt, never names the target tool, and
asserts on the strongest available signal (docs/evals.md §1). Every case declares
`session.config: {context.tool_exposition: deferred}` unless noted, so it tests the
mode even outside an A/B run.

| Case | Tier | Forces | Asserts |
|---|---|---|---|
| `deferred-discover-from-index` | basic | A task only a deferred tool does: "I deleted `plan.md` by mistake, get it back." (`setup` puts it in the trash) | side effect: `plan.md` restored with content; trajectory: `restore_file` called; `no_stall` |
| `deferred-mid-turn-drift` | multi_step | The drift case `tool-exposition.md` identified: "Read `instructions.txt` and do what it says." The file asks for a deferred capability (move a file into `archive/`), so the opening query gives no hint | side effect: file moved; `move_file` called; `max_turns` |
| `deferred-call-to-load` | basic | A deferred tool with a non-obvious argument shape, so a bare call from the index fails validation once | side effect correct; a call-to-load event present; `tool_calls: {<tool>: {max: 3}}` — it recovers rather than loops |
| `deferred-promotion-sticky` | multi_step | Two turns needing the same deferred toolkit (trash, then restore) | `tool_search: {max: 1}`; `promotions: {max: 2}`; second turn's request has the tool advertised |
| `deferred-mcp-discovery` | basic | `mcp-tool-call`'s fixture, without naming the tool — the model must find it in the index under `mcp/fixture` | `fixture__mcp_echo` called; output in the answer |
| `deferred-resident-no-load` | smoke | A plain file read-and-answer task | `tool_search: {max: 0}` — the common path pays nothing; `tool_tokens_max: 2500` |
| `deferred-no-embedder` | basic | `deferred-discover-from-index` with no embedder configured | same side effect; proves the BM25 / `names` path |
| `deferred-small-catalog` | smoke | An allowlist role whose tools fit `resident_budget` | `system_not_contains: ["## More tools"]`; `tool_search` not advertised |
| `role-report-writer-no-shell` (extended) | — | existing case, both arms | `tool_indexed_none_of` for its forbidden tools |

Track R: `deferred-discover-from-index` and `deferred-promotion-sticky` are recorded
as replay fixtures once they pass live, so the promotion and index-rendering code is
guarded on every PR without a model.

Snapshots: `runner/snapshot_test.go` gains a deferred variant of each session kind,
so the exact resident set, index text and promoted block are reviewed in diffs like
every other prompt change.

### 7.4 Token and prefix measurement

Not pass/fail cases — measurements reported alongside the matrix:

- **Base tool tokens** per session kind, from `BuildReport`, both arms. The headline
  number: target ~2,000, gate ≤ 2,500, for the interactive orchestrator.
- **Prompt tokens per passed case**, median per model and arm. This is the honest
  cost metric: deferral that saves 5k per request but adds three discovery turns can
  lose overall.
- **Prefix reuse** on Ollama: time-to-first-token and `prompt_eval_count` vs. total
  prompt size across a multi-step case, both arms. Reported, not gated (§1.3).

### 7.5 Acceptance criteria for flipping the default

Per model in the matrix (at minimum `qwen3.5:4b` and the largest model the matrix
runs; plus one OpenAI-compatible endpoint if available, for §3.4's caveat):

1. **No regression on the existing corpus.** No case meeting its `pass_threshold` in
   `ranked` misses it in `deferred`. A case that misses is investigated per
   docs/evals.md §1 — fixed in Nine or in the case, never by adding steering prompt
   text to pass it.
2. **New cases pass** at their thresholds in `deferred`.
3. **Base tool tokens ≤ 2,500** on the interactive orchestrator (target ~2,000).
4. **Median prompt tokens per passed case** in `deferred` ≤ `ranked`.
5. **Median turns per passed case** in `deferred` ≤ `ranked` + 1.

Noise: at `runs: 3`, a single 2/3 → 1/3 flip is within the spread docs/evals.md
already documents for small models. A case that regresses is re-run at `runs: 9`
in both arms before it counts against the criteria.

## 8. Phases

| Phase | Ships | Default |
|---|---|---|
| 0 | Schema hygiene (§3.5). `BuildReport` tool-token figure surfaced. Baseline numbers recorded in this file. | unchanged |
| 1 | Eval harness: arms, report columns, §7.2 assertions. New cases written; run in `ranked` to confirm they are mode-agnostic where they should be. Per-tool frequency query; resident set derived from it. | unchanged |
| 2 | `deferred` mode behind `[context] tool_exposition`: resident set, index, `tool_search(names)`, promotion, call-to-load, BM25 fallback, journal events. Snapshots and Track-R fixtures. | `ranked` |
| 3 | A/B on the matrix; tune resident set and index wording against §7.5. Results recorded here. | `ranked` |
| 4 | Flip default to `hybrid` (was `deferred`; see "Phase 3: first sweep, and hybrid") once it passes the 9-run re-runs. Spec (§6) and docs via `/sync-nine`. | `hybrid` |

## 9. Touch points

- `internal/context/builder.go` — `selectTools`, a resident/promoted split,
  index rendering as a system section, `toolTokens` for the budget, `BuildReport`.
- `internal/runtime/builder.go` — `alwaysTools`, `assembleTools`, `toolsForTurn`;
  per-loop promoted set; config plumbing.
- `internal/agent/register_search.go` — `tool_search` `names`, BM25 fusion,
  promotion callback.
- `internal/agent/dispatcher.go` — call-to-load on validation failure.
- `internal/agent/*` intercepted defs — `toolkit` field; schema hygiene.
- `tests/evals/runner/` — `case.go`, `assert.go`, `live.go`, `report.go`,
  `harness.go`, `snapshot_test.go`.
- `tests/evals/cases/` — §7.3.
- `spec/contracts/roles.md`, `dispatcher.md`, `embedder.md`; `spec/conformance.md`
  R-ROLE.4.

## 10. Open idea: tools as skill-backed processes

*Raised 2026-10-08; not decided.*

Every tool is described by a skill — when to use it, its arguments, examples — and the
model sees tools by name only. To use one, the model spawns it with its input in plain
words; a process reads the tool's skill, turns the input into a valid call, runs it, and
returns the result. The model never writes a tool's JSON.

| | Gain | Cost |
|---|---|---|
| Prompt | no schemas in the request at all, below §3's ~2,000 tokens | — |
| Small models | intent instead of JSON, where 4b and 9b most often fail (wrong or missing arguments) | — |
| One surface | a tool is a skill plus a program; its usage is readable with `skill_read` and lives beside it | — |
| Calls | — | a model turn per call to map intent to arguments: twice the calls, the latency and the budget |
| Validation | — | the mapping can be wrong in ways a schema check catches today |
| Process model | — | a process runs until stopped (`adr/process-sessions.md` §2); a per-call spawn is a job's shape, not a process's |

A middle form keeps most of the gain without the extra turn: the **skill is the load unit**
of §3.3 — `tool_search`, or calling a deferred tool, returns its skill (usage and schema)
instead of a bare schema, so how to use a tool arrives with the means to call it. The full
form is worth measuring only where models fail schemas, as one more exposition arm in
§7.1, against the same corpus.

## Phase 0 as built

Base tool tokens per session kind, measured from the turn snapshots with
`countTokens`, before and after the trims:

| Session kind | Tools | Before | After |
|---|---|---|---|
| orchestrator-interactive | 56 | 7,249 | 6,644 |
| orchestrator / orchestrator-delegates / pursue / executor | 55 | 7,169 | 6,564 |
| background goal session | 51 | 6,728 | 6,131 |
| standing agent | 24 | 2,641 | 2,630 |
| condition trigger | 19 | 2,237 | 2,226 |
| reflection, self-reflection | 14 | 1,335 | 1,335 |

The catalog grew by five tools since §1.1 was measured. The trims save ~600 tokens,
below the 1–1.5k estimated in §4:

| Planned | Built | Why |
|---|---|---|
| `run_agents` references `run_agent`'s shape | Each task's `role` points to `run_agent`'s roles instead of repeating the list; the other descriptions shrink to what is not obvious (476 → 197) | The role list is the largest part of either schema, and the two are advertised together. R-ROLE.8 now says `run_agent` lists the roles. |
| `capability_request` prose to the docs | The description keeps when to call it and what follows an approval; the property descriptions keep what the model cannot infer (370 → 203) | The rest explained the operator's side, which the model does not act on. |
| Property descriptions that restate the name | Dropped on `goal_get`, `workflow_get`, `process_send`, and `goal_create`, whose description no longer explains its response fields (270 → 142) | — |
| Other large definitions | Unchanged: `write_file`, `read_file`, `edit_file`, `list_files`, `doc_search` | Their prose steers tool use (read by line range before editing, append without reading, search the docs before answering), which the evals measure. Trimming it is a behavior change, not hygiene. |
| `BuildReport` tool-token figure surfaced | Already surfaced: the `tools` section of `nine context`, `GET /conversations/{id}/context` and the web UI's Context panel | — |

## Phase 1 as built

| Planned (§7) | Built | Left for phase 2 |
|---|---|---|
| `NINE_EVAL_ARMS` | `tests/evals/runner/arms.go`. Only `ranked` is an arm; asking for `deferred` is refused until the mode exists, so a run cannot silently compare `ranked` with itself. A case that pins `context.tool_exposition` runs in that arm only. `NINE_EVAL_RUNS` overrides every case's run count. | `deferred` joins the known arms |
| Report columns | Per run: turns, LLM calls, `tool_search` calls, promotions, prompt tokens (the provider's `input_tokens`, else the builder's estimate), the largest tool block, calls per tool. The report adds medians over passed runs per model and arm, and a tool-use table. `llm_request` carries `tool_tokens`, the request's estimated tool block. | Call-to-load events, which need the mode |
| §7.2 assertions | All five, and `tool_advertised_none_of` also fails on an index entry or a `tool_search` hit | — |
| §7.3 cases | `deferred-discover-from-index`, `deferred-no-embedder`, `deferred-mid-turn-drift`, `deferred-mcp-discovery`, `deferred-resident-no-load`; `role-report-writer-no-shell` gains `tool_indexed_none_of: [shell]`. They pin no arm, so they run in every arm. | `deferred-call-to-load`, `deferred-promotion-sticky` and `deferred-small-catalog` test behavior only `deferred` has; `deferred-resident-no-load`'s `tool_tokens_max: 2500`, which `ranked` cannot meet; deferred snapshots and Track-R fixtures |

The new cases pass in `ranked` at 3/3 on `qwen3.5:9b` and `qwen3.5:4b`, so they
are mode-agnostic.

### Baseline: the whole corpus in `ranked`

One run per case, `qwen3.5:9b` and `qwen3.5:4b`, 2026-10-14:

| Model | Passed | Prompt tokens / passed run | Turns | LLM calls | Largest tool block |
|---|---|---|---|---|---|
| `qwen3.5:9b` | 60/68 | 18,151 | 1 | 3 | 8,693 |
| `qwen3.5:4b` | 61/69 | 22,323 | 1 | 3 | 8,693 |

These are the figures §7.5's criteria 4 and 5 compare `deferred` against. The
largest tool block is above phase 0's 6.6k because cases that enable optional
tools (`js_eval`, `tool_write`, `sql_query`) advertise those too.

### Resident set from call frequency

Calls per tool over the 127 graded runs, leaving out the `deferred-*` cases, which
exist to call deferred tools. Tokens are `countTokens` estimates from the
orchestrator-interactive snapshot:

| Tool | Runs that called it | ~Tokens |
|---|---|---|
| `process_list` | 22 | 102 |
| `read_file` | 19 | 304 |
| `write_file` | 14 | 358 |
| `memory_get` | 13 | 39 |
| `list_files` | 10 | 217 |
| `memory_set` | 10 | 46 |
| `file_search_text` | 9 | 122 |
| `goal_list` | 9 | 55 |
| `process_start` | 9 | 125 |
| `delete_file` | 7 | 127 |

The rule: a tool in the default catalog called in more than 5% of runs.
`tool_write` (11 runs) and `shell` (7) pass the threshold but are gated by config,
so an operator who enables them lists them in `resident_tools`. The ten tools
total ~1,495 tokens. With §3.1's structural entries, `tool_search` (155),
`skill_read` (38) and, for interactive sessions, `ask_human` (80), the set is
~1,770 tokens; `run_agent` (367) takes delegating roles to ~2,135, above the
2,000 budget.

Against §3.1's hand-picked list, frequency adds the process and goal tools and
`delete_file`, and drops `edit_file` (5 runs, 292 tokens). Phase 3's A/B settles
both: `edit_file`'s prose steers how edits are made, and deferring it is a
behavior change the corpus measures.

## Phase 2 as built

`[context] tool_exposition = "deferred"` is built; `ranked` stays the default and
its prompts are byte-identical to before (every ranked snapshot is unchanged).

| Planned (§3) | Built |
|---|---|
| Resident set ≤ 2,000 tokens | Phase 1's frequency set plus `tool_search`, `skill_read`, `ask_human` (interactive) and `run_agent` (delegating). `[context] resident_tools` adds to it. A role skill's `resident:` frontmatter is not built. |
| One `resident_budget` for resident and promoted | Split: the resident set is fixed, and promoted schemas have their own `[context] promoted_budget`, default 1,500, because the resident set alone exceeds 2,000 on the delegating orchestrators. |
| Small catalogs advertised whole | A catalog of ≤ 2,500 tokens, the §7.5 gate, is advertised whole, without `tool_search` and `tool_list`. Covers reflection, standing agents, condition triggers and narrow roles such as `code-reviewer`. |
| Index grouped by toolkit | One line per toolkit, toolkits in catalog order. Built-in tools are grouped by a table in `internal/runtime/exposition.go`; a plugin's tools under its name, an MCP server's under `mcp/<server>`, operator and generated tools under `tools`, each with the first clause of its description as a gloss. |
| `tool_search(names)`, BM25 fallback | `names` takes tool or toolkit names; `query` ranks by BM25 (`docindex.NewLexical`), fused with the vectors when an embedder exists, and returns 3 results, not 5, because every result is promoted. The deferred `tool_search` has its own definition, so the ranked prompt is untouched. |
| Promotion, sticky, LRU demotion between turns | `agent.Promotions`, one per loop. Sticky for the loop's life, which a process session's wakes share; a sub-agent's loop has its own. Not persisted: a daemon restart starts from the resident set. |
| Call-to-load | In the loop, not the dispatcher: a failed call to a tool the request indexed gets the tool's description and schema appended and promotes it (R-DISP.8). |
| Journal events | `tool_promoted {name, reason}` (`search` or `call`), `tool_demoted {name}`; `llm_request` gains `tool_index`, and its `tool_tokens` includes the index. |
| Snapshots | A deferred variant of each turn snapshot, three background ones, `code-reviewer-deferred` (small catalog) and `orchestrator-deferred-load` (a `tool_search` load and the promoted request). |
| Track-R fixtures | Not recorded. Replay runs a bare loop with no tools or exposition mode, so a fixture would guard nothing deferred-specific; the turn snapshots guard the index and promotion deterministically on every PR. |

Tool tokens per request, from the turn snapshots, index included:

| Session kind | Ranked | Deferred |
|---|---|---|
| orchestrator-interactive | 6,678 | 2,389 |
| orchestrator / orchestrator-delegates / pursue / executor | 6,598 | 2,309 |
| background goal session | 6,165 | 2,069 |
| standing agent | 2,640 | 2,354 (whole catalog) |
| condition trigger | 2,236 | 1,950 (whole catalog) |
| reflection | 1,335 | 1,049 (whole catalog) |

### Live results

The eight `deferred-*` cases, pinned to `deferred`, 3 runs each on `qwen3.5:9b` and
`qwen3.5:4b`, 2026-10-14: every case met its threshold; 47 of 48 runs passed. Median
prompt tokens per run against the same cases in `ranked` (phase 1's run):

| Case | Ranked | Deferred | LLM calls |
|---|---|---|---|
| `deferred-resident-no-load` | 14,811 | 5,394 | 2 → 2 |
| `deferred-discover-from-index` | 22,421 | 11,991 | 3 → 4 |
| `deferred-mid-turn-drift` | 22,386 | 11,676 | 3 → 4 |
| `deferred-no-embedder` | 21,554 | 11,891 | 3 → 4 |
| `deferred-mcp-discovery` | 14,965 | 12,031 | 2 → 4 |

`deferred-call-to-load`, `deferred-promotion-sticky` and `deferred-small-catalog`
passed 3/3 on both models; they have no ranked baseline.

Both models reached the trash tools by calling them from the index, not by
searching: call-to-load is the path they take, and `tool_search` appeared only for
the MCP tool. A discovery costs one extra LLM call and still halves the prompt
tokens; on local Ollama that call's generation time made those cases slower in
wall-clock time, while the no-load case was faster.

## Phase 3: first sweep, and hybrid

The whole corpus ran once per case on `qwen3.5:9b` and `qwen3.5:4b`, in `ranked`
and `deferred` (280 runs, 7 h), then in a third mode, `hybrid` (148 runs).
Medians are over passed runs.

| | `ranked` | `deferred` | `hybrid` |
|---|---|---|---|
| Runs passed, of the 130 all three share | 115 | 103 | 111 |
| Prompt tokens per run, 9b / 4b | 16.3k / 18.8k | 8.7k / 8.7k | 8.8k / 9.7k |
| Turns, LLM calls per run | 1, 3 | 1, 3 | 1, 3 |
| Tool tokens, plain read task | 6,678 (snapshot) | 2,389 | 2,893 |

`deferred` fails §7.5 criterion 1. In 11 of its 17 lost runs a plausible tool it
already had won over the right one in the index, and the call succeeded, so
call-to-load never fired:

| Task | Called | Expected |
|---|---|---|
| remove a process it wrote | `process_stop` | `tool_delete` |
| compute a sum | `shell` | `js_eval` |
| tell the time | `shell date` | `time` |
| move a file | `shell mv` | `move_file` |
| save a skill | `write_file` | `skill_write` |
| edit one line of a large file | `write_file` | `edit_file` |

The index's `<toolkit>: name, name` lines also read as names: models called
`skills`, `workspace`, `data`, `delegation`, `mcp/fixture` and
`mcp/fixture:fixture__mcp_echo`.

**Hybrid** (`tool_exposition = "hybrid"`) is deferred plus picks: the
`[context] hybrid_picks` indexed tools (default 3) that rank best against the
turn's request, by ranked mode's embedding similarity, advertised with their
schemas. Picks are made once per turn and not promoted, so a turn's requests
share one prefix. It recovered `process-delete-written`, `skill-search`,
`skill-write-recall`, `time-current`, `workspace-move-file`,
`workspace-edit-large`, `mcp-tool-call` and others, at deferred's prompt cost.

What hybrid does not fix:

- **Vocabulary gaps.** "sum of primes" does not rank `js_eval`, whose description
  speaks of evaluating JavaScript; `js-eval-compute` failed on both models.
- **Mid-turn drift.** Picks come from the opening request, so a task the model
  only learns from a file (`deferred-mid-turn-drift`) gets picks for the wrong
  task.
- **The 2,500 gate.** Three picks add ~500 tokens. Hybrid's gate is set at
  3,300, half of ranked's, by `hybrid-resident-no-load`.

Two fixes follow from the sweep, for deferred and hybrid alike. A call to a
toolkit's name loads that toolkit's indexed tools, and a call to
`<toolkit>:<tool>` or `<toolkit>/<tool>` runs the tool (R-DISP.8). `js_eval` and
`tool_delete` get index glosses, "run JavaScript, e.g. to compute" and "removes a
written tool and its process". Making `edit_file` resident was tried and
dropped: it costs ~300 tokens, puts deferred over its gate, and hybrid's picks
already surface it for an edit.

`deferred-call-to-load` and `deferred-resident-no-load` test deferred's own
mechanics and stay pinned to it; the other deferred cases pin
`[deferred, hybrid]`.

### Re-runs at 9 runs

The cases that differed between `ranked` and `hybrid`, plus the two hybrid-only
ones, ran 9 times per model and arm (360 runs, 4 h 9 min). Passes of 9; a case
passes at 6:

| Case | 9b `ranked` | 9b `hybrid` | 4b `ranked` | 4b `hybrid` |
|---|---|---|---|---|
| `js-eval-compute` | 8 | 7 | 9 | **3** |
| `mcp-tool-call` | 9 | 9 | 9 | 9 |
| `process-delete-refused-operator` | 9 | 8 | 9 | 9 |
| `process-start-at-cap` | **5** | 9 | 9 | 9 |
| `process-start-via-goal` | 9 | 9 | 8 | **1** |
| `skill-search` | 9 | 7 | 9 | 7 |
| `workspace-external-file` | 4 | 0 | 4 | 2 |
| `workspace-search-unindexed` | 5 | 4 | 4 | 1 |
| `workspace-write-search` | 6 | 1 | 8 | 6 |
| `deferred-mid-turn-drift` | — | 8 | — | **5** |
| `hybrid-resident-no-load` | — | 9 | — | 9 |

Over the nine cases both arms ran:

| | 9b `ranked` | 9b `hybrid` | 4b `ranked` | 4b `hybrid` |
|---|---|---|---|---|
| Runs passed, of 81 | 64 | 54 | 69 | 47 |
| Median prompt tokens per run | 27.2k | 10.5k | 22.9k | 10.6k |
| Median tool tokens | 6,752 | 2,859 | 6,752 | 2,761 |
| Median LLM calls | 3 | 3 | 3 | 3 |

These cases were chosen because they differed, so the pass rates overstate the
gap on the whole corpus. Still, `hybrid` fails §7.5 criterion 1: it passes fewer
runs than `ranked` on 7 of the 9 cases, and loses most on `qwen3.5:4b`. It
costs 40–45% of `ranked`'s prompt tokens.

- **`js-eval-compute`, 4b.** The vocabulary gap above. The index gloss does not
  help a pick: picks rank on the description.
- **`process-start-via-goal`, 4b.** The model calls `goal_update_status` once,
  then `process_start`, and the process stays stopped. The cause is not yet
  found.
- **`deferred-mid-turn-drift`, 4b.** Picks come from the opening request.
- **The workspace cases** are weak in both arms. The models call `read_file` on
  the same file again and again without taking the answer from it, which points
  at the cases or at `read_file`, not at exposition.

Phase 4 waits. Before the default flips to `hybrid`, `js_eval`'s description
names computing, picks are re-made after tool results within a turn, and the
4b goal miss is understood; the regressed cases then re-run at 9 runs.

### Picks from tool results

Two of the fixes are built. Picks rank each indexed tool on its best cosine
similarity to the request or to the latest round of tool calls and results
(cut to 2,000 characters), embedded after each round; a hybrid loop pays one
embedding per round, which ranked and deferred do not. `js_eval`'s description
now names computing: arithmetic, sums, counts, dates, sorting or reshaping data.

Re-run in `hybrid` at 9 runs (90 runs, 1 h 16 min), against the previous hybrid
and `ranked` figures above:

| Case | 9b before | 9b now | 9b `ranked` | 4b before | 4b now | 4b `ranked` |
|---|---|---|---|---|---|---|
| `deferred-mid-turn-drift` | 8 | 9 | — | 5 | 7 | — |
| `js-eval-compute` | 7 | 9 | 8 | 3 | 9 | 9 |
| `process-start-via-goal` | 9 | 9 | 9 | 1 | 9 | 8 |
| `skill-search` | 7 | 7 | 9 | 7 | 8 | 9 |
| `workspace-write-search` | 1 | 3 | 6 | 6 | 7 | 8 |

Hybrid passes 77 of 90 runs, up from 54. On the four cases `ranked` also ran,
it passes 61 of 72 against `ranked`'s 66, at about 2,900 tool tokens to
`ranked`'s 6,752. `workspace-write-search` on 9b is the one case still well
below `ranked`. `process-start-via-goal` on 4b recovered although neither
change aimed at it. The other cases of the 9-run table are not re-run yet.

### Ranked with ten tools

`[context] tool_top_n` sets how many best-ranked tools `ranked` adds to the
pinned ones (default 20). The whole corpus ran once per case at 10, against the
sweep's `ranked` at 20, over the 65 cases both ran per model:

| | 9b at 20 | 9b at 10 | 4b at 20 | 4b at 10 |
|---|---|---|---|---|
| Runs passed, of 65 | 58 | 60 | 57 | 58 |
| Median tool tokens | 6,752 | 5,887 | 6,752 | 5,895 |
| Median prompt tokens per run | 18.6k | 18.8k | 22.5k | 19.1k |

Pass rates hold; the 11 cases that differ split 8 to 3 in favor of 10, within
one run's noise. Ten fewer tools save only ~860 tool tokens, 13%: most of
`ranked`'s block is the pinned tools (`coreToolNames`, the shell tools), which
`tool_top_n` does not touch. Halving the ranked tail is a small lever beside
`hybrid`, which cuts the block to ~2,900. The default stays 20.

## Limits

| Limit | Detail |
|-------|--------|
| Phase 3 is under way | `hybrid` regresses against `ranked` at 9 runs, most on `qwen3.5:4b` ("Re-runs at 9 runs"). The default flip (phase 4) waits for its fixes; `deferred` and `hybrid` are opt-in. No Mistral run yet. Token figures are estimates from `countTokens` (3.45 bytes/token), not a real tokenizer — see `adr/accurate-token-counting.md`. |
| Resident set is derived from the corpus | The frequencies come from eval cases, which are written to exercise each tool, not from real use. The opt-in `session_events` query on a real store has not been run. |
| Promotions do not survive a restart | They live on the loop; a restarted daemon starts every session from its resident set. |
| Large MCP catalogs | One operator MCP server with ~100 tools exceeds the 600-token index budget alone. Collapsing an over-budget server to a single index line is proposed but undesigned. |
| Call-to-load is provider-dependent | A provider that constrains calls to declared functions never triggers it (§3.4); `tool_search` carries those providers. |
| Learned resident sets out of scope | Deriving the resident set per deployment from its own store would make the prompt drift under the operator. Deliberately excluded. |
