// Ported from internal/memory/migrate.go.
//
// better-sqlite3 is synchronous, so the migration runner is synchronous and
// throws on error where Go returns error. This file imports only types from
// db.ts (import type), so db.ts can import this file at runtime without a
// module-initialization cycle.
import { nowExpr } from "./time.js";
import type { db, Result, Rows } from "./db.js";

// schemaVersion is the schema version this binary expects, and the value
// PRAGMA user_version carries once Open returns.
//
// It is *derived* from the step list rather than declared beside it:
// migrations[i] moves a database from version i to version i+1, so the current
// version is simply how many steps exist. A hand-maintained constant would be a
// second source of truth for the same fact, and the failure mode when the two
// disagree is silent — a step that never runs, or an index past the end of the
// slice. Appending a step is therefore the only way to bump the version.
export function schemaVersion(): number {
  return migrations.length;
}

// SchemaExtras carries the two schema statements that live in sibling files
// (tool_versions.ts and taint.ts) into initSchema and the step runner. open()
// in db.ts loads those files with a dynamic import and calls setSchemaExtras
// before initSchema runs.
export interface SchemaExtras {
  toolVersionsSchema: string;
  taintedSchema: string;
}

let currentExtras: SchemaExtras = { toolVersionsSchema: "", taintedSchema: "" };

export function setSchemaExtras(e: SchemaExtras): void {
  currentExtras = e;
}

export function schemaExtras(): SchemaExtras {
  return currentExtras;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// sqlExec is the subset of database/sql shared by db and *sql.Tx. Migration
// steps take it rather than a concrete type so a step body is identical whether
// it runs inside the runner's transaction or is called directly from a test.
//
// A step MUST do all of its work through the sqlExec it is handed. Reaching for
// the enclosing db instead **deadlocks**: the writer pool holds exactly one
// connection (Open sets MaxOpenConns(1)), the running transaction already owns
// it, and a second write waits for a connection that cannot be released until
// the transaction it is blocking finishes.
export interface sqlExec {
  exec(query: string, ...args: unknown[]): Result;
  query(query: string, ...args: unknown[]): Rows;
}

// migrationStep is one forward move between adjacent schema versions.
//
// There is deliberately no down-step. A rollback that has to reverse a
// destructive change cannot restore the data the change dropped, so the honest
// recovery for a bad migration is to restore the file and run a corrected
// forward step — which is also why every step runs in a transaction.
export interface migrationStep {
  name: string;
  fn: (q: sqlExec) => void;
}

// migrations is the ordered list of schema steps, indexed by the version each
// one migrates *from*. Append only: renumbering an existing entry silently
// re-runs or skips it against databases already in the field.
//
// A step MUST be safe to run against any database at its "from" version,
// including one where an earlier binary already applied the equivalent change
// ad hoc. It need NOT be safe against a fresh database — a fresh database is
// stamped at schemaVersion() without running any step (see initSchema), because
// initSchema already creates the current shape and a step like a column rename
// would fail against it.
//
// A step also MUST NOT assume the reader pool exists. Migrations run from
// initSchema, which Open calls before opening readers, so db.r is still unset and
// anything routed there by isRead (i.e. any SELECT) would panic. Use the sqlExec
// passed in, which is the transaction on the writer.
export const migrations: migrationStep[] = [
  // 0 → 1: the baseline. Every SQLite database Nine has ever created was
  // stamped user_version = 1 by initSchema, so nothing in the field sits at 0
  // and this step has no work to do. It exists to keep the index aligned with
  // the version it migrates from, so migrations[i] is always i → i+1.
  { name: "baseline", fn: () => {} },

  // 1 → 2: the `tools` table shipped in v2.1.0 without a lockfile column, and
  // CREATE TABLE IF NOT EXISTS cannot add one to a table that already exists.
  // This was an unconditional ALTER on every Open before the runner existed;
  // it is idempotent either way.
  {
    name: "tools_lockfile",
    fn: (q) => {
      addColumnIfMissing(q, "tools", "lockfile", "TEXT NOT NULL DEFAULT '{}'");
    },
  },

  // 2 → 3: drop the `reflections` table. It recorded a reflection turn's text
  // with no agent id, which was survivable while exactly one session could
  // reflect and wrong as soon as any session can carry a reflect routine. The
  // journal already holds every turn under its own agent_id, and the durable
  // product of a reflection is the `self/*` KV write the prompt asks for — not
  // the transcript, which nothing read back (adr/concept-consolidation.md C5).
  //
  // This is the first destructive step: rows written before the journal existed
  // have no equivalent elsewhere and are lost. That is the accepted cost of the
  // change, not an oversight.
  {
    name: "drop_reflections",
    fn: (q) => {
      q.exec(`DROP TABLE IF EXISTS reflections`);
    },
  },

  // 3 → 4: drop `goals.subtree`. The parent/child edge is `parent_id`, written
  // by goal_create; `subtree` was a second, free-text copy of the same relation
  // that nothing in the code read, reaching the model only by riding along in
  // goal_get. Keeping it meant asking a language model to maintain a
  // denormalized index of a relation the schema already enforces — wrong at
  // some rate and unverifiable (adr/concept-consolidation.md C6).
  //
  // goal_get still returns a `subtree` key, now derived from parent_id, so
  // nothing the model sees changes shape.
  {
    name: "drop_goal_subtree",
    fn: (q) => {
      dropColumnIfPresent(q, "goals", "subtree");
    },
  },

  // 4 → 5: session_plans.stages becomes session_plans.routines.
  //
  // "Stage" named two unrelated things: a session's concurrent, independently
  // retiring behaviors, and the phases within one turn that make a user wait
  // ("building context", "waiting for the model"). The first is renamed so each
  // word means one thing. The stored JSON is an array of objects whose own keys
  // are unchanged, so only the column moves — the values are untouched
  // (adr/concept-consolidation.md, the deferred rename).
  {
    name: "rename_stages_to_aspects",
    fn: (q) => {
      if (!hasColumnTx(q, "session_plans", "stages")) return;
      q.exec(`ALTER TABLE session_plans RENAME COLUMN stages TO aspects`);
    },
  },

  // 5 → 6: aspects becomes routines.
  //
  // A second rename of the same column, which is worth explaining rather than
  // hiding. "Aspect" fixed the previous name's real problem — "stage" implied a
  // sequence and named two unrelated things — but introduced one of its own: an
  // *aspect* of something is a facet, a way of looking at it, whereas these wake
  // themselves on a timer and cause turns to run. The word is also taken, by
  // aspect-oriented programming, where it means a cross-cutting concern woven
  // into code.
  //
  // "Routine" carries what was actually missing: recurrence and self-direction.
  // It also tolerates the dormant `active` kind, which never fires — a routine
  // you do not currently perform is still a routine, whereas a "periodic task"
  // that never runs is a contradiction.
  //
  // Steps 5 and 6 stay separate rather than collapsing into one. A database
  // migrated by the intervening build is already at 5 with an `aspects` column;
  // rewriting step 5 to pretend otherwise would strand it. **The names in a
  // landed step are history and must not be edited** — R-MEM.10.
  {
    name: "rename_aspects_to_routines",
    fn: (q) => {
      if (!hasColumnTx(q, "session_plans", "aspects")) return;
      q.exec(`ALTER TABLE session_plans RENAME COLUMN aspects TO routines`);
    },
  },

  // 6 → 7: `plugin_jobs` becomes `jobs`, gaining a `backend` column so one
  // registry served both long-running plugin work and long-running sandboxed
  // tools (adr/durable-and-long-running-tools.md); the tool backend is dormant since the toolvm removal (adr/modular_nine.md 9.10). `plugin_job_id` becomes
  // the backend-neutral `backend_ref`; `cursor` and `calls` are new and belong
  // only to the tool backend.
  //
  // This copies rather than renaming, and the reason is the ordering in
  // initSchema: CREATE TABLE IF NOT EXISTS runs *before* the migration runner,
  // so by the time this step executes an empty `jobs` table already exists and
  // `ALTER TABLE plugin_jobs RENAME TO jobs` would fail on the collision. Moving
  // the rows across and dropping the old table is correct under both orderings.
  //
  // Every migrated row is backend='plugin' by definition — the tool backend did
  // not exist when they were written.
  {
    name: "plugin_jobs_to_jobs",
    fn: (q) => {
      if (!hasTableTx(q, "plugin_jobs")) return;
      q.exec(`
			INSERT OR IGNORE INTO jobs(
				handle, backend, plugin, tool, backend_ref, owner_id, state, ack,
				progress, output, spill_path, error, created_at, updated_at, finished_at)
			SELECT handle, 'plugin', plugin, tool, plugin_job_id, owner_id, state, ack,
			       progress, output, spill_path, error, created_at, updated_at, finished_at
			FROM plugin_jobs`);
      // The old indexes go with the table.
      q.exec(`DROP TABLE plugin_jobs`);
    },
  },

  // 7 → 8: generated tools gain `resumable`. Same shape as step 1: the `tools`
  // table predates the column and CREATE TABLE IF NOT EXISTS cannot add one to
  // a table that already exists. Every existing row is 0, which is correct —
  // the long-running lifecycle did not exist when they were written.
  {
    name: "tools_resumable",
    fn: (q) => {
      addColumnIfMissing(q, "tools", "resumable", "INTEGER NOT NULL DEFAULT 0");
    },
  },

  // 8 → 9: standing tools gain `wake_agent`, so a standing run can serve as a
  // standing agent's *condition trigger* — the cheap tier deciding when the
  // expensive one is needed (docs/scheduling.md). Existing rows are '' , which
  // is correct: every standing tool that predates this reports to the human
  // feed, which is what they were declared to do.
  {
    name: "standing_wake_agent",
    fn: (q) => {
      // A database that never had standing_tools gets it as `processes`, in
      // its current shape, from initSchema (step 12 → 13 explains).
      if (!hasTableTx(q, "standing_tools")) return;
      addColumnIfMissing(q, "standing_tools", "wake_agent", "TEXT NOT NULL DEFAULT ''");
    },
  },

  // 9 → 10: conversations gain `queued_messages` for buffering user replies.
  // This allows users to add more details or request changes while the session
  // is running, without those messages appearing in the model's context until
  // explicitly read via a tool.
  {
    name: "conversations_queued_messages",
    fn: (q) => {
      addColumnIfMissing(q, "conversations", "queued_messages", "TEXT NOT NULL DEFAULT '[]'");
    },
  },

  // 10 → 11: the workspace index. CREATE TABLE IF NOT EXISTS in initSchema
  // covers a fresh database; a database in the field needs the same two
  // objects created here. Nothing is backfilled: the index is derived, and the
  // first scan after this boot fills it from the directory itself.
  {
    name: "workspace_index",
    fn: (q) => {
      q.exec(`CREATE TABLE IF NOT EXISTS workspace_files (
			path         TEXT PRIMARY KEY,
			size         INTEGER NOT NULL,
			mtime_ms     INTEGER NOT NULL,
			indexed      INTEGER NOT NULL DEFAULT 0,
			reason       TEXT NOT NULL DEFAULT '',
			first_seen   TEXT NOT NULL,
			last_changed TEXT NOT NULL
		)`);
      q.exec(`CREATE INDEX IF NOT EXISTS workspace_files_changed ON workspace_files(last_changed)`);
      q.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS workspace_fts USING fts5(
			content,
			content='',
			contentless_delete=1,
			tokenize='porter unicode61 remove_diacritics 2'
		)`);
    },
  },

  // 11 → 12: capability requests and grants. CREATE TABLE IF NOT EXISTS in
  // initSchema covers a fresh database; a database in the field needs the same
  // objects created here.
  //
  // Nothing is backfilled and nothing needs to be. Every `config` and `default`
  // grant is rewritten from nine.toml and the workspace on the first boot after
  // this step, and there are no `approved` grants yet by definition — before this
  // table existed there was no way to approve one.
  {
    name: "capability_grants",
    fn: (q) => {
      q.exec(`CREATE TABLE IF NOT EXISTS capability_requests (
			id         TEXT PRIMARY KEY,
			agent_id   TEXT NOT NULL,
			tool_name  TEXT NOT NULL DEFAULT '',
			capability TEXT NOT NULL,
			params     TEXT,
			reason     TEXT NOT NULL DEFAULT '',
			status     TEXT NOT NULL DEFAULT 'pending',
			created_at TEXT NOT NULL DEFAULT ${nowExpr},
			decided_at TEXT
		)`);
      q.exec(`CREATE INDEX IF NOT EXISTS capability_requests_status ON capability_requests(status, created_at)`);
      q.exec(`CREATE TABLE IF NOT EXISTS capability_grants (
			id         TEXT PRIMARY KEY,
			source     TEXT NOT NULL,
			capability TEXT NOT NULL,
			params     TEXT,
			request_id TEXT,
			created_at TEXT NOT NULL DEFAULT ${nowExpr}
		)`);
      q.exec(`CREATE INDEX IF NOT EXISTS capability_grants_source ON capability_grants(source)`);
    },
  },

  // 12 → 13: standing tools become processes (adr/process-sessions.md). The
  // table is renamed, not copied, so every standing run keeps its state; and
  // wake_agent, the session a run's findings go to, becomes report_to, the
  // name a pipe has. Safe against a database where either already happened.
  //
  // initSchema has already created `processes`, empty and in its current shape,
  // before this step runs. With standing_tools present, that empty table is
  // dropped so the rename can take its name.
  {
    name: "standing_tools_to_processes",
    fn: (q) => {
      if (hasTableTx(q, "standing_tools")) {
        q.exec(`DROP TABLE IF EXISTS processes`);
        q.exec(`ALTER TABLE standing_tools RENAME TO processes`);
      }
      q.exec(`DROP INDEX IF EXISTS standing_tools_state`);
      q.exec(`CREATE INDEX IF NOT EXISTS processes_state ON processes (state)`);
      if (!hasColumnTx(q, "processes", "report_to")) {
        q.exec(`ALTER TABLE processes RENAME COLUMN wake_agent TO report_to`);
      }
    },
  },

  // 13 → 14: what a live process needs (adr/process-sessions.md): its mode,
  // the session it drives and the role its turns run under, whether it owns
  // that session, and the goal it is bound to. Every existing row is a slice
  // process, which is what the defaults say.
  {
    name: "process_live_columns",
    fn: (q) => {
      for (const c of [
        { name: "mode", def: "TEXT NOT NULL DEFAULT 'slice'" },
        { name: "session_id", def: "TEXT NOT NULL DEFAULT ''" },
        { name: "owner", def: "INTEGER NOT NULL DEFAULT 1" },
        { name: "role", def: "TEXT NOT NULL DEFAULT ''" },
        { name: "delegates", def: "INTEGER NOT NULL DEFAULT 0" },
        { name: "goal_id", def: "TEXT NOT NULL DEFAULT ''" },
      ]) {
        addColumnIfMissing(q, "processes", c.name, c.def);
      }
    },
  },

  // 14 → 15: session plans give way to processes (adr/process-sessions.md).
  // A process records who stopped it, which decides who may start it again —
  // a goal that pauses its process restarts it when reactivated; an operator's
  // stop stays. Every goal session's plan becomes its pursue process, and each
  // routine riding along it an attached reflect process, keeping its cadence.
  // The self-reflection session's plan is not carried over: its process is
  // reconciled from configuration at every boot. Then the table goes.
  {
    name: "session_plans_to_processes",
    fn: (q) => {
      for (const c of [
        { name: "stopped_by", def: "TEXT NOT NULL DEFAULT ''" },
        { name: "stopped_at", def: "TEXT NOT NULL DEFAULT ''" },
      ]) {
        addColumnIfMissing(q, "processes", c.name, c.def);
      }
      if (!hasTableTx(q, "session_plans")) return;
      convertGoalPlans(q);
      q.exec(`DROP TABLE session_plans`);
    },
  },

  // 15 → 16: every process has a budget (adr/process-sessions.md §5). The
  // limits are the definition's — 0 takes [processes] budget — and the usage
  // counts the turns and tokens of a rolling day that starts at its first
  // counted turn.
  {
    name: "process_budgets",
    fn: (q) => {
      for (const c of [
        { name: "budget_turns", def: "INTEGER NOT NULL DEFAULT 0" },
        { name: "budget_tokens", def: "INTEGER NOT NULL DEFAULT 0" },
        { name: "usage_turns", def: "INTEGER NOT NULL DEFAULT 0" },
        { name: "usage_tokens", def: "INTEGER NOT NULL DEFAULT 0" },
        { name: "usage_since", def: "TEXT NOT NULL DEFAULT ''" },
      ]) {
        addColumnIfMissing(q, "processes", c.name, c.def);
      }
    },
  },

  // 16 → 17: a process a [[process]] block declares is marked, so removing
  // the block deletes it (adr/process-sessions.md §9). Rows written before
  // are marked at the next boot's reconcile, if their block is still there.
  {
    name: "declared_processes",
    fn: (q) => {
      addColumnIfMissing(q, "processes", "declared", "INTEGER NOT NULL DEFAULT 0");
    },
  },

  // 17 → 18: a tool Nine writes may be a process program, which Nine starts
  // rather than calls (adr/process-sessions.md §9).
  {
    name: "live_generated_tools",
    fn: (q) => {
      addColumnIfMissing(q, "tools", "live", "INTEGER NOT NULL DEFAULT 0");
    },
  },

  // 18 → 19: a process may be triggered by journal events
  // (adr/process-sessions.md §7, phase 4).
  {
    name: "process_event_triggers",
    fn: (q) => {
      for (const c of [
        { name: "on_events", def: "TEXT NOT NULL DEFAULT ''" },
        { name: "event_filter", def: "TEXT NOT NULL DEFAULT ''" },
        { name: "event_content", def: "INTEGER NOT NULL DEFAULT 0" },
      ]) {
        addColumnIfMissing(q, "processes", c.name, c.def);
      }
    },
  },

  // 19 → 20: tools keep their versions, and a rewritten process's program is
  // on probation until it runs (adr/process-sessions.md §9, phase 6).
  {
    name: "tool_versions",
    fn: (q) => {
      for (const c of [
        { name: "version", def: "INTEGER NOT NULL DEFAULT 1" },
        { name: "probation", def: "INTEGER NOT NULL DEFAULT 0" },
        { name: "written_by", def: "TEXT NOT NULL DEFAULT ''" },
      ]) {
        addColumnIfMissing(q, "tools", c.name, c.def);
      }
      q.exec(currentExtras.toolVersionsSchema);
    },
  },

  // 20 → 21: a kept version records whether it ever ran, so a rollback
  // restores only one that did (adr/process-sessions.md §9).
  {
    name: "tool_versions_unproven",
    fn: (q) => {
      addColumnIfMissing(q, "tool_versions", "unproven", "INTEGER NOT NULL DEFAULT 0");
    },
  },

  // 21 → 22: files and memories written from an untrusted source are
  // marked, so a turn that reads one is restricted (adr/process-sessions.md §7).
  {
    name: "tainted",
    fn: (q) => {
      q.exec(currentExtras.taintedSchema);
    },
  },

  // 22 → 23: the board (adr/orchestrator-board.md §2.1). initSchema has
  // already created board_tasks in its current shape on a fresh database;
  // on one that predates it the CREATE is a no-op only if the table exists,
  // so make sure the column this step relies on is there either way.
  {
    name: "board_tasks",
    fn: (q) => {
      addColumnIfMissing(q, "board_tasks", "source", "TEXT NOT NULL DEFAULT 'post'");
    },
  },

  // 23 → 24: board task priority (adr/orchestrator-board.md §5 P4): higher
  // priority is claimed first; FIFO within a priority.
  {
    name: "board_tasks_priority",
    fn: (q) => {
      addColumnIfMissing(q, "board_tasks", "priority", "INTEGER NOT NULL DEFAULT 0");
    },
  },
  // Agents gain a status column (active | staged — an imported agent is staged
  // until approved, adr/agents-concept.md Q30), and conversations record the
  // agent they were run from, if any.
  {
    name: "agents_status_conversations_agent",
    fn: (q) => {
      addColumnIfMissing(q, "agents", "status", "TEXT NOT NULL DEFAULT 'active'");
      addColumnIfMissing(q, "conversations", "agent_id", "TEXT NOT NULL DEFAULT ''");
    },
  },
  {
    name: "session_index",
    fn: (q) => {
      q.exec(`CREATE TABLE IF NOT EXISTS session_index (
			id         TEXT PRIMARY KEY,
			agent_id   TEXT NOT NULL DEFAULT '',
			status     TEXT NOT NULL DEFAULT 'active',
			created_at TEXT NOT NULL DEFAULT ${nowExpr},
			updated_at TEXT NOT NULL DEFAULT ${nowExpr}
		)`);
      q.exec(`CREATE INDEX IF NOT EXISTS session_index_agent ON session_index (agent_id)`);
    },
  },
  // 26 → 27: a board task may name the leaf role its worker runs as
  // (adr/agents-concept.md A6, Q15 — fixed at post time); '' means the
  // claiming worker's own process role (Q17).
  {
    name: "board_tasks_role",
    fn: (q) => {
      addColumnIfMissing(q, "board_tasks", "role", "TEXT NOT NULL DEFAULT ''");
    },
  },

  // 27 → 28: an agent's context-management mode (adr/context-compaction.md):
  // '' inherits the daemon default, "trim" or "compact" override it.
  {
    name: "agents_context",
    fn: (q) => {
      addColumnIfMissing(q, "agents", "context", "TEXT NOT NULL DEFAULT ''");
    },
  },

  // 28 → 29: grants are registry state keyed by agent ID
  // (adr/agent-db-consolidation.md §7a): the operator's decisions about this
  // daemon, never a property that travels with an exported agent. '' is the
  // pre-keying daemon-wide tier (dormant since the toolvm removal) and the
  // request-approved grants still carry their requester's roster agent.
  {
    name: "capability_grants_agent_id",
    fn: (q) => {
      addColumnIfMissing(q, "capability_grants", "agent_id", "TEXT NOT NULL DEFAULT ''");
    },
  },
];

// goalPlanRoutine is one routine entry of a stored session_plans.routines JSON
// array (keys are the JSON tag names, kept snake_case).
interface goalPlanRoutine {
  kind: string;
  status: string;
  config?: {
    idle_interval_seconds?: number;
    schedule?: string;
    role?: string;
    delegates?: boolean;
  } | null;
}

// zeroRoutineConfig is the Go zero struct a missing "config" key decodes to —
// JSON.parse leaves the field undefined here instead, and the step reads its
// fields unconditionally.
function zeroRoutineConfig(): NonNullable<goalPlanRoutine["config"]> {
  return { idle_interval_seconds: 0, schedule: "", role: "", delegates: false };
}

// convertGoalPlans turns each session plan with a pursue routine into the
// processes that replace it (migration 14 → 15).
export function convertGoalPlans(q: sqlExec): void {
  const rows = q.query(`SELECT id, status, routines FROM session_plans`);
  const plans: { id: string; status: string; routines: goalPlanRoutine[] }[] = [];
  while (rows.next()) {
    const [id, status, raw] = rows.scan() as [string, string, string];
    let routines: goalPlanRoutine[];
    try {
      routines = JSON.parse(raw) as goalPlanRoutine[];
    } catch {
      continue; // a plan this binary cannot read has nothing to carry over
    }
    plans.push({ id, status, routines });
  }
  const rerr = rows.err();
  rows.close();
  if (rerr) throw rerr;

  for (const p of plans) {
    let pursue: goalPlanRoutine | undefined;
    for (const r of p.routines) {
      if (r.kind === "pursue") pursue = r;
    }
    if (pursue === undefined || p.status === "archived") continue;
    // A paused goal's process is stopped by its goal, and restarts with it.
    let state = "running";
    let stoppedBy = "";
    if (pursue.status !== "active" || p.status !== "active") {
      state = "stopped";
      stoppedBy = "goal";
    }
    // Every field is coerced to the Go zero value its struct decodes a missing
    // key to: undefined would bind as NULL, and the INSERT OR IGNORE below
    // would then silently drop the row — a NOT NULL column is a constraint
    // violation, not an error.
    const pc = (pursue.config ??= zeroRoutineConfig());
    let role = pc.role ?? "";
    if (role === "") role = "pursue";
    q.exec(
      `INSERT OR IGNORE INTO processes(id, tool, mode, session_id, owner, role, delegates, goal_id,
                                 interval_secs, schedule, state, stopped_by)
			 VALUES(?, 'pursue', 'live', ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      "goal:" + p.id,
      p.id,
      role,
      pc.delegates ?? false,
      p.id,
      pc.idle_interval_seconds ?? 0,
      pc.schedule ?? "",
      state,
      stoppedBy,
    );
    for (const r of p.routines) {
      if (r.kind !== "idle-reflection") continue;
      const rc = (r.config ??= zeroRoutineConfig());
      q.exec(
        `INSERT OR IGNORE INTO processes(id, tool, mode, session_id, owner, goal_id,
                                 interval_secs, schedule, state, stopped_by)
			 VALUES(?, 'reflect', 'live', ?, 0, ?, ?, ?, ?, ?)`,
        "reflect:" + p.id,
        p.id,
        p.id,
        rc.idle_interval_seconds ?? 0,
        rc.schedule ?? "",
        state,
        stoppedBy,
      );
    }
  }
}

// hasTableTx reports whether a table exists, using the passed handle so it
// participates in the migration's transaction. (db's hasTable cannot be used from
// a step: it routes a SELECT to the reader pool, which does not exist yet.)
export function hasTableTx(q: sqlExec, name: string): boolean {
  const rows = q.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`, name);
  const found = rows.next();
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return found;
}

// dropColumnIfPresent removes a column only when it is there, so the step is
// safe against a database that never had it. SQLite has supported
// ALTER TABLE ... DROP COLUMN since 3.35.
export function dropColumnIfPresent(q: sqlExec, table: string, column: string): void {
  if (!hasColumnTx(q, table, column)) return;
  q.exec("ALTER TABLE " + table + " DROP COLUMN " + column);
}

// hasColumnTx reports whether table has column, using the passed handle so it
// participates in the migration's transaction.
export function hasColumnTx(q: sqlExec, table: string, column: string): boolean {
  const rows = q.query("PRAGMA table_info(" + table + ")");
  let found = false;
  while (rows.next()) {
    // PRAGMA table_info columns: cid, name, type, notnull, dflt_value, pk
    const name = rows.scan()[1];
    if (name === column) {
      found = true;
      break;
    }
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return found;
}

// userVersion reads PRAGMA user_version. A database SQLite has just created
// reports 0.
//
// The query routes to the writer handle (isRead matches only SELECT), which is
// what callers during Open need: the reader pool is not open yet.
export function userVersion(d: db): number {
  try {
    const [v] = d.queryRow(`PRAGMA user_version`).scan() as [number];
    return v;
  } catch (e) {
    throw new Error(`read user_version: ${errorMessage(e)}`);
  }
}

// migrate brings a database from version `from` up to schemaVersion, running
// each step in its own transaction together with the version bump that records
// it. A step and its bump therefore commit or roll back as one: an interrupted
// migration leaves the database at the last version that fully applied, never
// half-way through a step, so re-running Open resumes at the right place.
export function migrate(d: db, from: number): void {
  const target = schemaVersion();
  if (from > target) {
    throw new Error(
      `database schema version ${from} is newer than this binary understands (${target}); ` +
        "upgrade nine rather than downgrading the database",
    );
  }
  for (let v = from; v < target; v++) {
    const step = migrations[v]!;
    try {
      runMigration(d, v, step);
    } catch (e) {
      throw new Error(`migrate ${v}→${v + 1} (${step.name}): ${errorMessage(e)}`);
    }
  }
}

// runMigration applies one step and its version bump atomically.
export function runMigration(d: db, from: number, step: migrationStep): void {
  const tx = d.beginWrite();
  try {
    step.fn(tx);
    // PRAGMA user_version takes no bind parameter, so the value is formatted in.
    // from is loop-bound over the migrations slice, never caller input.
    try {
      tx.exec(`PRAGMA user_version = ${from + 1}`);
    } catch (e) {
      throw new Error(`bump user_version: ${errorMessage(e)}`);
    }
    tx.commit();
  } catch (e) {
    tx.rollback(); // no-op once Commit succeeds
    throw e;
  }
}

// setUserVersion stamps a version outside the step runner. It is used for a
// freshly created database, which initSchema has already built at the current
// shape and which therefore must skip every step.
export function setUserVersion(d: db, v: number): void {
  try {
    d.exec(`PRAGMA user_version = ${v}`);
  } catch (e) {
    throw new Error(`stamp user_version: ${errorMessage(e)}`);
  }
}

// addColumnIfMissing adds column to table only when it is absent, so it is safe
// to run against a database that already has it. Needed for a column added to a
// table that predates it; CREATE TABLE IF NOT EXISTS is a no-op against an
// existing table.
export function addColumnIfMissing(q: sqlExec, table: string, column: string, def: string): void {
  const rows = q.query("PRAGMA table_info(" + table + ")");
  let found = false;
  while (rows.next()) {
    // PRAGMA table_info columns: cid, name, type, notnull, dflt_value, pk
    const name = rows.scan()[1];
    if (name === column) {
      found = true;
      break;
    }
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  if (found) return;
  q.exec("ALTER TABLE " + table + " ADD COLUMN " + column + " " + def);
}
