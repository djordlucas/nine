// Ported from internal/memory/processes.go.
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern).
import { ErrNoRows, Store } from "./db.js";
import { nowText, writeTime } from "./time.js";
import type { rowScanner } from "./jobs.js";
import { patchClass } from "../util/patch.js";

// Process states.
//
// There is no terminal state here, and that is the difference from a job. A
// process is stopped or it is going; `failing` is a going run that keeps
// erroring, kept distinct so an operator can see the difference between "quiet"
// and "broken" without reading a log.
//
// Process modes (adr/process-sessions.md §2). A live process's instance runs
// until it is stopped and drives its session; a slice process is called per
// trigger, as standing tools always were.
export const ProcessLive = "live";
export const ProcessSlice = "slice";

export const ProcessRunning = "running";
export const ProcessStopped = "stopped";
export const ProcessFailing = "failing";

// Process is one tool that runs indefinitely on its triggers
// (adr/process-sessions.md). Until the process runner lands, every row is what
// was a standing tool (adr/standing-tools.md): a resumable tool run on a cadence.
//
// The split of ownership matters and mirrors what standing agents already do
// (docs/predefined-agents.md): **configuration owns the definition — tool, args,
// trigger — and the runtime owns the run state.** So a standing tool an operator
// stopped stays stopped across a restart, the way a finished standing agent stays
// finished, and editing the file does not silently restart something.
//
// Wire type: property names are the json tag names.
export interface Process {
  id: string;
  tool: string;
  args?: string;
  // IntervalSecs and Schedule are the trigger, mutually exclusive: the cadence
  // between *cycles*. They reuse the parsing standing agents use
  // (docs/scheduling.md), limits included.
  interval_secs?: number;
  schedule?: string;

  state: string;
  // Cursor is the resume point *within* the current cycle, and resets when a
  // cycle completes — the next cycle starts from the tool's own beginning.
  cursor?: string;
  calls?: number;
  cycles?: number;
  // Failures counts *consecutive* failures, so it is the circuit breaker's
  // input and resets on any success.
  failures?: number;
  last_error?: string;
  last_call_at?: string;
  next_at?: string;
  generated?: boolean;
  // ReportTo, when set, pipes this process into that agent's session: a cycle
  // that produces output wakes it now instead of leaving a note on the human
  // feed. A condition trigger is such a pipe. It is the one way a process may
  // reach an agent, and only because an operator wrote the link in their own
  // config.
  report_to?: string;

  // Mode is ProcessLive or ProcessSlice.
  mode: string;
  // SessionID is the session a live process drives; empty for a slice one.
  session_id?: string;
  // Owner marks the process that owns its session and sets its role; an
  // attached process's turns run under the owner's role.
  owner: boolean;
  // Role and Delegates are what the session runs under, when this process
  // owns it.
  role?: string;
  delegates?: boolean;
  // GoalID binds the process to a goal: the goal's status decides whether it
  // runs.
  goal_id?: string;
  // StoppedBy says who stopped a stopped process — "operator", "goal",
  // "model", "self", "budget" — which decides who may start it again.
  stopped_by?: string;
  stopped_at?: string;

  // BudgetTurns and BudgetTokens are the definition's budget over a rolling
  // day; 0 takes [processes] budget. UsageTurns and UsageTokens count the
  // model turns its program ran and the tokens they spent since UsageSince,
  // the first counted turn of the current day.
  budget_turns?: number;
  budget_tokens?: number;
  usage_turns?: number;
  usage_tokens?: number;
  usage_since?: string;

  // Declared marks a process a [[process]] block declares: removing the
  // block deletes it.
  declared?: boolean;

  // OnEvents lists the journal event types that trigger it, comma-separated;
  // EventFilter is its filter as JSON; EventContent delivers the events'
  // content as well as their metadata (adr/process-sessions.md §7).
  on_events?: string;
  event_filter?: string;
  event_content?: boolean;

  created_at?: string;
  updated_at?: string;
}

declare module "./db.js" {
  interface Store {
    // ProcessUpsertDefinition writes the config-owned half of a process and
    // leaves the run state alone.
    processUpsertDefinition(t: Process): void;
    // ProcessGet returns one process, or (…, false).
    processGet(id: string): [Process, boolean];
    // ProcessList returns every process, by id.
    processList(): Process[] | null;
    // ProcessesDue returns the slice processes whose next call is due now.
    processesDue(): Process[] | null;
    // ProcessesLive returns the live processes that should be running.
    processesLive(): Process[] | null;
    // ProcessSetNextAt records when a live process's clock next fires.
    processSetNextAt(id: string, nextAt: Date): void;
    // ProcessRecovered clears a live process's failure history once it runs again.
    processRecovered(id: string): void;
    // ProcessAdvance records a call that asked to continue.
    processAdvance(id: string, cursor: string, nextAt: Date): boolean;
    // ProcessCompleteCycle records a finished pass.
    processCompleteCycle(id: string, nextAt: Date): boolean;
    // ProcessFail records a failed call.
    processFail(id: string, errMsg: string, nextAt: Date, state: string): boolean;
    // ProcessSetState stops or starts a run.
    processSetState(id: string, state: string): boolean;
    // ProcessStop stops a process and records who stopped it.
    processStop(id: string, by: string): boolean;
    // ProcessUsageAdd counts one model turn of a process and the tokens it spent.
    processUsageAdd(id: string, tokens: number): void;
    // ProcessUsageReset ends a process's budget day.
    processUsageReset(id: string): void;
    // ProcessesRunning counts the processes that are running or failing.
    processesRunning(): number;
    // ProcessesStoppedBy returns the stopped processes a given party stopped.
    processesStoppedBy(by: string): Process[] | null;
    // ProcessesOfSession returns the processes driving a session.
    processesOfSession(sessionID: string): Process[] | null;
    // ProcessDelete removes a process outright.
    processDelete(id: string): void;
    // queryProcesses runs a SELECT over processes and scans every row.
    queryProcesses(query: string, ...args: unknown[]): Process[] | null;
  }
}

// ProcessUpsertDefinition writes the config-owned half of a process
// and leaves the run state alone.
//
// This is reconciliation, and the columns it does *not* touch are the point:
// state, cursor, calls, failures. Editing nine.toml adjusts what the tool does;
// it does not restart a run an operator stopped, exactly as a standing agent's
// config edit does not reactivate a finished goal.
patchClass(() => Store, "processUpsertDefinition", function (this: Store, t: Process): void {
  let args = t.args ?? "";
  if (args === "") {
    args = "{}";
  }
  let mode = t.mode;
  if (mode === "") {
    mode = ProcessSlice;
  }
  this.db.exec(
    `INSERT INTO processes(id, tool, args, interval_secs, schedule, generated, report_to,
	                       mode, session_id, owner, role, delegates, goal_id,
	                       budget_turns, budget_tokens, declared, on_events, event_filter,
	                       event_content, updated_at)
		 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
		 ON CONFLICT(id) DO UPDATE SET
		   tool=excluded.tool, args=excluded.args,
		   interval_secs=excluded.interval_secs, schedule=excluded.schedule,
		   report_to=excluded.report_to, mode=excluded.mode, session_id=excluded.session_id,
		   owner=excluded.owner, role=excluded.role, delegates=excluded.delegates,
		   goal_id=excluded.goal_id, budget_turns=excluded.budget_turns,
		   budget_tokens=excluded.budget_tokens, declared=excluded.declared,
		   on_events=excluded.on_events, event_filter=excluded.event_filter,
		   event_content=excluded.event_content, updated_at=excluded.updated_at`,
    t.id,
    t.tool,
    args,
    t.interval_secs ?? 0,
    t.schedule ?? "",
    t.generated ?? false, // binds 0/1 (see bindArgs)
    t.report_to ?? "",
    mode,
    t.session_id ?? "",
    t.owner ?? false,
    t.role ?? "",
    t.delegates ?? false,
    t.goal_id ?? "",
    t.budget_turns ?? 0,
    t.budget_tokens ?? 0,
    t.declared ?? false,
    t.on_events ?? "",
    t.event_filter ?? "",
    t.event_content ?? false,
    nowText(),
  );
});

// zeroProcess is the Go zero Process value returned alongside ok=false.
function zeroProcess(): Process {
  return { id: "", tool: "", state: "", mode: "", owner: false };
}

// ProcessGet returns one process, or (…, false).
patchClass(() => Store, "processGet", function (this: Store, id: string): [Process, boolean] {
  let t: Process;
  try {
    t = scanProcess(this.db.queryRow(`SELECT ` + processColumns + ` FROM processes WHERE id = ?`, id));
  } catch (e) {
    if (e === ErrNoRows) return [zeroProcess(), false];
    throw e;
  }
  return [t, true];
});

// ProcessList returns every process, by id.
patchClass(() => Store, "processList", function (this: Store,): Process[] | null {
  return this.queryProcesses(`SELECT ` + processColumns + ` FROM processes ORDER BY id`);
});

// ProcessesDue returns the slice processes whose next call is due now. Live
// processes are not called per trigger, so they are never due here.
//
// Only `running` — a stopped run is not due, and a `failing` one is, because
// failing means "still trying, on a backed-off cadence" rather than "given up".
patchClass(() => Store, "processesDue", function (this: Store,): Process[] | null {
  return this.queryProcesses(
    `SELECT ` +
      processColumns +
      `
		 FROM processes
		 WHERE mode = ? AND state IN (?, ?) AND (next_at = '' OR next_at <= ?)
		 ORDER BY id`,
    ProcessSlice,
    ProcessRunning,
    ProcessFailing,
    nowText(),
  );
});

// ProcessesLive returns the live processes that should be running: running,
// or failing and due a restart.
patchClass(() => Store, "processesLive", function (this: Store,): Process[] | null {
  return this.queryProcesses(
    `SELECT ` +
      processColumns +
      `
		 FROM processes
		 WHERE mode = ? AND state IN (?, ?)
		 ORDER BY id`,
    ProcessLive,
    ProcessRunning,
    ProcessFailing,
  );
});

// ProcessSetNextAt records when a live process's clock next fires.
patchClass(() => Store, "processSetNextAt", function (this: Store, id: string, nextAt: Date): void {
  this.db.exec(`UPDATE processes SET next_at=?, updated_at=? WHERE id=?`, writeTime(nextAt), nowText(), id);
});

// ProcessRecovered clears a live process's failure history once it runs again,
// returning a failing one to running.
patchClass(() => Store, "processRecovered", function (this: Store, id: string): void {
  this.db.exec(
    `UPDATE processes SET state=?, failures=0, last_error='', updated_at=?
		 WHERE id=? AND state IN (?, ?)`,
    ProcessRunning,
    nowText(),
    id,
    ProcessRunning,
    ProcessFailing,
  );
});

// ProcessAdvance records a call that asked to continue: the cursor it
// returned, and when to call it again. Failures reset — a call that produced a
// continuation worked.
patchClass(() => Store, "processAdvance", function (this: Store, id: string, cursor: string, nextAt: Date): boolean {
  const res = this.db.exec(
    `UPDATE processes
		 SET cursor=?, calls=calls+1, failures=0, last_error='', state=?,
		     last_call_at=?, next_at=?, updated_at=?
		 WHERE id=? AND state <> ?`,
    cursor,
    ProcessRunning,
    nowText(),
    writeTime(nextAt),
    nowText(),
    id,
    ProcessStopped,
  );
  return res.rowsAffected() > 0;
});

// ProcessCompleteCycle records a finished pass: the cursor resets, the cycle
// count moves, and the trigger decides when the next one starts.
patchClass(() => Store, "processCompleteCycle", function (this: Store, id: string, nextAt: Date): boolean {
  const res = this.db.exec(
    `UPDATE processes
		 SET cursor='', calls=calls+1, cycles=cycles+1, failures=0, last_error='',
		     state=?, last_call_at=?, next_at=?, updated_at=?
		 WHERE id=? AND state <> ?`,
    ProcessRunning,
    nowText(),
    writeTime(nextAt),
    nowText(),
    id,
    ProcessStopped,
  );
  return res.rowsAffected() > 0;
});

// ProcessFail records a failed call: the consecutive count rises, the cursor
// is discarded (it was produced by a call that did not complete), and the caller
// decides the backed-off next_at and whether the breaker has tripped.
patchClass(() => Store, "processFail", function (this: Store, id: string, errMsg: string, nextAt: Date, state: string): boolean {
  const res = this.db.exec(
    `UPDATE processes
		 SET cursor='', calls=calls+1, failures=failures+1, last_error=?,
		     state=?, last_call_at=?, next_at=?, updated_at=?
		 WHERE id=? AND state <> ?`,
    errMsg,
    state,
    nowText(),
    writeTime(nextAt),
    nowText(),
    id,
    ProcessStopped,
  );
  return res.rowsAffected() > 0;
});

// ProcessSetState stops or starts a run. Starting clears the failure
// history and schedules an immediate first call, so `start` after a fix means
// "try again now" rather than "wait out the backoff".
patchClass(() => Store, "processSetState", function (this: Store, id: string, state: string): boolean {
  let res;
  if (state === ProcessRunning) {
    res = this.db.exec(
      `UPDATE processes
			 SET state=?, failures=0, last_error='', cursor='', next_at='',
			     stopped_by='', stopped_at='', updated_at=?
			 WHERE id=?`,
      state,
      nowText(),
      id,
    );
  } else {
    res = this.db.exec(`UPDATE processes SET state=?, updated_at=? WHERE id=?`, state, nowText(), id);
  }
  return res.rowsAffected() > 0;
});

// ProcessStop stops a process and records who stopped it, which decides who
// may start it again (adr/process-sessions.md §9).
patchClass(() => Store, "processStop", function (this: Store, id: string, by: string): boolean {
  const res = this.db.exec(
    `UPDATE processes SET state=?, stopped_by=?, stopped_at=?, updated_at=? WHERE id=?`,
    ProcessStopped,
    by,
    nowText(),
    nowText(),
    id,
  );
  return res.rowsAffected() > 0;
});

// ProcessUsageAdd counts one model turn of a process and the tokens it spent,
// starting the budget's day at this turn when none is under way.
patchClass(() => Store, "processUsageAdd", function (this: Store, id: string, tokens: number): void {
  this.db.exec(
    `UPDATE processes
		 SET usage_turns = usage_turns + 1, usage_tokens = usage_tokens + ?,
		     usage_since = CASE WHEN usage_since = '' THEN ? ELSE usage_since END,
		     updated_at = ?
		 WHERE id = ?`,
    tokens,
    nowText(),
    nowText(),
    id,
  );
});

// ProcessUsageReset ends a process's budget day: its usage starts again from
// zero at the next counted turn.
patchClass(() => Store, "processUsageReset", function (this: Store, id: string): void {
  this.db.exec(
    `UPDATE processes SET usage_turns = 0, usage_tokens = 0, usage_since = '', updated_at = ?
		 WHERE id = ?`,
    nowText(),
    id,
  );
});

// ProcessesRunning counts the processes that are running or failing — still
// trying — which is what [processes] max_running bounds.
patchClass(() => Store, "processesRunning", function (this: Store,): number {
  const [n] = this.db
    .queryRow(`SELECT COUNT(*) FROM processes WHERE state IN (?, ?)`, ProcessRunning, ProcessFailing)
    .scan() as [number];
  return n;
});

// ProcessesStoppedBy returns the stopped processes a given party stopped.
patchClass(() => Store, "processesStoppedBy", function (this: Store, by: string): Process[] | null {
  return this.queryProcesses(
    `SELECT ` + processColumns + ` FROM processes WHERE state = ? AND stopped_by = ? ORDER BY id`,
    ProcessStopped,
    by,
  );
});

// ProcessesOfSession returns the processes driving a session: its owner and
// any attached to it.
patchClass(() => Store, "processesOfSession", function (this: Store, sessionID: string): Process[] | null {
  return this.queryProcesses(
    `SELECT ` + processColumns + ` FROM processes WHERE session_id = ? ORDER BY owner DESC, id`,
    sessionID,
  );
});

// ProcessDelete removes a process outright: a generated one withdrawn, or a
// declared one whose [[process]] block was removed. Its session is not touched.
patchClass(() => Store, "processDelete", function (this: Store, id: string): void {
  this.db.exec(`DELETE FROM processes WHERE id = ?`, id);
});

const processColumns = `id, tool, args, interval_secs, schedule, state, cursor,
	        calls, cycles, failures, last_error, last_call_at, next_at, generated,
	        report_to, mode, session_id, owner, role, delegates, goal_id, stopped_by, stopped_at,
	        budget_turns, budget_tokens, usage_turns, usage_tokens, usage_since, declared,
	        on_events, event_filter, event_content, created_at, updated_at`;

function scanProcess(row: rowScanner): Process {
  const cols = row.scan() as [
    string, // id
    string, // tool
    string, // args
    number, // interval_secs
    string, // schedule
    string, // state
    string, // cursor
    number, // calls
    number, // cycles
    number, // failures
    string, // last_error
    string, // last_call_at
    string, // next_at
    number, // generated (INTEGER 0/1)
    string, // report_to
    string, // mode
    string, // session_id
    number, // owner (INTEGER 0/1)
    string, // role
    number, // delegates (INTEGER 0/1)
    string, // goal_id
    string, // stopped_by
    string, // stopped_at
    number, // budget_turns
    number, // budget_tokens
    number, // usage_turns
    number, // usage_tokens
    string, // usage_since
    number, // declared (INTEGER 0/1)
    string, // on_events
    string, // event_filter
    number, // event_content (INTEGER 0/1)
    string, // created_at
    string, // updated_at
  ];
  const [
    id, tool, args, intervalSecs, schedule, state, cursor, calls, cycles, failures, lastError, lastCallAt,
    nextAt, generated, reportTo, mode, sessionID, owner, role, delegates, goalID, stoppedBy, stoppedAt,
    budgetTurns, budgetTokens, usageTurns, usageTokens, usageSince, declared, onEvents, eventFilter,
    eventContent, createdAt, updatedAt,
  ] = cols;
  // Go scans the INTEGER 0/1 flag columns straight into bool.
  return {
    id,
    tool,
    args,
    interval_secs: intervalSecs,
    schedule,
    state,
    cursor,
    calls,
    cycles,
    failures,
    last_error: lastError,
    last_call_at: lastCallAt,
    next_at: nextAt,
    generated: generated !== 0,
    report_to: reportTo,
    mode,
    session_id: sessionID,
    owner: owner !== 0,
    role,
    delegates: delegates !== 0,
    goal_id: goalID,
    stopped_by: stoppedBy,
    stopped_at: stoppedAt,
    budget_turns: budgetTurns,
    budget_tokens: budgetTokens,
    usage_turns: usageTurns,
    usage_tokens: usageTokens,
    usage_since: usageSince,
    declared: declared !== 0,
    on_events: onEvents,
    event_filter: eventFilter,
    event_content: eventContent !== 0,
    created_at: createdAt,
    updated_at: updatedAt,
  };
}

patchClass(() => Store, "queryProcesses", function (this: Store, query: string, ...args: unknown[]): Process[] | null {
  const rows = this.db.query(query, ...args);
  let out: Process[] | null = null;
  while (rows.next()) {
    (out ??= []).push(scanProcess(rows));
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return out;
});
