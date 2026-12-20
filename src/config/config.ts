/**
 * Port of internal/config/config.go: the nine.toml schema (Config and its
 * sub-tables), the TOML loader with schema migrations and retired-key
 * refusals, and load-time validation.
 *
 * Property names are the Go `toml` tags verbatim (snake_case), so a parsed
 * TOML document maps 1:1 onto the interfaces below and the file format stays
 * byte-compatible with the Go original. Go struct methods are exported
 * functions taking the struct as their first argument.
 */
import { readFile } from "node:fs/promises";
import { parse as parseToml } from "smol-toml";

import { log } from "../util/logger.js";
import { value as logsafeValue } from "../logsafe/logsafe.js";
import { parse as parseCron } from "../cron/cron.js";

export interface Config {
  // SchemaVersion is the shape of this file, not the version of Nine that
  // wrote it (docs/versioning.md §Config schema). It exists so an
  // incompatible change to the config layout can be detected rather than
  // silently half-applied, and it is deliberately in place *before* the
  // first such change: a version added afterwards cannot tell an old file
  // from a new one.
  //
  // Absent means 1. Every file written before this field existed is a
  // schema-1 file, so omitting it stays correct rather than becoming a
  // missing-value error on every existing deployment.
  schema_version: number;

  llm: LLMConfig;
  daemon: DaemonConfig;
  plugins: PluginsConfig;
  memory: MemoryConfig;
  embeddings: EmbeddingsConfig;
  workspace: WorkspaceConfig;
  skills: SkillsConfig;
  hitl: HITLConfig;
  planning: PlanningConfig;
  roles: RolesConfig;
  // process are the `[[process]]` blocks: the processes this file declares
  // (adr/process-sessions.md), and processes their shared limits.
  process: ProcessConfig[] | null;
  processes: ProcessesConfig;
  // board is the `[board]` table: limits for the orchestrator board
  // (adr/orchestrator-board.md §2.4).
  board: BoardConfig;
  tools: ToolsConfig;
  mcp: MCPConfig;
  // notifications is the `[notifications]` table: outbound sinks for the
  // human-facing feed (F-e, ROADMAP §5).
  notifications: NotificationsConfig;
  // context is the `[context]` table: how tools reach the model's context
  // (adr/deferred-tool-schemas.md).
  context: ContextConfig;
  // api is the `[api]` table: HTTP API server configuration for remote access
  // to Nine's functionality (spec/contracts/api.md). The API runs as a separate
  // process that communicates with the daemon via Unix socket.
  api: APIConfig;

  // webui is the `[webui]` table: which built-in web UI the API server serves.
  // "v1" (default) is the original app from web/; "v2" is the brutalist
  // redesign from web2/. Both are embedded; the toggle only picks one.
  webui: WebUIConfig;

  // agents is the `[agents]` table: how sub-agent loops are spawned
  // (adr/agent-processes.md).
  agents: AgentsConfig;

  // bootstrap is the `[bootstrap]` table: a declarative self-model seeded on
  // first boot (adr/personality-pattern.md §4). It exists so a packaged
  // instance starts knowing who it is, rather than starting as generic Nine and
  // being told in its first conversation.
  bootstrap: BootstrapConfig;

  // plugin holds per-plugin `[plugin.<name>]` tables (singular), sibling to the
  // plural `[plugins]` subsystem table above — the same split `[agent]` and
  // `[[agent]]` already use. It carries operator settings passed through to a
  // plugin as environment variables, so an operator can configure a plugin Nine
  // has never heard of without a rebuild (docs/plugin-capabilities.md §3).
  plugin: Record<string, PluginEntry> | null;

  // Tool holds per-tool `[tool.<name>]` tables (singular), sibling to the plural
  // — deliberately absent: `[[tool.<name>]]` is refused from the raw TOML at
  // load (retiredToolKeys below), with the toolvm removal.
}

// PluginEntry is one `[plugin.<name>]` table. Its settings are schema-less on
// Nine's side: keys are copied through verbatim as environment-variable names so
// they match what a plugin's own README documents, and values are TOML scalars,
// stringified. Both are validated at load (validate), so a bad key or a
// non-scalar value is a config error rather than a surprise at spawn.
export interface PluginEntry {
  // persist_cache keeps the plugin's cache directory across restarts
  // (docs/plugin-capabilities.md §4). Default false. Declared here so the table
  // shape is stable; it is wired in the cache-dir phase.
  persist_cache: boolean;

  // settings are operator-supplied environment variables handed to the plugin
  // process at spawn, layered on top of Nine's built-in defaults (operator
  // values win on a duplicate key). Reserved keys and Nine's own spawn vars
  // cannot be set here.
  settings: Record<string, unknown> | null;
}

// Tool exposition modes for [context] tool_exposition.
export const ToolExpositionRanked = "ranked";
export const ToolExpositionDeferred = "deferred";
export const ToolExpositionHybrid = "hybrid";

// ContextConfig is `[context]`.
export interface ContextConfig {
  // tool_exposition is "ranked" (the default): every pinned tool and the
  // best-ranked rest are advertised with their schemas. "deferred" advertises
  // a small resident set and lists the other tools by name, for the model to
  // load with tool_search or call directly.
  tool_exposition: string;
  // resident_tools are tools a deferred loop keeps resident besides the
  // built-in set, by name; plugin and MCP tool names are allowed.
  resident_tools: string[] | null;
  // promoted_budget bounds, in estimated tokens, the schemas a deferred loop
  // has loaded. 0 is 1500.
  promoted_budget: number;
  // hybrid_picks is how many of the tools a hybrid loop would only index it
  // also advertises with their schemas, best-ranked against the turn's
  // request. 0 is 3. Needs an embedder; ignored unless hybrid.
  hybrid_picks: number;
  // tool_top_n is how many tools a ranked loop advertises with their schemas
  // besides the pinned ones, best-ranked against the turn's request. 0 is 20.
  // Ignored unless ranked.
  tool_top_n: number;
  // mode is the default context-management mode for agents that do not set
  // their own: "trim" (the default) drops the oldest messages when the
  // window fills; "compact" summarizes the folded prefix into the system
  // prompt. "compact" is the intended future default.
  mode: string;
}

// ToolsConfig is `[tools]`: the per-result output cap. The sandbox host and
// generated tier that used to live under this table are gone
// (adr/modular_nine.md §9.10).
export interface ToolsConfig {
  // max_output_tokens is the per-result output cap (adr/tool-output-spill.md).
  // A result over it is spilled to the memory file store and replaced by a
  // short preview naming the path. 0 (unset) keeps agent.DefaultMaxOutputTokens.
  max_output_tokens: number;
}

// ProcessConfig is one `[[process]]` block: a process this file declares
// (adr/process-sessions.md). This file owns its definition; the runtime owns
// whether it is running, so an edit adjusts what a process does without
// restarting one that was stopped.
//
// Whether it is live or slice comes from its tool: a live tool (pursue,
// reflect, or one whose manifest says live = true) runs until stopped and drives
// a session; any other is called on each trigger, as standing tools were.
export interface ProcessConfig {
  // name is operator-chosen and stable; reconciliation keys on it.
  name: string;
  // tool is the tool that drives the process: a built-in, or an MCP plugin tool (`<server>__<tool>`).
  tool: string;
  // every and schedule are its clock, mutually exclusive: a duration ("10s")
  // or a 5-field cron expression. A process with neither wakes only on what
  // is sent or piped to it.
  every: string;
  schedule: string;
  // args is the tool's input, as a TOML table.
  args: Record<string, unknown> | null;
  // goal binds the process to a goal this file owns, created with this
  // description and named after the process: the goal's status decides
  // whether the process runs, and a goal the agent finished is never
  // resurrected. This is how a standing agent is declared.
  goal: string;
  // role is the role its session runs under; for a goal process it defaults
  // to "monitor", read-only.
  role: string;
  // delegates lets its session spawn sub-agents.
  delegates: boolean;
  // session attaches the process to another process's session instead of
  // owning one: its turns run there, with that session's history and role.
  session: string;
  // report_to pipes what the process reports to that process's session.
  report_to: string;
  // budget lowers [processes] budget for this process; it can never raise it.
  budget: BudgetConfig;
  // on lists the journal event types that trigger it (EventTypes); a live
  // process only (adr/process-sessions.md §7).
  on: string[] | null;
  // on_filter narrows which of those events reach it.
  on_filter: EventFilter;
  // event_content delivers the events' content — tool input and output, a
  // turn's input and result — as well as their metadata.
  event_content: boolean;
  // enabled defaults to true; false declares a process without starting it.
  enabled?: boolean;
}

// EventFilter narrows the journal events that trigger a process. Every field
// set must match. (Crosses the wire as JSON with the same snake_case keys.)
export interface EventFilter {
  // tool is a tool name, for tool_end events.
  tool: string;
  // sessions is "all" (the default), "conversations" or "processes".
  sessions: string;
  // session is one session id.
  session: string;
}

// EventTypes are the journal event types a process may be triggered by. LLM
// requests and replies are left out: they carry every prompt, and a process
// reacts to what happened, not to how the model was asked.
export const EventTypes = [
  "turn_start", "turn_end", "tool_end", "sub_agent_start", "sub_agent_end",
  "standing_started", "standing_stopped", "standing_failing", "standing_recovered",
  "standing_reported", "process_paused", "process_resumed", "process_deleted",
];

// validateEvents checks a process's event trigger: known types, a known
// sessions scope, and a live tool to run it.
export function validateEvents(on: string[], f: EventFilter): void {
  for (const t of on) {
    if (!EventTypes.includes(t)) {
      throw new Error(`on: ${JSON.stringify(t)} is not an event a process can be triggered by; one of: ${EventTypes.join(", ")}`);
    }
  }
  switch (f.sessions) {
    case "": case "all": case "conversations": case "processes":
      return;
    default:
      throw new Error(`on_filter.sessions ${JSON.stringify(f.sessions)} is not all, conversations or processes`);
  }
}

// isEnabled reports whether the block asks to run. Unset means yes.
export function isEnabled(c: ProcessConfig): boolean {
  return c.enabled === undefined || c.enabled;
}

// isZeroEventFilter mirrors Go's `f != (EventFilter{})` struct comparison.
function isZeroEventFilter(f: EventFilter): boolean {
  return f.tool === "" && f.sessions === "" && f.session === "";
}

// ProcessesConfig is the `[processes]` table: limits shared by every process.
export interface ProcessesConfig {
  // max_running is the one cap on processes running at once, live and slice
  // alike: it sizes the live pool, and a process Nine creates at the cap is
  // recorded and not started. 0 is the default, 14 (the ten goal sessions and
  // four standing tools the two caps it replaced allowed).
  max_running: number;
  // authoritative treats the [[process]] list as the full desired state: a
  // goal process no longer listed is removed and its goal archived at boot.
  // Never touches a goal a conversation created.
  authoritative: boolean;
  // budget is every process's default budget; a block may lower it.
  budget: BudgetConfig;
  // max_depth bounds lineage (adr/process-sessions.md §7): no process is
  // triggered by an event, or sent a pipe's message, at this depth or more.
  // 0 is the default, 2.
  max_depth: number;
  // database is the database's file (adr/process-sessions.md §8): processes
  // write it through nine:sql, conversations read it through sql_query.
  // Empty puts database.sqlite beside the store.
  database: string;
  // database_max_mb bounds its size; 0 is 100.
  database_max_mb: number;
  // statement_timeout bounds one statement ("5s"); empty is 5s.
  statement_timeout: string;
  // process_roles lists the roles a genesis-written process may run under.
  // 0 uses the default ["process"].
  process_roles: string[] | null;
}

// BoardConfig is the `[board]` table: limits shared by the board's tasks
// (adr/orchestrator-board.md §2.4).
export interface BoardConfig {
  // max_queued caps one poster's queued+running tasks; a post beyond the cap
  // is refused. 0 is the default, 100.
  max_queued: number;
}

// DefaultBoardMaxQueued is [board] max_queued when unset.
export const DefaultBoardMaxQueued = 100;

// maxQueuedOrDefault returns [board] max_queued, defaulted.
export function maxQueuedOrDefault(c: BoardConfig): number {
  if (c.max_queued <= 0) {
    return DefaultBoardMaxQueued;
  }
  return c.max_queued;
}

// DefaultMaxDepth is [processes] max_depth when unset: a process may react to
// another's work, not to a reaction to it.
export const DefaultMaxDepth = 2;

// statementTimeoutOrDefaultMs parses [processes] statement_timeout; empty is
// 5s. Returns milliseconds.
export function statementTimeoutOrDefaultMs(c: ProcessesConfig): number {
  if (c.statement_timeout === "") {
    return 5 * 1000;
  }
  let d = -1;
  try {
    d = parseDurationMs(c.statement_timeout);
  } catch {
    d = -1;
  }
  if (d <= 0) {
    throw new Error(`[processes] statement_timeout ${JSON.stringify(c.statement_timeout)}: want a positive duration such as "5s"`);
  }
  return d;
}

// maxDepthOrDefault returns [processes] max_depth, defaulted.
export function maxDepthOrDefault(c: ProcessesConfig): number {
  if (c.max_depth > 0) {
    return c.max_depth;
  }
  return DefaultMaxDepth;
}

// DefaultMaxRunning is [processes] max_running when unset.
export const DefaultMaxRunning = 14;

// BudgetConfig bounds the model turns of one process over a rolling day
// (adr/process-sessions.md §5): the turns its live program runs through
// turn(), and the tokens those turns spend. Zero means "not set here".
export interface BudgetConfig {
  turns_per_day: number;
  tokens_per_day: number;
}

// The default budget: generous enough that pursuing a goal never meets it, so
// what it stops is a loop that runs away.
export const DefaultBudgetTurnsPerDay = 200;
export const DefaultBudgetTokensPerDay = 2_000_000;

// budgetOrDefault returns [processes] budget with each unset field defaulted.
export function budgetOrDefault(c: ProcessesConfig): BudgetConfig {
  const b = { ...c.budget };
  if (b.turns_per_day <= 0) {
    b.turns_per_day = DefaultBudgetTurnsPerDay;
  }
  if (b.tokens_per_day <= 0) {
    b.tokens_per_day = DefaultBudgetTokensPerDay;
  }
  return b;
}

// within returns the budget a block's own budget gives under ceiling: each
// field the block sets, else the ceiling's.
export function within(b: BudgetConfig, ceiling: BudgetConfig): BudgetConfig {
  const out = { ...ceiling };
  if (b.turns_per_day > 0) {
    out.turns_per_day = Math.min(b.turns_per_day, ceiling.turns_per_day);
  }
  if (b.tokens_per_day > 0) {
    out.tokens_per_day = Math.min(b.tokens_per_day, ceiling.tokens_per_day);
  }
  return out;
}

// maxRunningOrDefault returns [processes] max_running, defaulted.
export function maxRunningOrDefault(c: ProcessesConfig): number {
  if (c.max_running > 0) {
    return c.max_running;
  }
  return DefaultMaxRunning;
}

// PlanningConfig controls the plan-before-execute policy
// (adr/thinking-and-planning.md). Config sets the session default; PlanMode
// has a live equivalent via the set_plan_mode command.
export interface PlanningConfig {
  // plan_mode gates the reasoning policy: off | plan-only | always.
  // Empty defaults to plan-only.
  plan_mode: string;
  // plan_approval gates the interactive plan-approval checkpoint:
  // off | on | on-risky. Empty defaults to on-risky (prompt only when the plan
  // intends a require_approval tool).
  plan_approval: string;
}

export const PlanApprovalModeOnRisky = "on-risky";
export const PlanApprovalModeOn = "on";
export const PlanApprovalModeOff = "off";
export const PlanModeOff = "off";
export const PlanModePlanOnly = "plan-only";
export const PlanModeAlways = "always";

// planApprovalMode returns the plan-approval mode, defaulting to "on-risky"
export function planApprovalMode(p: PlanningConfig): string {
  if (p.plan_approval === "") {
    return PlanApprovalModeOnRisky;
  }
  return p.plan_approval;
}

// mode returns the plan mode, defaulting to "plan-only".
export function mode(p: PlanningConfig): string {
  if (p.plan_mode === "") {
    return PlanModePlanOnly;
  }
  return p.plan_mode;
}

// RolesConfig controls worker-role resolution for delegation (adr/roles-design.md §11).
export interface RolesConfig {
  default_leaf: string; // role used when a delegation names none; default "executor"
  max_delegation_depth: number; // depthGuard seed; default 2
}

// HITLConfig controls human-in-the-loop behavior for interactive sessions.
export interface HITLConfig {
  timeout_seconds: number; // how long ask_human waits; default 300 (5 min)
  require_approval: string[] | null; // tool names gated behind human approval

  // gate_sub_agents extends the RequireApproval gates to sub-agents spawned by
  // an interactive session, so delegation cannot be used to run a gated tool
  // unprompted. The prompt is routed to the owning session's stream and
  // attributed to the sub-agent. Undefined (unset) means enabled. Sub-agents
  // never get ask_human either way — only the automatic gates (R-HITL.1).
  gate_sub_agents?: boolean;
}

// gateSubAgentsEnabled reports whether approval gates extend into sub-agents,
// defaulting to true when unset.
export function gateSubAgentsEnabled(h: HITLConfig): boolean {
  return h.gate_sub_agents === undefined || h.gate_sub_agents;
}

export interface WorkspaceConfig {
  root: string;

  // trash_retention_days is how long a deleted or overwritten file is kept under
  // .nine/trash/ before the sweep removes it, in days. Zero uses
  // DefaultTrashRetentionDays; a negative value disables the age sweep, which
  // leaves trash_max_bytes as the only bound.
  trash_retention_days: number;

  // trash_max_bytes bounds the trash's total size, oldest entry removed first.
  // The trash lives inside the workspace — the operator's own disk — so an age
  // bound alone is not enough: a week of large deletions can outgrow a volume
  // long before anything expires. Zero uses DefaultTrashMaxBytes.
  trash_max_bytes: number;

  // scan_interval_seconds is how often the workspace is rescanned for files
  // changed outside Nine. Zero uses 60s.
  scan_interval_seconds: number;

  // index_max_file_bytes is the largest file whose text is indexed. The bound is
  // about churn rather than storage: FTS5 rewrites a document's whole posting
  // list when it changes, so a large file that grows costs its full size in
  // tokenization on every scan that sees it. Zero uses 8 MiB.
  index_max_file_bytes: number;

  // index_max_files bounds one scan. Zero uses 50,000.
  index_max_files: number;
}

// Trash defaults. Retention matches the spill window: both are debris from work
// that has moved on, and one number is easier to reason about than two.
export const DefaultTrashRetentionDays = 7;
export const DefaultTrashMaxBytes = 1 << 30; // 1 GiB

// trashRetentionDurationMs resolves the configured retention, distinguishing
// unset (the default applies) from a deliberate negative (no age sweep).
// Returns milliseconds.
export function trashRetentionDurationMs(w: WorkspaceConfig): number {
  if (w.trash_retention_days === 0) {
    return DefaultTrashRetentionDays * 24 * 3600 * 1000;
  }
  if (w.trash_retention_days < 0) {
    return 0;
  }
  return w.trash_retention_days * 24 * 3600 * 1000;
}

// scanIntervalOrDefaultMs resolves the rescan period. Returns milliseconds.
export function scanIntervalOrDefaultMs(w: WorkspaceConfig): number {
  if (w.scan_interval_seconds <= 0) {
    return 60 * 1000;
  }
  return w.scan_interval_seconds * 1000;
}

// indexMaxFileBytesOrDefault resolves the per-file index ceiling (8 MiB).
export function indexMaxFileBytesOrDefault(w: WorkspaceConfig): number {
  if (w.index_max_file_bytes <= 0) {
    return 8 << 20;
  }
  return w.index_max_file_bytes;
}

// indexMaxFilesOrDefault resolves the per-scan file bound.
export function indexMaxFilesOrDefault(w: WorkspaceConfig): number {
  if (w.index_max_files <= 0) {
    return 50_000;
  }
  return w.index_max_files;
}

// trashSizeBound resolves the configured size ceiling; zero means the default.
export function trashSizeBound(w: WorkspaceConfig): number {
  if (w.trash_max_bytes <= 0) {
    return DefaultTrashMaxBytes;
  }
  return w.trash_max_bytes;
}

// SkillsConfig points at the operator's own skills and roles
// (spec/contracts/skills.md R-SKILL.2). Skills are read from user_dir at boot
// only; there is no watcher.
export interface SkillsConfig {
  // user_dir holds operator-authored skills as `*.md`, with role skills under
  // `roles/`, mirroring the built-in layout. Empty or absent disables user
  // skills entirely. The container overrides it with NINE_SKILLS_USER_DIR.
  user_dir: string;
}

export interface LLMConfig {
  provider: string;
  model: string;
  endpoint: string;
  api_key: string; // For Mistral, OpenAI-compatible APIs
  context_budget: number;
  max_concurrent: number;
  num_ctx: number; // model context window size
  timeout_seconds: number; // HTTP timeout for LLM calls; 0 = the adapter default
  // max_tokens caps the tokens the model may generate in one reply of an agent
  // loop's call. 0 keeps DefaultMaxReplyTokens. A reply that reaches the cap
  // ends mid-text, so raise it for a provider and model that write long
  // outputs (code, documents); it is not the context window (num_ctx,
  // context_budget).
  max_tokens: number;

  // thinking surfaces the model's extended-thinking reasoning as a live trace in
  // clients (sends think:true to Ollama and drops /no_think). Undefined
  // defaults to on while an explicit false disables it. The model must
  // advertise the "thinking" capability.
  thinking?: boolean;
}

// thinkingEnabled reports whether extended-thinking surfacing is enabled,
// defaulting to true when the key is unset.
export function thinkingEnabled(l: LLMConfig): boolean {
  return l.thinking === undefined || l.thinking;
}

export interface DaemonConfig {
  socket_path: string;
  task_timeout_seconds: number; // default 1800 (30 min)

  // self_reflection is the per-session reflection cadence: a Go duration, or
  // "off" to disable. Empty uses the default. Reflection runs as a child
  // agent per session (internal/runtime/reflect_agent.go), not as a global
  // process; a legacy global process from an older version is stopped on boot.
  self_reflection: string;

  // runtime overrides where the daemon reports itself as running, which reaches
  // the model in the self-model's Environment block. Empty auto-detects
  // (detectRuntime). Set it when detection cannot see the sandbox, or to say
  // something more useful than "container".
  runtime: string;

  // instance_name is the display name for this Nine instance, sent to clients
  // top bar. When set here it is authoritative and fixed. When empty, the
  // daemon reuses a previously generated name persisted in the store, or — on a
  // first boot with neither — shows a placeholder and asks the LLM to coin a
  // random name asynchronously, then persists it (docs/configuration.md).
  instance_name: string;

  // session_retention_days deletes an abandoned session — and everything keyed to
  // it — after this many days without activity. 0 disables it entirely;
  // unset uses runtime.DefaultSessionRetentionDays (10).
  //
  // Age is measured from last activity, not creation, so a long-running
  // conversation used this morning is never stale. A session with an active
  // goal or an active session plan is never taken, whatever its age: a standing
  // agent that wakes weekly looks abandoned after ten days precisely because it
  // is working correctly.
  //
  // This is the one setting in Nine that destroys history rather than bounding
  // it. Every deletion is logged with what it removed.
  session_retention_days?: number;

  // event_retention_turns bounds the session_events journal per agent: the number
  // of most-recent turns kept at boot (adr/event-log.md v4). 0 → default
  // (DefaultEventRetentionTurns); negative → keep all turns.
  event_retention_turns: number;
  // event_retention_days caps the age of any journaled event in days. 0 → no age
  // limit (turn count is the only bound).
  event_retention_days: number;

  // related_sessions_index enables the out-of-band subscriber that links
  // topically-similar sessions and the context-builder surfacing that pulls
  // from it (adr/reactive-events.md). On by default; set
  // `related_sessions_index = false` to disable. Requires an embedder — it is a
  // no-op (skipped with a warning) when embeddings are disabled. Undefined
  // (unset) defaults to on while an explicit false still disables it.
  related_sessions_index?: boolean;
  // related_sessions_index_process runs the indexer as a `nine indexer-worker`
  // child process instead of an in-daemon subscriber (adr/agent-processes.md
  // P4). Default off; requires related_sessions_index and an embedder.
  related_sessions_index_process?: boolean;
  // supervisor_process runs the supervisor's consumer as a `nine
  // supervisor-worker` child process instead of an in-daemon goroutine
  // (adr/agent-processes.md P4). Producers still journal daemon-side. Default off.
  supervisor_process?: boolean;
}

// relatedSessionsIndexEnabled reports whether the related-session indexer and
// its context surfacing are enabled, defaulting to true when the key is unset.
export function relatedSessionsIndexEnabled(d: DaemonConfig): boolean {
  return d.related_sessions_index === undefined || d.related_sessions_index;
}

// relatedSessionsIndexProcessEnabled reports whether the indexer runs as a child
// process, defaulting to false when the key is unset.
export function relatedSessionsIndexProcessEnabled(d: DaemonConfig): boolean {
  return d.related_sessions_index_process !== undefined && d.related_sessions_index_process;
}

// supervisorProcessEnabled reports whether the supervisor's consumer runs as a
// child process, defaulting to false when the key is unset.
export function supervisorProcessEnabled(d: DaemonConfig): boolean {
  return d.supervisor_process !== undefined && d.supervisor_process;
}

export interface PluginsConfig {
  // bin is the directory holding plugins that ship as their own executable.
  // Since the Go built-ins moved into the nine binary (plugin.md R-PLUG.13)
  // that is `browser` alone; user plugins come from user_dir instead. The
  // container overrides this with NINE_PLUGINS_BIN.
  bin: string;

  // cache_dir is the root under which each plugin gets its own scratch directory
  // (docs/plugin-capabilities.md §4). Empty falls back to the OS user cache dir
  // (os.UserCacheDir()/nine/plugins). The container overrides it with
  // NINE_PLUGINS_CACHE_DIR. It must be durable, not /tmp, because persistent
  // caches live under the same root.
  cache_dir: string;

  // job_poll_seconds is how often the daemon polls running plugin jobs
  // (docs/plugin-capabilities.md §5). 0 uses runtime.DefaultJobPollSeconds.
  job_poll_seconds: number;

  // job_min_delay_ms is the floor on the delay between a standing tool's calls.
  // 0 uses runtime.DefaultJobMinDelayMS.
  job_min_delay_ms: number;

  // job_workers bounds how many standing-tool calls run at once.
  // 0 uses runtime.DefaultJobWorkers.
  job_workers: number;

  // job_max_seconds bounds a single job's lifetime: the sweeper marks an over-age
  // job failed and attempts a cancel. 0 uses runtime.DefaultJobMaxSeconds (1h).
  job_max_seconds: number;

  // max_jobs_total caps the daemon's outstanding jobs across every conversation
  // and both backends. 0 uses runtime.DefaultMaxJobsTotal (32).
  //
  // The per-conversation cap below bounds one agent; this bounds the machine.
  // It mattered less when every job was a goroutine in a plugin's process — now
  // a tool job is work this daemon performs, so the total is a real resource.
  max_jobs_total: number;

  // max_jobs_per_conversation caps a conversation's outstanding jobs, so a looping
  // model cannot start an unbounded number. 0 uses runtime's default (8).
  max_jobs_per_conversation: number;

  // disabled names plugins that must never start, by their wire name
  // (`shell`, `browser`, a user plugin's manifest name…). It is the operator's
  // lever for withholding a capability — most obviously `shell` — and applies
  // uniformly to built-ins, plugins with their own binary, and user plugins
  // (spec/contracts/plugin.md R-PLUG.14).
  //
  // It exists because the built-ins moved into the nine binary (R-PLUG.13):
  // before that, a plugin could be withheld by simply not shipping its binary,
  // and a built-in has no binary to omit. A disabled plugin is reported by
  // `nine plugins` rather than silently absent. The container overrides this
  // with NINE_PLUGINS_DISABLED (comma-separated).
  disabled: string[] | null;

  // user_dir holds operator-supplied plugins, discovered at boot from a
  // sidecar-manifest layout: an executable `<name>` beside a `<name>.toml`
  // manifest (name + entrypoint). It is scanned separately from the built-in
  // bin dir and is never required — empty or absent disables user plugins.
  // A binary with no manifest is never executed; a manifest whose binary fails
  // the plugin handshake, or whose tools collide with an already-loaded plugin,
  // is skipped and surfaced rather than aborting the boot
  // (spec/contracts/plugins.md). The container overrides this with
  // NINE_PLUGINS_USER_DIR.
  user_dir: string;
}

// BootstrapConfig is the `[bootstrap]` table: where to find the declarative
// self-model an instance starts with (adr/personality-pattern.md §4).
export interface BootstrapConfig {
  // self_model_path names a TOML file whose sections become `self/*` KV entries
  // on first boot. Empty disables it, which is the shipped posture: an
  // unconfigured Nine seeds the generic defaults it always has.
  //
  // The file is read once per database. It is the operator's, never the
  // agent's: nothing at runtime writes it, and re-running the daemon does not
  // re-apply it, so an instance that has since revised its own self-model is
  // not reset to the packaged text on every restart.
  //
  // NINE_BOOTSTRAP_SELF_MODEL overrides it, which is how a personality image
  // points at a file it mounts without rewriting the config it inherited.
  self_model_path: string;

  // genesis names a document turned into the instance's first processes on
  // the first boot of its store (adr/process-sessions.md §10).
  // NINE_BOOTSTRAP_GENESIS overrides it.
  genesis: string;
  // genesis_turns bounds the genesis session; 0 is 8.
  genesis_turns: number;
}

// processRolesOrDefault returns [processes] process_roles, defaulted.
export function processRolesOrDefault(c: ProcessesConfig): string[] {
  if (c.process_roles && c.process_roles.length > 0) {
    return c.process_roles;
  }
  return ["process"];
}

// genesisReady reports why genesis cannot run with this config, or throws.
// Genesis writes processes through the model-authored tool tier, which the
// toolvm removal took away (adr/modular_nine.md §9.10); until that refactor
// lands, a configured genesis is reported and skipped rather than run against
// tools that no longer exist.
export function genesisReady(cfg: Config): void {
  if (cfg.bootstrap.genesis.trim() === "") {
    return;
  }
  if (cfg.bootstrap.genesis_turns < 0) {
    throw new Error("[bootstrap] genesis_turns must not be negative");
  }
  throw new Error("genesis is suspended with the model-authored tool tier it wrote through (adr/modular_nine.md §9.10)");
}

// AgentsConfig is the `[agents]` table (adr/wasm-agents.md).
export interface AgentsConfig {
  // spawn is how sub-agent loops are spawned. Wasm-only by architecture
  // decision: "" and "wasm" are the only accepted values — the loop always
  // runs as a Wasm module inside the wasm-runner child (adr/wasm-agents.md).
  spawn: string;
  // max_memory_mb caps each wasm worker instance's linear memory in the
  // wasm-runner (wasmtime store limiter). 0 (the default) sets no cap.
  max_memory_mb: number;
}

// Spawn mode for [agents].spawn: wasm is the only mode.
export const SpawnWasmMode = "wasm";

// spawnWasm reports whether [agents].spawn resolves to "wasm" — always true;
// the process and goroutine spawn modes were removed (adr/wasm-agents.md).
export function spawnWasm(_a: AgentsConfig): boolean {
  return true;
}

// NotificationsConfig is the `[notifications]` table: where the human-facing
// feed (`nine notifications`, user_notifications) is also pushed. Empty (the
// default) means feed-only.
export interface NotificationsConfig {
  // sink are the `[[notifications.sink]]` blocks, fanned out in order.
  sink: NotificationSinkConfig[] | null;
}

// NotificationSinkConfig is one `[[notifications.sink]]` block. Type picks the
// transport; the remaining fields are per-type (webhook/ntfy use url, email
// uses the smtp_* fields). URLs may carry credentials (ntfy access tokens) —
// they are redacted in logs via logsafe.
export interface NotificationSinkConfig {
  type: string; // webhook | ntfy | email
  url: string; // webhook: POSTed JSON; ntfy: server base URL
  topic: string; // ntfy topic
  title: string; // ntfy title / email subject prefix
  // email (net/smtp):
  smtp_host: string;
  smtp_port: number; // default 587 (STARTTLS) or 465 (implicit TLS)
  from: string;
  to: string[] | null;
  username: string; // optional SMTP AUTH
  password: string;
}

// validateNotifications checks the [notifications] table.
export function validateNotifications(n: NotificationsConfig): void {
  const sinks = n.sink ?? [];
  for (let i = 0; i < sinks.length; i++) {
    const sk = sinks[i]!;
    switch (sk.type) {
      case "webhook":
        if (sk.url === "") {
          throw new Error(`[[notifications.sink]] #${i + 1}: webhook needs url`);
        }
        break;
      case "ntfy":
        if (sk.url === "" || sk.topic === "") {
          throw new Error(`[[notifications.sink]] #${i + 1}: ntfy needs url and topic`);
        }
        break;
      case "email":
        if (sk.smtp_host === "" || sk.from === "" || (sk.to ?? []).length === 0) {
          throw new Error(`[[notifications.sink]] #${i + 1}: email needs smtp_host, from and to`);
        }
        break;
      default:
        throw new Error(`[[notifications.sink]] #${i + 1}: type must be webhook, ntfy or email, got ${JSON.stringify(sk.type)}`);
    }
  }
}

// WebUIConfig is the `[webui]` table.
export interface WebUIConfig {
  // ui selects the served app: "v1" (default) or "v2".
  ui: string;
}

// normalizedUI returns the configured UI, defaulting to v1 and rejecting
// anything else at validate time.
export function normalizedUI(w: WebUIConfig): string {
  if (w.ui === "") {
    return "v1";
  }
  return w.ui;
}

// APIConfig holds the HTTP API server configuration for remote access to
// Nine's functionality (spec/contracts/api.md). The API runs as a separate
// process that communicates with the daemon via Unix socket, providing feature
// parity with the CLI over HTTP/REST.
export interface APIConfig {
  // enabled starts the API server. Off by default; when off, `nine api serve`
  // still works but the daemon does not start it automatically.
  enabled: boolean;

  // port is the HTTP server port. Defaults to 8080.
  port: number;

  // host is the bind address. Defaults to "localhost" (IPv4 loopback only).
  // Set to "0.0.0.0" to listen on all interfaces.
  host: string;

  // auth_token is an optional bearer token for API authentication. When set,
  // all requests must include `Authorization: Bearer <token>`. Empty disables
  // authentication.
  auth_token: string;

  // timeout_seconds is the request timeout in seconds. Defaults to 30.
  // A request that takes longer returns 504 Gateway Timeout.
  timeout_seconds: number;

  // max_connections limits concurrent connections. Defaults to 100.
  max_connections: number;

  // cors_origins is the list of allowed CORS origins. Defaults to ["*"]
  // (all origins). Set to specific origins for production.
  cors_origins: string[] | null;

  // trusted_proxies lists the reverse proxies whose X-Forwarded-For and
  // X-Real-IP headers the API believes, as bare IPs or CIDR blocks
  // ("10.0.0.0/8", "192.168.1.7"). Empty — the default — means the headers
  // are ignored entirely and rate limiting keys off the transport peer.
  //
  // Both headers are attacker-controlled on any request that did not pass
  // through a proxy the operator runs, so trusting them unconditionally lets
  // a client mint a fresh rate-limit bucket per request. Set this only for
  // proxies actually in front of the API.
  trusted_proxies: string[] | null;

  // rate_limit configures rate limiting for the API.
  rate_limit: APIRateLimitConfig;

  // tls configures HTTPS/TLS support.
  tls: APITLSConfig;

  // ui serves the web UI at / (docs/web-ui.md). On when unset; false serves
  // the API alone.
  ui?: boolean;
}

// uiEnabled reports whether the API server serves the web UI, defaulting to
// true when the key is unset.
export function uiEnabled(a: APIConfig): boolean {
  return a.ui === undefined || a.ui;
}

// APIRateLimitConfig configures rate limiting.
export interface APIRateLimitConfig {
  // enabled turns rate limiting on. Defaults to true.
  enabled: boolean;

  // requests_per_minute is the limit. Defaults to 60.
  requests_per_minute: number;

  // burst_size allows short bursts above the limit. Defaults to 10.
  burst_size: number;

  // excluded_paths are paths not subject to rate limiting.
  // Defaults to ["/api/v1/health", "/api/v1/status"].
  excluded_paths: string[] | null;
}

// APITLSConfig configures TLS for the API server.
export interface APITLSConfig {
  // enabled turns on HTTPS. Defaults to false.
  enabled: boolean;

  // cert_path is the path to the TLS certificate file.
  cert_path: string;

  // key_path is the path to the TLS private key file.
  key_path: string;
}

// MCPConfig holds the MCP servers Nine should connect to. Each becomes one
// plugin row: the manager connects per server — spawning the command as a
// supervised child or dialing the URL — so an MCP server is a plugin in every
// respect that matters: its own failure domain, its own row in `nine plugins`,
// and the same disable switch (spec/contracts/plugin.md R-PLUG.15).
export interface MCPConfig {
  // server are declared as [[mcp.server]] table arrays, following the same
  // singular-table-in-a-plural-section shape [[agent]] already uses.
  server: MCPServer[] | null;
}

// MCPServer is one MCP server: a command to spawn and talk to over stdio.
export interface MCPServer {
  // name identifies the server and prefixes its tools (`github` →
  // `github__create_issue`), so two servers that both advertise `search`
  // cannot collide. It is also the plugin's wire name, as `mcp:<name>`.
  name: string;

  // command is the executable to spawn, spoken to over stdio; args are its
  // arguments. Most MCP servers ship as an npx/uvx invocation, e.g.
  // command = "npx", args = ["-y", "@modelcontextprotocol/server-github"].
  command: string;
  args: string[] | null;

  // env are extra environment variables for this server — typically its API
  // token. They are passed to the server process only, not to Nine's other
  // plugins, and follow the same withholding rule as everything else a plugin
  // receives (the daemon's own secrets are never inherited).
  env: Record<string, string> | null;

  // url reaches a server over streamable HTTP instead of spawning one, for
  // hosted MCP services that never run locally. Exactly one of command or url
  // is set. headers are sent on every request — typically
  // Authorization = "Bearer …".
  url: string;
  headers: Record<string, string> | null;
}

export interface MemoryConfig {
  path: string; // SQLite database file path (see databasePath)

  // surface_memories controls the context-builder pull-surfacing of stored
  // key-value memories: each `memory_set` is mirrored into a shared vector pool
  // and, on later turns, the memories most similar to the current query are
  // injected as advisory enrichment. On by default; set
  // `surface_memories = false` to disable. Requires an embedder — it is a no-op
  // when embeddings are disabled. Undefined (unset) defaults to on while an
  // explicit false still disables it.
  surface_memories?: boolean;

  // max_open_agents caps how many per-agent databases are open at once
  // (adr/agents-concept.md Q35): idle ones are LRU-closed beyond the cap.
  // 0 uses the default (32).
  max_open_agents: number;
}

// surfaceMemoriesEnabled reports whether stored memories are indexed and
// pull-surfaced into the context, defaulting to true when the key is unset.
export function surfaceMemoriesEnabled(m: MemoryConfig): boolean {
  return m.surface_memories === undefined || m.surface_memories;
}

// API defaults.
export const DefaultAPIPort = 8080;
// DefaultAPIHost is the default bind address (localhost only).
export const DefaultAPIHost = "localhost";
// DefaultAPITimeoutSeconds is the default request timeout.
export const DefaultAPITimeoutSeconds = 30;
// DefaultAPIMaxConnections is the default max concurrent connections.
export const DefaultAPIMaxConnections = 100;
// DefaultAPIRequestsPerMinute is the default rate limit.
export const DefaultAPIRequestsPerMinute = 60;
// DefaultAPIBurstSize is the default rate limit burst size.
export const DefaultAPIBurstSize = 10;

// getPort returns the effective API port, defaulting to DefaultAPIPort.
export function getPort(a: APIConfig): number {
  if (a.port === 0) {
    return DefaultAPIPort;
  }
  return a.port;
}

// getHost returns the effective API host, defaulting to DefaultAPIHost.
export function getHost(a: APIConfig): string {
  if (a.host === "") {
    return DefaultAPIHost;
  }
  return a.host;
}

// getTimeoutSeconds returns the effective timeout, defaulting to DefaultAPITimeoutSeconds.
export function getTimeoutSeconds(a: APIConfig): number {
  if (a.timeout_seconds === 0) {
    return DefaultAPITimeoutSeconds;
  }
  return a.timeout_seconds;
}

// getMaxConnections returns the effective max connections, defaulting to DefaultAPIMaxConnections.
export function getMaxConnections(a: APIConfig): number {
  if (a.max_connections === 0) {
    return DefaultAPIMaxConnections;
  }
  return a.max_connections;
}

// getCORSOrigins returns the effective CORS origins, defaulting to ["*"] if unset.
export function getCORSOrigins(a: APIConfig): string[] {
  if (!a.cors_origins || a.cors_origins.length === 0) {
    return ["*"];
  }
  return a.cors_origins;
}

// getTrustedProxies returns the configured trusted proxy IPs and CIDR blocks.
// Empty means no proxy is trusted, so forwarding headers are ignored.
export function getTrustedProxies(a: APIConfig): string[] | null {
  return a.trusted_proxies;
}

// rateLimitEnabled returns whether rate limiting is enabled, defaulting to true.
export function rateLimitEnabled(a: APIConfig): boolean {
  return a.rate_limit.enabled;
}

// requestsPerMinute returns the effective rate limit, defaulting to DefaultAPIRequestsPerMinute.
export function requestsPerMinute(a: APIConfig): number {
  if (a.rate_limit.requests_per_minute === 0) {
    return DefaultAPIRequestsPerMinute;
  }
  return a.rate_limit.requests_per_minute;
}

// burstSize returns the effective burst size, defaulting to DefaultAPIBurstSize.
export function burstSize(a: APIConfig): number {
  if (a.rate_limit.burst_size === 0) {
    return DefaultAPIBurstSize;
  }
  return a.rate_limit.burst_size;
}

// excludedPaths returns the effective excluded paths for rate limiting.
export function excludedPaths(a: APIConfig): string[] {
  if (!a.rate_limit.excluded_paths || a.rate_limit.excluded_paths.length === 0) {
    return ["/api/v1/health", "/api/v1/status"];
  }
  return a.rate_limit.excluded_paths;
}

// tlsEnabled returns whether TLS is enabled.
export function tlsEnabled(a: APIConfig): boolean {
  return a.tls.enabled;
}

export interface EmbeddingsConfig {
  provider: string;
  model: string;
  endpoint: string;
  api_key: string;
}

// CurrentConfigSchema is the config shape this binary understands. Bump it in
// the same change that makes an incompatible alteration to the layout, and add
// the matching step to configMigrations.
export const CurrentConfigSchema = 4;

// SchemaTooNewError is thrown when a config declares a shape this binary does
// not know. It is a distinct type because the caller must not treat it the way
// it treats a missing file: falling through to the next path would boot the
// daemon on defaults, silently dropping every setting the operator wrote —
// including an API auth token, which turns a safety check into an exposure.
export class SchemaTooNewError extends Error {
  path: string;
  found: number;
  known: number;

  constructor(path: string, found: number, known: number) {
    super(`${path} declares config schema version ${found}; this binary understands ${known} — ` +
      "run the version of nine that wrote it, or update the file to this schema");
    this.name = "SchemaTooNewError";
    this.path = path;
    this.found = found;
    this.known = known;
  }
}

// configMigrations[i] brings a config from schema i+1 to i+2, mirroring the
// store's migration list (internal/memory/migrate.go).
const configMigrations: Array<(cfg: Config) => void> = [
  // 1 → 2: [[process]] replaces [[agent]], [[agent.routine]], when = { … },
  // [[standing_tool]] and [daemon] standing_agents_authoritative
  // (adr/process-sessions.md §11). Nothing is translated: Load refuses a file
  // that still has one of them, from the raw TOML, before any step runs, so
  // a schema-1 file that reaches this step has nothing to change. Bumping the
  // schema is what makes an older binary refuse a [[process]] file instead of
  // silently ignoring every block in it.
  () => {},
  // 2 → 3: the toolvm is gone (adr/modular_nine.md §9.10). [tools] keeps only
  // max_output_tokens; the sandbox host, its limits and the generated tier
  // under [tools]/[tools.agent]/[[tool.<name>]] are refused from the raw TOML
  // (retiredToolKeys below), and [tools] job_min_delay_ms/job_workers moved to
  // [plugins]. Nothing is translated: a schema-2 file that reaches this step
  // has none of the retired keys left to change.
  () => {},
  // 3 → 4: the `[board]` table is added (adr/orchestrator-board.md §2.4).
  // It is optional and defaults when absent, so there is nothing to
  // translate; bumping the schema is what makes an older binary refuse a
  // file that carries it instead of silently ignoring the limits.
  () => {},
];

/* ------------------------------------------------------------------------ */
/* TOML decoding                                                            */
/*                                                                          */
/* smol-toml parses into plain objects whose keys are the file's keys —     */
/* exactly our property names — so decoding is a schema-driven walk that    */
/* also reproduces BurntSushi's MetaData.IsDefined / Undecoded semantics     */
/* (used for the retired-key refusals and the unknown-key warning).         */
/* ------------------------------------------------------------------------ */

export type TomlTable = Record<string, unknown>;

export function isPlainObject(v: unknown): v is TomlTable {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

type FieldSpec =
  | { kind: "string" }
  | { kind: "int" }
  | { kind: "bool" }
  | { kind: "boolOpt" }
  | { kind: "intOpt" }
  | { kind: "stringArray" }
  | { kind: "anyMap" }
  | { kind: "stringMap" }
  | { kind: "table"; spec: Spec }
  | { kind: "tableArray"; spec: Spec }
  | { kind: "mapOf"; value: FieldSpec };

type Spec = Record<string, FieldSpec>;

function decodeError(path: string[], v: unknown, want: string): Error {
  return new Error(`toml: cannot decode ${path.join(".")} into ${want} (got ${typeof v})`);
}

// findKey matches a TOML key the way BurntSushi matches struct fields: exact
// tag first, then case-insensitive.
function findKey(raw: TomlTable, key: string): string | undefined {
  if (Object.prototype.hasOwnProperty.call(raw, key)) return key;
  const lower = key.toLowerCase();
  for (const k of Object.keys(raw)) {
    if (k.toLowerCase() === lower) return k;
  }
  return undefined;
}

function defaultValue(f: FieldSpec, path: string[]): unknown {
  switch (f.kind) {
    case "string": return "";
    case "int": return 0;
    case "bool": return false;
    case "boolOpt":
    case "intOpt": return undefined;
    case "table": return decodeTable(f.spec, {}, path).value;
    default: return null; // stringArray, tableArray, anyMap, stringMap, mapOf
  }
}

function decodeField(f: FieldSpec, v: unknown, path: string[]): { value: unknown; undecoded: string[] } {
  switch (f.kind) {
    case "string":
      if (typeof v !== "string") throw decodeError(path, v, "string");
      return { value: v, undecoded: [] };
    case "int":
    case "intOpt": {
      if (typeof v === "bigint") return { value: Number(v), undecoded: [] };
      if (typeof v === "number" && Number.isInteger(v)) return { value: v, undecoded: [] };
      throw decodeError(path, v, "int");
    }
    case "bool":
    case "boolOpt":
      if (typeof v === "boolean") return { value: v, undecoded: [] };
      throw decodeError(path, v, "bool");
    case "stringArray":
      if (Array.isArray(v) && v.every((e) => typeof e === "string")) {
        return { value: [...v] as string[], undecoded: [] };
      }
      throw decodeError(path, v, "[]string");
    case "anyMap":
      if (!isPlainObject(v)) throw decodeError(path, v, "map[string]any");
      return { value: { ...v }, undecoded: [] };
    case "stringMap": {
      if (!isPlainObject(v)) throw decodeError(path, v, "map[string]string");
      for (const val of Object.values(v)) {
        if (typeof val !== "string") throw decodeError(path, v, "map[string]string");
      }
      return { value: { ...v } as Record<string, string>, undecoded: [] };
    }
    case "table": {
      if (!isPlainObject(v)) throw decodeError(path, v, "table");
      return decodeTable(f.spec, v, path);
    }
    case "tableArray": {
      if (!Array.isArray(v)) throw decodeError(path, v, "[]table");
      const out: unknown[] = [];
      const undecoded: string[] = [];
      for (let i = 0; i < v.length; i++) {
        const el = v[i];
        if (!isPlainObject(el)) throw decodeError([...path, String(i)], el, "table");
        const r = decodeTable(f.spec, el, [...path, String(i)]);
        out.push(r.value);
        undecoded.push(...r.undecoded);
      }
      return { value: out, undecoded };
    }
    case "mapOf": {
      if (!isPlainObject(v)) throw decodeError(path, v, "map");
      const out: TomlTable = {};
      const undecoded: string[] = [];
      for (const [k, val] of Object.entries(v)) {
        const r = decodeField(f.value, val, [...path, k]);
        out[k] = r.value;
        undecoded.push(...r.undecoded);
      }
      return { value: out, undecoded };
    }
  }
}

function decodeTable(spec: Spec, raw: TomlTable, path: string[]): { value: TomlTable; undecoded: string[] } {
  const out: TomlTable = {};
  const undecoded: string[] = [];
  const matched = new Set<string>();
  for (const key of Object.keys(spec)) {
    const rawKey = findKey(raw, key);
    if (rawKey === undefined) {
      out[key] = defaultValue(spec[key]!, path);
      continue;
    }
    matched.add(rawKey);
    const r = decodeField(spec[key]!, raw[rawKey], [...path, rawKey]);
    out[key] = r.value;
    undecoded.push(...r.undecoded);
  }
  for (const k of Object.keys(raw)) {
    if (!matched.has(k)) undecoded.push([...path, k].join("."));
  }
  return { value: out, undecoded };
}

// isDefined mirrors toml.MetaData.IsDefined: is the key path present in the
// raw parsed file?
function isDefined(raw: TomlTable, ...keys: string[]): boolean {
  let cur: unknown = raw;
  for (const seg of keys) {
    if (!isPlainObject(cur)) return false;
    const key = findKey(cur, seg);
    if (key === undefined) return false;
    cur = cur[key];
  }
  return true;
}

const pluginEntrySpec: Spec = {
  persist_cache: { kind: "bool" },
  settings: { kind: "anyMap" },
};

const eventFilterSpec: Spec = {
  tool: { kind: "string" },
  sessions: { kind: "string" },
  session: { kind: "string" },
};

const budgetSpec: Spec = {
  turns_per_day: { kind: "int" },
  tokens_per_day: { kind: "int" },
};

const processSpec: Spec = {
  name: { kind: "string" },
  tool: { kind: "string" },
  every: { kind: "string" },
  schedule: { kind: "string" },
  args: { kind: "anyMap" },
  goal: { kind: "string" },
  role: { kind: "string" },
  delegates: { kind: "bool" },
  session: { kind: "string" },
  report_to: { kind: "string" },
  budget: { kind: "table", spec: budgetSpec },
  on: { kind: "stringArray" },
  on_filter: { kind: "table", spec: eventFilterSpec },
  event_content: { kind: "bool" },
  enabled: { kind: "boolOpt" },
};

const processesSpec: Spec = {
  max_running: { kind: "int" },
  authoritative: { kind: "bool" },
  budget: { kind: "table", spec: budgetSpec },
  max_depth: { kind: "int" },
  database: { kind: "string" },
  database_max_mb: { kind: "int" },
  statement_timeout: { kind: "string" },
  process_roles: { kind: "stringArray" },
};

const boardSpec: Spec = {
  max_queued: { kind: "int" },
};

const toolsSpec: Spec = {
  max_output_tokens: { kind: "int" },
};

const mcpServerSpec: Spec = {
  name: { kind: "string" },
  command: { kind: "string" },
  args: { kind: "stringArray" },
  env: { kind: "stringMap" },
  url: { kind: "string" },
  headers: { kind: "stringMap" },
};

const mcpSpec: Spec = {
  server: { kind: "tableArray", spec: mcpServerSpec },
};

const notificationSinkSpec: Spec = {
  type: { kind: "string" },
  url: { kind: "string" },
  topic: { kind: "string" },
  title: { kind: "string" },
  smtp_host: { kind: "string" },
  smtp_port: { kind: "int" },
  from: { kind: "string" },
  to: { kind: "stringArray" },
  username: { kind: "string" },
  password: { kind: "string" },
};

const notificationsSpec: Spec = {
  sink: { kind: "tableArray", spec: notificationSinkSpec },
};

const contextSpec: Spec = {
  tool_exposition: { kind: "string" },
  resident_tools: { kind: "stringArray" },
  promoted_budget: { kind: "int" },
  hybrid_picks: { kind: "int" },
  tool_top_n: { kind: "int" },
  mode: { kind: "string" },
};

const apiRateLimitSpec: Spec = {
  enabled: { kind: "bool" },
  requests_per_minute: { kind: "int" },
  burst_size: { kind: "int" },
  excluded_paths: { kind: "stringArray" },
};

const apiTLSSpec: Spec = {
  enabled: { kind: "bool" },
  cert_path: { kind: "string" },
  key_path: { kind: "string" },
};

const apiSpec: Spec = {
  enabled: { kind: "bool" },
  port: { kind: "int" },
  host: { kind: "string" },
  auth_token: { kind: "string" },
  timeout_seconds: { kind: "int" },
  max_connections: { kind: "int" },
  cors_origins: { kind: "stringArray" },
  trusted_proxies: { kind: "stringArray" },
  rate_limit: { kind: "table", spec: apiRateLimitSpec },
  tls: { kind: "table", spec: apiTLSSpec },
  ui: { kind: "boolOpt" },
};

const webuiSpec: Spec = {
  ui: { kind: "string" },
};

const agentsSpec: Spec = {
  spawn: { kind: "string" },
  max_memory_mb: { kind: "int" },
};

const bootstrapSpec: Spec = {
  self_model_path: { kind: "string" },
  genesis: { kind: "string" },
  genesis_turns: { kind: "int" },
};

const llmSpec: Spec = {
  provider: { kind: "string" },
  model: { kind: "string" },
  endpoint: { kind: "string" },
  api_key: { kind: "string" },
  context_budget: { kind: "int" },
  max_concurrent: { kind: "int" },
  num_ctx: { kind: "int" },
  timeout_seconds: { kind: "int" },
  max_tokens: { kind: "int" },
  thinking: { kind: "boolOpt" },
};

const daemonSpec: Spec = {
  socket_path: { kind: "string" },
  task_timeout_seconds: { kind: "int" },
  self_reflection: { kind: "string" },
  runtime: { kind: "string" },
  instance_name: { kind: "string" },
  session_retention_days: { kind: "intOpt" },
  event_retention_turns: { kind: "int" },
  event_retention_days: { kind: "int" },
  related_sessions_index: { kind: "boolOpt" },
  related_sessions_index_process: { kind: "boolOpt" },
  supervisor_process: { kind: "boolOpt" },
};

const pluginsSpec: Spec = {
  bin: { kind: "string" },
  cache_dir: { kind: "string" },
  job_poll_seconds: { kind: "int" },
  job_min_delay_ms: { kind: "int" },
  job_workers: { kind: "int" },
  job_max_seconds: { kind: "int" },
  max_jobs_total: { kind: "int" },
  max_jobs_per_conversation: { kind: "int" },
  disabled: { kind: "stringArray" },
  user_dir: { kind: "string" },
};

const memorySpec: Spec = {
  path: { kind: "string" },
  surface_memories: { kind: "boolOpt" },
  max_open_agents: { kind: "int" },
};

const embeddingsSpec: Spec = {
  provider: { kind: "string" },
  model: { kind: "string" },
  endpoint: { kind: "string" },
  api_key: { kind: "string" },
};

const workspaceSpec: Spec = {
  root: { kind: "string" },
  trash_retention_days: { kind: "int" },
  trash_max_bytes: { kind: "int" },
  scan_interval_seconds: { kind: "int" },
  index_max_file_bytes: { kind: "int" },
  index_max_files: { kind: "int" },
};

const skillsSpec: Spec = {
  user_dir: { kind: "string" },
};

const hitlSpec: Spec = {
  timeout_seconds: { kind: "int" },
  require_approval: { kind: "stringArray" },
  gate_sub_agents: { kind: "boolOpt" },
};

const planningSpec: Spec = {
  plan_mode: { kind: "string" },
  plan_approval: { kind: "string" },
};

const rolesSpec: Spec = {
  default_leaf: { kind: "string" },
  max_delegation_depth: { kind: "int" },
};

const configSpec: Spec = {
  schema_version: { kind: "int" },
  llm: { kind: "table", spec: llmSpec },
  daemon: { kind: "table", spec: daemonSpec },
  plugins: { kind: "table", spec: pluginsSpec },
  memory: { kind: "table", spec: memorySpec },
  embeddings: { kind: "table", spec: embeddingsSpec },
  workspace: { kind: "table", spec: workspaceSpec },
  skills: { kind: "table", spec: skillsSpec },
  hitl: { kind: "table", spec: hitlSpec },
  planning: { kind: "table", spec: planningSpec },
  roles: { kind: "table", spec: rolesSpec },
  process: { kind: "tableArray", spec: processSpec },
  processes: { kind: "table", spec: processesSpec },
  board: { kind: "table", spec: boardSpec },
  tools: { kind: "table", spec: toolsSpec },
  mcp: { kind: "table", spec: mcpSpec },
  notifications: { kind: "table", spec: notificationsSpec },
  context: { kind: "table", spec: contextSpec },
  api: { kind: "table", spec: apiSpec },
  webui: { kind: "table", spec: webuiSpec },
  agents: { kind: "table", spec: agentsSpec },
  bootstrap: { kind: "table", spec: bootstrapSpec },
  plugin: { kind: "mapOf", value: { kind: "table", spec: pluginEntrySpec } },
};

// newConfig returns the zero Config (Go: &Config{}), with every sub-table
// defaulted.
export function newConfig(): Config {
  return decodeTable(configSpec, {}, []).value as unknown as Config;
}

// load reads and validates the nine.toml at path. It is async because it does
// file I/O (the Go original is synchronous).
export async function load(path: string): Promise<Config> {
  const text = await readFile(path, "utf8");
  const raw = parseToml(text, { integersAsBigInt: "asNeeded" }) as TomlTable;
  const { value, undecoded } = decodeTable(configSpec, raw, []);
  const cfg = value as unknown as Config;

  // Absent is 1, not 0: a file written before the field existed is a
  // schema-1 file.
  if (cfg.schema_version === 0) {
    cfg.schema_version = 1;
  }
  if (cfg.schema_version > CurrentConfigSchema) {
    throw new SchemaTooNewError(path, cfg.schema_version, CurrentConfigSchema);
  }
  for (let v = cfg.schema_version; v < CurrentConfigSchema; v++) {
    try {
      configMigrations[v - 1]!(cfg);
    } catch (err) {
      throw new Error(`migrate config ${v}→${v + 1}: ${(err as Error).message}`);
    }
  }
  cfg.schema_version = CurrentConfigSchema;

  for (const [key, hint] of retiredBlocks) {
    if (isDefined(raw, key)) {
      throw new Error(`${path}: ${hint} (docs/configuration.md)`);
    }
  }
  if (isDefined(raw, "daemon", "standing_agents_authoritative")) {
    throw new Error(`${path}: [daemon] standing_agents_authoritative is replaced by [processes] authoritative`);
  }
  for (const k of retiredLimits) {
    if (isDefined(raw, ...k.key)) {
      throw new Error(`${path}: ${k.name} is replaced by [processes] max_running, the one cap on processes running at once (docs/configuration.md)`);
    }
  }
  for (const k of retiredToolKeys) {
    if (isDefined(raw, ...k.key)) {
      throw new Error(`${path}: ${k.hint} (adr/modular_nine.md §9.10; docs/configuration.md)`);
    }
  }
  warnUndecoded(path, undecoded);

  validate(cfg);
  return cfg;
}

// warnUndecoded reports keys the file carries that nothing read.
//
// A misspelled key was previously neither applied nor reported, so a setting
// could silently fail to take effect — the decoder knew all along and Load
// threw the answer away. This warns rather than failing: a key from a newer
// Nine is a reason to tell the operator, not to refuse a config that is
// otherwise fine.
function warnUndecoded(path: string, undecoded: string[]): void {
  if (undecoded.length === 0) {
    return;
  }
  // Both values go through logsafe.value, which strips the control characters
  // a forged log line needs.
  log.warn("config keys were not recognised and had no effect; check for a typo",
    "path", logsafeValue(path), "keys", logsafeValue(undecoded.join(", ")));
}

// validate checks per-plugin invariants that TOML decoding cannot express, so a
// malformed config fails at load rather than at spawn. Today it validates
// [plugin.<name>.settings] key names and value types (docs/plugin-capabilities.md
// §3); it is the natural home for future cross-field checks.
export function validate(cfg: Config): void {
  switch (cfg.agents.spawn) {
    case "": case SpawnWasmMode:
      break;
    default:
      throw new Error(`[agents].spawn must be "wasm" (the only supported mode), got ${JSON.stringify(cfg.agents.spawn)}`);
  }
  if (cfg.agents.max_memory_mb < 0) {
    throw new Error(`[agents].max_memory_mb must be >= 0, got ${cfg.agents.max_memory_mb}`);
  }
  switch (normalizedUI(cfg.webui)) {
    case "v1": case "v2":
      break;
    default:
      throw new Error(`[webui].ui must be "v1" or "v2", got ${JSON.stringify(cfg.webui.ui)}`);
  }
  for (const [name, entry] of Object.entries(cfg.plugin ?? {})) {
    pluginSettingsEnv(name, entry.settings);
  }
  validateMCPServers(cfg.mcp.server ?? []);
  validateBudget("[processes] budget", cfg.processes.budget);
  validateProcesses(cfg.process, budgetOrDefault(cfg.processes));
  genesisReady(cfg);
  validateNotifications(cfg.notifications);
  switch (cfg.context.tool_exposition) {
    case "": case ToolExpositionRanked: case ToolExpositionDeferred: case ToolExpositionHybrid:
      break;
    default:
      throw new Error(`[context] tool_exposition ${JSON.stringify(cfg.context.tool_exposition)} must be ${JSON.stringify(ToolExpositionRanked)}, ${JSON.stringify(ToolExpositionDeferred)} or ${JSON.stringify(ToolExpositionHybrid)}`);
  }
  if (cfg.context.promoted_budget < 0) {
    throw new Error("[context] promoted_budget must not be negative");
  }
  if (cfg.context.hybrid_picks < 0) {
    throw new Error("[context] hybrid_picks must not be negative");
  }
  if (cfg.context.tool_top_n < 0) {
    throw new Error("[context] tool_top_n must not be negative");
  }
  switch (cfg.context.mode) {
    case "": case "trim": case "compact":
      break;
    default:
      throw new Error(`[context] mode ${JSON.stringify(cfg.context.mode)} must be ${JSON.stringify("trim")} or ${JSON.stringify("compact")}`);
  }
  if (cfg.processes.database_max_mb < 0) {
    throw new Error("[processes] database_max_mb must not be negative");
  }
  statementTimeoutOrDefaultMs(cfg.processes);
}

// mcpServerNameRe constrains an MCP server name to what can serve as both a
// tool-name prefix the model sees (`github__create_issue`) and a path-safe
// socket filename. Underscore is excluded because `__` is the prefix separator:
// allowing it would make `a__b__c` ambiguous about where the server name ends.
const mcpServerNameRe = /^[a-zA-Z0-9][a-zA-Z0-9-]*$/;

// validateMCPServers rejects a malformed [[mcp.server]] at load rather than at
// spawn. A server with no name or command cannot start, and two servers sharing
// a name would produce colliding tool prefixes and colliding plugin names — all
// three are config mistakes worth naming precisely instead of surfacing later as
// a plugin that mysteriously did not appear.
function validateMCPServers(servers: MCPServer[]): void {
  const seen = new Set<string>();
  for (let i = 0; i < servers.length; i++) {
    const s = servers[i]!;
    if (s.name === "") {
      throw new Error(`[[mcp.server]] #${i + 1}: name is required`);
    } else if (!mcpServerNameRe.test(s.name)) {
      throw new Error(`[[mcp.server]] ${JSON.stringify(s.name)}: name must be alphanumeric with dashes (it prefixes the server's tool names)`);
    } else if (s.command === "" && s.url === "") {
      throw new Error(`[[mcp.server]] ${JSON.stringify(s.name)}: needs command (a server to spawn) or url (a hosted one)`);
    } else if (s.command !== "" && s.url !== "") {
      throw new Error(`[[mcp.server]] ${JSON.stringify(s.name)}: set command or url, not both`);
    } else if (s.url !== "" && Object.keys(s.env ?? {}).length > 0) {
      // env configures a process; a hosted server has none. Silently ignoring
      // it would leave an operator believing they had passed a token.
      throw new Error(`[[mcp.server]] ${JSON.stringify(s.name)}: env applies to a spawned server; use headers with url`);
    } else if (s.command !== "" && Object.keys(s.headers ?? {}).length > 0) {
      throw new Error(`[[mcp.server]] ${JSON.stringify(s.name)}: headers apply to url; use env with command`);
    } else if (seen.has(s.name)) {
      throw new Error(`[[mcp.server]] ${JSON.stringify(s.name)}: duplicate name`);
    }
    seen.add(s.name);
  }
}

// validateProcesses checks the `[[process]]` blocks.
//
// Everything here is a config error rather than a skipped block: a process
// runs unattended and indefinitely, and one an operator wrote and Nine silently
// ignored is the worst outcome available, because nothing ever reports its
// absence.
function validateProcesses(blocks: ProcessConfig[] | null, ceiling: BudgetConfig): void {
  const list = blocks ?? [];
  const names = new Set<string>();
  for (const b of list) {
    if (b.name !== "") {
      names.add(b.name);
    }
  }
  const seen = new Set<string>();
  for (let i = 0; i < list.length; i++) {
    const b = list[i]!;
    let where = `[[process]] #${i + 1}`;
    if (b.name !== "") {
      where = `[[process]] ${JSON.stringify(b.name)}`;
    }
    if (b.name === "") {
      throw new Error(`${where}: name is required — it is what reconciliation keys on`);
    } else if (b.name.includes(":")) {
      throw new Error(`${where}: a name cannot contain ":", which Nine uses for the processes it names itself`);
    } else if (seen.has(b.name)) {
      throw new Error(`${where}: duplicate name`);
    } else if (b.tool === "") {
      throw new Error(`${where}: tool is required`);
    } else if (b.every !== "" && b.schedule !== "") {
      throw new Error(`${where}: set every or schedule, not both`);
    } else if (b.goal !== "" && b.tool !== "pursue") {
      throw new Error(`${where}: a goal process runs tool = "pursue"`);
    } else if (b.goal !== "" && b.session !== "") {
      throw new Error(`${where}: a goal process owns its session; it cannot also attach to ${JSON.stringify(b.session)}`);
    } else if (b.session !== "" && !names.has(b.session)) {
      throw new Error(`${where}: session ${JSON.stringify(b.session)} names no [[process]]`);
    } else if (b.session !== "" && b.session === b.name) {
      throw new Error(`${where}: a process cannot attach to its own session`);
    } else if (b.report_to !== "" && !names.has(b.report_to)) {
      throw new Error(`${where}: report_to ${JSON.stringify(b.report_to)} names no [[process]]`);
    } else if (b.session !== "" && (b.role !== "" || b.delegates)) {
      throw new Error(`${where}: an attached process runs under its session's role; role and delegates belong to ${JSON.stringify(b.session)}`);
    } else if (b.budget.turns_per_day > ceiling.turns_per_day) {
      throw new Error(`${where}: budget turns_per_day ${b.budget.turns_per_day} is above [processes] budget's ${ceiling.turns_per_day}; a process may lower its budget, never raise it`);
    } else if (b.budget.tokens_per_day > ceiling.tokens_per_day) {
      throw new Error(`${where}: budget tokens_per_day ${b.budget.tokens_per_day} is above [processes] budget's ${ceiling.tokens_per_day}; a process may lower its budget, never raise it`);
    }
    validateBudget(`${where} budget`, b.budget);
    try {
      validateEvents(b.on ?? [], b.on_filter);
    } catch (err) {
      throw new Error(`${where}: ${(err as Error).message}`);
    }
    if ((b.event_content || !isZeroEventFilter(b.on_filter)) && (b.on ?? []).length === 0) {
      throw new Error(`${where}: event_content and on_filter need on`);
    }
    if ((b.on ?? []).length > 0 && b.goal !== "") {
      throw new Error(`${where}: a goal process runs pursue, which acts on its clock and on messages, not on events`);
    }
    seen.add(b.name);
    if (b.every !== "") {
      let d: number;
      try {
        d = parseDurationMs(b.every);
      } catch (err) {
        throw new Error(`${where}: every ${JSON.stringify(b.every)}: ${(err as Error).message}`);
      }
      if (d <= 0) {
        throw new Error(`${where}: every ${JSON.stringify(b.every)} must be positive`);
      }
    }
    if (b.schedule !== "") {
      try {
        parseCron(b.schedule);
      } catch (err) {
        throw new Error(`${where}: schedule ${JSON.stringify(b.schedule)}: ${(err as Error).message}`);
      }
    }
  }
}

// validateBudget refuses a negative budget; zero means "not set here".
function validateBudget(where: string, b: BudgetConfig): void {
  if (b.turns_per_day < 0 || b.tokens_per_day < 0) {
    throw new Error(`${where}: turns_per_day and tokens_per_day cannot be negative`);
  }
}

// retiredLimits are the caps [processes] max_running replaced
// (adr/process-sessions.md §5).
const retiredLimits = [
  { name: "[daemon] max_goal_sessions", key: ["daemon", "max_goal_sessions"] },
];

// retiredBlocks are the tables [[process]] replaced (adr/process-sessions.md
// §11). Loading a file that still has one is an error naming its replacement:
// silently ignoring it would make every agent and standing tool it declares
// vanish without a word.
const retiredBlocks: Array<[string, string]> = [
  ["agent", `[[agent]] is replaced by [[process]]: name = <id>, tool = "pursue", goal = <description>, with role, delegates, every or schedule as before`],
  ["standing_tool", `[[standing_tool]] is replaced by [[process]]: name = <id>, tool, args, every or schedule as before`],
];

// retiredToolKeys are the toolvm-era keys under [tools] and the [[tool.<name>]]
// tables, removed with the toolvm (adr/modular_nine.md §9.10). Loading a file
// that still has one is an error naming its replacement: a warning would let an
// operator believe a sandbox cap still applies when nothing enforces it.
const retiredToolKeys = [
  { hint: `[tools] enabled is retired with the toolvm; the shipped tools are built in and the shell is a plugin`, key: ["tools", "enabled"] },
  { hint: `[tools] user_dir is retired with the toolvm; user tools are MCP servers now ([plugins].user_dir)`, key: ["tools", "user_dir"] },
  { hint: `[tools] timeout is retired with the toolvm`, key: ["tools", "timeout"] },
  { hint: `[tools] max_ops is retired with the toolvm`, key: ["tools", "max_ops"] },
  { hint: `[tools] memory_mb is retired with the toolvm`, key: ["tools", "memory_mb"] },
  { hint: `[tools] max_concurrent is retired with the toolvm`, key: ["tools", "max_concurrent"] },
  { hint: `[tools] job_min_delay_ms moved to [plugins] job_min_delay_ms`, key: ["tools", "job_min_delay_ms"] },
  { hint: `[tools] job_workers moved to [plugins] job_workers`, key: ["tools", "job_workers"] },
  { hint: `[tools.agent] is retired with the toolvm; Nine does not write tools any more — write an MCP user plugin instead ([plugins].user_dir)`, key: ["tools", "agent"] },
  { hint: `[[tool.<name>]] is retired with the toolvm`, key: ["tool"] },
];

/* ------------------------------------------------------------------------ */
/* Durations and plugin settings                                            */
/* ------------------------------------------------------------------------ */

// parseDurationMs is Go's time.ParseDuration, returning milliseconds (a
// number, possibly fractional for sub-ms units). It throws on the same inputs
// Go rejects.
export function parseDurationMs(s: string): number {
  const orig = s;
  let neg = false;
  if (s.startsWith("-") || s.startsWith("+")) {
    neg = s[0] === "-";
    s = s.slice(1);
  }
  // Go special-cases a bare "0" (no unit required).
  if (s === "0") return 0;
  if (s === "") throw new Error(`time: invalid duration ${JSON.stringify(orig)}`);
  const unitMs: Record<string, number> = {
    ns: 1e-6, us: 1e-3, "µs": 1e-3, "μs": 1e-3, ms: 1, s: 1000, m: 60_000, h: 3_600_000,
  };
  let total = 0;
  let i = 0;
  while (i < s.length) {
    const num = /^(\d+(?:\.\d*)?|\.\d+)/.exec(s.slice(i));
    if (!num || num[1] === undefined) throw new Error(`time: invalid duration ${JSON.stringify(orig)}`);
    i += num[1].length;
    const unit = /^(ns|us|µs|μs|ms|s|m|h)/.exec(s.slice(i));
    if (!unit || unit[1] === undefined) throw new Error(`time: missing unit in duration ${JSON.stringify(orig)}`);
    i += unit[1].length;
    total += parseFloat(num[1]) * unitMs[unit[1]]!;
  }
  return neg ? -total : total;
}

// reservedPluginEnvKeys are the environment variables Nine computes freshly per
// spawn. An operator [plugin.<name>.settings] key naming one is a config error,
// because overriding it breaks the transport or the cache contract rather than
// merely changing a default. It is exactly these three — not the whole NINE_
// prefix, so NINE_WORKSPACE and other pluginDefaults values stay overridable
// (docs/plugin-capabilities.md §3).
const reservedPluginEnvKeys: Record<string, boolean> = {
  NINE_PLUGIN_SOCKET: true,
  NINE_PLUGIN_CACHE_DIR: true,
  NINE_PLUGIN_CACHE_PERSISTENT: true,
};

// pluginEnvKeyRe matches a POSIX environment-variable name. Keys are used
// verbatim as env-var names, so a key outside this shape is a config error.
const pluginEnvKeyRe = /^[A-Za-z_][A-Za-z0-9_]*$/;

// pluginSettingsEnv turns a plugin's operator settings into KEY=VALUE strings,
// validating each key name and value type. Keys are emitted in sorted order for
// a reproducible spawn environment; because keys are distinct, order does not
// affect precedence. It is called both at load (validate, for the error)
// and at spawn (pluginEnvs, for the values).
export function pluginSettingsEnv(name: string, settings: Record<string, unknown> | null | undefined): string[] {
  if (!settings || Object.keys(settings).length === 0) {
    return [];
  }
  const keys = Object.keys(settings).sort();
  const out: string[] = [];
  for (const k of keys) {
    if (!pluginEnvKeyRe.test(k)) {
      throw new Error(`plugin ${JSON.stringify(name)}: settings key ${JSON.stringify(k)} is not a valid environment variable name`);
    }
    if (reservedPluginEnvKeys[k]) {
      throw new Error(`plugin ${JSON.stringify(name)}: settings key ${JSON.stringify(k)} is reserved by Nine and cannot be set here`);
    }
    const val = stringifyPluginSetting(settings[k]);
    out.push(k + "=" + val);
  }
  return out;
}

// stringifyPluginSetting renders a TOML scalar as an environment-variable value.
// A table or array (or any non-scalar such as a datetime) is a config error —
// env vars are strings, and inventing an encoding for structured values invites
// two plugins to disagree about it (docs/plugin-capabilities.md §3).
function stringifyPluginSetting(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return v ? "true" : "false"; // strconv.FormatBool
  if (typeof v === "bigint") return v.toString(); // TOML integer → Go int64
  if (typeof v === "number") {
    // TOML integers arrive as (integer-valued) numbers → Go int64; floats →
    // Go float64, rendered like strconv.FormatFloat(t, 'g', -1, 64).
    return Number.isInteger(v) ? String(v) : goFormatFloatG(v);
  }
  throw new Error(`value must be a string, integer, float, or boolean, not ${goTypeName(v)}`);
}

// goTypeName mimics Go's %T for the values a TOML document can hold.
function goTypeName(v: unknown): string {
  if (v instanceof Date) return "time.Time";
  if (Array.isArray(v)) return "[]interface {}";
  if (typeof v === "object" && v !== null) return "map[string]interface {}";
  return typeof v;
}

// goFormatFloatG mimics strconv.FormatFloat(v, 'g', -1, 64): shortest digits,
// exponent form when the decimal exponent is < -4 or >= 6.
function goFormatFloatG(v: number): string {
  if (Number.isNaN(v)) return "NaN";
  if (v === Infinity) return "+Inf";
  if (v === -Infinity) return "-Inf";
  const neg = v < 0 || Object.is(v, -0);
  const a = Math.abs(v);
  if (a === 0) return neg ? "-0" : "0";
  // Shortest round-trip digits via toExponential() with no argument.
  const m = /^(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(a.toExponential())!;
  const digits = m[1]! + (m[2] ?? "");
  const exp10 = parseInt(m[3]!, 10);
  let out: string;
  if (exp10 < -4 || exp10 >= 6) {
    const mant = digits.length > 1 ? digits[0] + "." + digits.slice(1) : digits;
    const sign = exp10 < 0 ? "-" : "+";
    const edigits = String(Math.abs(exp10)).padStart(2, "0");
    out = `${mant}e${sign}${edigits}`;
  } else {
    const dp = exp10 + 1;
    if (dp <= 0) out = "0." + "0".repeat(-dp) + digits;
    else if (dp >= digits.length) out = digits + "0".repeat(dp - digits.length);
    else out = digits.slice(0, dp) + "." + digits.slice(dp);
  }
  return (neg ? "-" : "") + out;
}
