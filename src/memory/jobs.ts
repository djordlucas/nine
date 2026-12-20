// Ported from internal/memory/jobs.go.
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern).
import { ErrNoRows, Store } from "./db.js";
import { nowText, parseStoredTime, writeTime } from "./time.js";
import { patchClass } from "../util/patch.js";

// Job is one row of the job registry: a piece of long-running work the daemon
// tracks across turns and restarts (docs/plugin-capabilities.md §5,
// adr/durable-and-long-running-tools.md §4.3).
//
// Handle is the stable, model-facing id and is the only one the model ever sees.
// Backend decides what the sweeper does with the row:
//
//   - JobBackendPlugin — the work is a goroutine inside a plugin process. The
//     sweeper POLLS it at (Plugin, BackendRef). It cannot survive a restart,
//     because the process that held it is gone.
//   - JobBackendTool — dormant: the work was a sandboxed tool called repeatedly (toolvm removed, adr/modular_nine.md 9.10). The
//     sweeper IS the executor: it makes the next call, passing back the Cursor
//     the tool last returned. The whole live state is this row, so the job
//     resumes after a restart rather than being lost.
//
// OwnerID is the conversation to notify on completion.
//
// Wire type: property names are the json tag names.
export interface Job {
  handle: string;
  backend: string;
  plugin: string;
  tool: string;
  backend_ref: string;
  owner_id: string;
  state: string;
  // Ack is the one-line acknowledgement a human or the model reads — never
  // machine input. Args is the tool backend's separate field for the arguments
  // every later call is made with; conflating the two would mean anything that
  // renders Ack (reasonably) dumps raw JSON at the model.
  ack?: string;
  args?: string;
  progress?: string;
  output?: string;
  spill_path?: string;
  error?: string;
  created_at?: string;
  updated_at?: string;
  finished_at?: string;
  // Cursor is the tool backend's resume point: whatever the tool returned in
  // its last `continue` envelope, handed back verbatim on the next call. Opaque
  // to the daemon — it is the tool's own state, not something Nine interprets.
  cursor?: string;
  // Calls counts how many times a tool job has been called, bounding a tool
  // that returns `continue` forever.
  calls?: number;
  // NextAt is the earliest the tool backend should make the next call — the
  // delay the tool asked for, clamped to the configured floor. Stored as an
  // instant rather than a duration so it does not depend on when the sweeper
  // happens to look.
  next_at?: string;
}

// Job backends. A row's backend decides whether the sweeper polls it or runs it.
export const JobBackendPlugin = "plugin";
export const JobBackendTool = "tool";

// terminalJobStates are the states a job never leaves; the sweeper stops polling
// once a job reaches one.
const terminalJobStates: Record<string, boolean> = {
  done: true,
  failed: true,
  cancelled: true,
  lost: true,
};

// jobTerminal reports whether state is terminal (no further polling).
export function jobTerminal(state: string): boolean {
  return terminalJobStates[state] ?? false;
}

// jobColumns is the full-row column list. It is one constant rather than seven
// copies so a new column cannot be added to the scan and forgotten in a query —
// the failure mode there is a silent zero value, not an error.
const jobColumns = `handle, backend, plugin, tool, backend_ref, owner_id, state, ack, args,
	        progress, output, spill_path, error, cursor, calls, next_at,
	        created_at, updated_at, finished_at`;

// rowScanner is the shared scan shape of Row and Rows (Go's
// interface{ Scan(...any) error }), used by the scan helpers in this file and
// processes.ts.
export type rowScanner = { scan(): unknown[] };

// zeroJob is the Go zero Job value returned alongside ok=false.
function zeroJob(): Job {
  return {
    handle: "",
    backend: "",
    plugin: "",
    tool: "",
    backend_ref: "",
    owner_id: "",
    state: "",
  };
}

function scanJob(row: rowScanner): Job {
  const [handle, backend, plugin, tool, backendRef, ownerID, state, ack, args, progress, output, spillPath, error, cursor, calls, nextAt, createdAt, updatedAt, finishedAt] =
    row.scan() as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      number,
      string,
      string,
      string,
      string | null,
    ];
  return {
    handle,
    backend,
    plugin,
    tool,
    backend_ref: backendRef,
    owner_id: ownerID,
    state,
    ack,
    args,
    progress,
    output,
    spill_path: spillPath,
    error,
    cursor,
    calls,
    next_at: nextAt,
    created_at: createdAt,
    updated_at: updatedAt,
    finished_at: finishedAt ?? "", // sql.NullString: "" when NULL
  };
}

declare module "./db.js" {
  interface Store {
    // JobCreate records a newly started job.
    jobCreate(j: Job): void;
    // JobGet returns the job with handle, or (…, false) if none exists.
    jobGet(handle: string): [Job, boolean];
    // JobsRunning returns every job still being polled (non-terminal), across
    // all owners — the sweeper's work list.
    jobsRunning(): Job[] | null;
    // JobsDueForPoll returns the non-terminal plugin jobs the sweeper should
    // poll now, with an age-based backoff.
    jobsDueForPoll(baseSeconds: number, backoffSeconds: number, youngWindowSeconds: number): Job[] | null;
    // JobsOutstandingSummary returns ownerID's non-terminal jobs, oldest first.
    jobsOutstandingSummary(ownerID: string): JobSummary[] | null;
    // JobUpdateLive updates a still-running job's state and progress.
    jobUpdateLive(handle: string, state: string, progress: string): void;
    // JobFinish records a terminal state and its result.
    jobFinish(handle: string, state: string, output: string, spillPath: string, errMsg: string): void;
    // JobCountOutstanding returns how many non-terminal jobs ownerID holds.
    jobCountOutstanding(ownerID: string): number;
    // JobsMarkLost marks every still-running PLUGIN job lost and returns the
    // affected rows.
    jobsMarkLost(reason: string): Job[] | null;
    // JobsExpire marks every non-terminal job older than maxSeconds failed and
    // returns the affected rows. maxSeconds <= 0 disables it (returns null).
    jobsExpire(maxSeconds: number, reason: string): Job[] | null;
    // JobAdvance records one completed call of a tool job.
    jobAdvance(handle: string, cursor: string, progress: string, nextAt: Date): boolean;
    // JobsDueForCall returns the tool jobs whose next call is due now, oldest first.
    jobsDueForCall(): Job[] | null;
    // JobsResumable returns the non-terminal tool jobs, oldest first.
    jobsResumable(): Job[] | null;
    // JobsCountRunning returns how many non-terminal jobs exist across every owner.
    jobsCountRunning(): number;
    // execReturning runs an UPDATE … RETURNING and collects every row.
    execReturning(query: string, ...args: unknown[]): Job[] | null;
    // queryJobs runs a SELECT over jobs and scans every row.
    queryJobs(query: string, ...args: unknown[]): Job[] | null;
  }
}

// JobCreate records a newly started job.
patchClass(() => Store, "jobCreate", function (this: Store, j: Job): void {
  // Go's zero string is "" and takes the default; an omitted optional field
  // (undefined) is that same zero value here.
  const backend = (j.backend ?? "") === "" ? JobBackendPlugin : j.backend;
  this.db.exec(
    `INSERT INTO jobs(handle, backend, plugin, tool, backend_ref, owner_id, state, ack, args, cursor)
		 VALUES(?,?,?,?,?,?,?,?,?,?)`,
    j.handle,
    backend,
    j.plugin,
    j.tool,
    j.backend_ref,
    j.owner_id,
    j.state,
    j.ack ?? "", // Go zero string binds ""
    j.args ?? "",
    j.cursor ?? "",
  );
});

// JobGet returns the job with handle, or (…, false) if none exists.
patchClass(() => Store, "jobGet", function (this: Store, handle: string): [Job, boolean] {
  let j: Job;
  try {
    j = scanJob(this.db.queryRow(`SELECT ` + jobColumns + ` FROM jobs WHERE handle = ?`, handle));
  } catch (e) {
    if (e === ErrNoRows) return [zeroJob(), false];
    throw e;
  }
  return [j, true];
});

// JobsRunning returns every job still being polled (non-terminal), across
// all owners — the sweeper's work list.
patchClass(() => Store, "jobsRunning", function (this: Store,): Job[] | null {
  return this.queryJobs(
    `SELECT ` +
      jobColumns +
      `
		 FROM jobs WHERE state NOT IN ('done','failed','cancelled','lost')
		 ORDER BY created_at`,
  );
});

// JobSummary is a compact view of an outstanding job for the context
// builder and job_list: enough to name it and show how long it has been running,
// without its (possibly large) result. AgeSeconds is computed at query time.
export interface JobSummary {
  handle: string;
  tool: string;
  state: string;
  progress?: string;
  age_seconds: number;
}

// JobsDueForPoll returns the non-terminal jobs the sweeper should poll
// now, applying an age-based backoff (docs/plugin-capabilities.md §5): a job
// younger than youngWindowSeconds is due every baseSeconds, an older one every
// backoffSeconds. updated_at is the last-poll time (each poll refreshes it), so a
// job not yet due is simply skipped this tick.
patchClass(() => Store, "jobsDueForPoll", function (this: Store, baseSeconds: number, backoffSeconds: number, youngWindowSeconds: number): Job[] | null {
  // The backoff is expressed as three cutoff instants computed here rather than
  // as interval arithmetic in SQL. The CASE now picks between two literal
  // cutoffs instead of two intervals, which keeps the whole predicate a plain
  // string comparison against an indexable column. The semantics are unchanged.
  const now = new Date();
  const cutoff = (sec: number): string => writeTime(new Date(now.getTime() - sec * 1000));
  return this.queryJobs(
    `SELECT ` +
      jobColumns +
      `
		 FROM jobs
		 WHERE backend = 'plugin' AND state NOT IN ('done','failed','cancelled','lost')
		   AND updated_at < (CASE WHEN created_at > ? THEN ? ELSE ? END)
		 ORDER BY created_at`,
    cutoff(youngWindowSeconds),
    cutoff(baseSeconds),
    cutoff(backoffSeconds),
  );
});

// JobsOutstandingSummary returns ownerID's non-terminal jobs, oldest
// first — what the context builder surfaces and job_list reports.
patchClass(() => Store, "jobsOutstandingSummary", function (this: Store, ownerID: string): JobSummary[] | null {
  const rows = this.db.query(
    `SELECT handle, tool, state, progress, created_at
		 FROM jobs
		 WHERE owner_id = ? AND state NOT IN ('done','failed','cancelled','lost')
		 ORDER BY created_at`,
    ownerID,
  );
  // AgeSeconds is derived here rather than in SQL, from a single `now` for the
  // whole result set — so two jobs created a microsecond apart cannot report
  // ages that disagree about their ordering. Clamped at 0 against clock skew.
  const now = new Date();
  let out: JobSummary[] | null = null;
  while (rows.next()) {
    const [handle, tool, state, progress, createdAt] = rows.scan() as [string, string, string, string, string];
    const s: JobSummary = { handle, tool, state, progress, age_seconds: 0 };
    const t = parseStoredTime(createdAt);
    if (!Number.isNaN(t.getTime())) {
      // Go: int(now.Sub(t).Seconds()), clamped at 0
      const age = Math.floor((now.getTime() - t.getTime()) / 1000);
      if (age > 0) {
        s.age_seconds = age;
      }
    }
    (out ??= []).push(s);
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return out;
});

// JobUpdateLive updates a still-running job's state and progress. It never
// touches a terminal row (a late poll cannot resurrect a finished job).
patchClass(() => Store, "jobUpdateLive", function (this: Store, handle: string, state: string, progress: string): void {
  this.db.exec(
    `UPDATE jobs SET state=?, progress=?, updated_at=?
		 WHERE handle=? AND state NOT IN ('done','failed','cancelled','lost')`,
    state,
    progress,
    nowText(),
    handle,
  );
});

// JobFinish records a terminal state and its result. output/spillPath/errMsg
// are the caller's already cap-or-spilled values. It is idempotent-safe: a row
// already terminal is left unchanged.
patchClass(() => Store, "jobFinish", function (this: Store, handle: string, state: string, output: string, spillPath: string, errMsg: string): void {
  // One timestamp bound twice, so finished_at and updated_at are exactly equal
  // as a single now() within a statement guaranteed.
  const ts = nowText();
  this.db.exec(
    `UPDATE jobs
		 SET state=?, output=?, spill_path=?, error=?, finished_at=?, updated_at=?
		 WHERE handle=? AND state NOT IN ('done','failed','cancelled','lost')`,
    state,
    output,
    spillPath,
    errMsg,
    ts,
    ts,
    handle,
  );
});

// JobCountOutstanding returns how many non-terminal jobs ownerID holds —
// the admission check for max_jobs_per_conversation.
patchClass(() => Store, "jobCountOutstanding", function (this: Store, ownerID: string): number {
  const [n] = this.db
    .queryRow(
      `SELECT count(*) FROM jobs
		 WHERE owner_id = ? AND state NOT IN ('done','failed','cancelled','lost')`,
      ownerID,
    )
    .scan() as [number];
  return n;
});

// JobsMarkLost marks every still-running PLUGIN job lost with a reason and
// returns the affected rows. Run at boot: such a job lives inside a plugin
// process, so any row still running belongs to a plugin the previous daemon left
// behind and can no longer be reached (docs/plugin-capabilities.md §5).
//
// Tool jobs are deliberately excluded. Their whole live state is the cursor on
// the row, so there is nothing unreachable about them — they resume
// (JobsResumable). `lost` is a plugin-backend state.
patchClass(() => Store, "jobsMarkLost", function (this: Store, reason: string): Job[] | null {
  const ts = nowText();
  return this.execReturning(
    `UPDATE jobs SET state='lost', error=?, finished_at=?, updated_at=?
		 WHERE backend = 'plugin' AND state NOT IN ('done','failed','cancelled','lost')
		 RETURNING ` +
      jobColumns,
    reason,
    ts,
    ts,
  );
});

// JobsExpire marks every non-terminal job older than maxSeconds failed with
// reason and returns the affected rows, so the sweeper can attempt a cancel and
// notify the owner. maxSeconds <= 0 disables it (returns no rows).
patchClass(() => Store, "jobsExpire", function (this: Store, maxSeconds: number, reason: string): Job[] | null {
  if (maxSeconds <= 0) {
    return null;
  }
  const ts = nowText();
  return this.execReturning(
    `UPDATE jobs SET state='failed', error=?, finished_at=?, updated_at=?
		 WHERE state NOT IN ('done','failed','cancelled','lost')
		   AND created_at < ?
		 RETURNING ` + jobColumns,
    reason,
    ts,
    ts,
    writeTime(new Date(Date.now() - maxSeconds * 1000)),
  );
});

// execReturning runs an UPDATE … RETURNING and collects every row.
//
// Unlike queryJobs it never abandons the sql.Rows partway through. SQLite
// applies a RETURNING statement's changes incrementally as rows are stepped, so
// returning early on a scan error would leave the update half-applied — where a
// server-side engine would have completed it before streaming anything. Drain
// first, report after.
patchClass(() => Store, "execReturning", function (this: Store, query: string, ...args: unknown[]): Job[] | null {
  const rows = this.db.query(query, ...args);
  let jobs: Job[] | null = null;
  let firstErr: unknown = null;
  while (rows.next()) {
    try {
      (jobs ??= []).push(scanJob(rows));
    } catch (err) {
      if (firstErr === null) {
        firstErr = err;
      }
      continue;
    }
  }
  const rowsErr = rows.err();
  rows.close();
  // Go returns (jobs, rows.Err()) then (jobs, firstErr): a scan error surfaces
  // only after the rows are fully drained, and callers bail on any error anyway.
  if (rowsErr) throw rowsErr;
  if (firstErr !== null) throw firstErr;
  return jobs;
});

patchClass(() => Store, "queryJobs", function (this: Store, query: string, ...args: unknown[]): Job[] | null {
  const rows = this.db.query(query, ...args);
  let jobs: Job[] | null = null;
  while (rows.next()) {
    (jobs ??= []).push(scanJob(rows));
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return jobs;
});

// JobAdvance records one completed call of a tool job: the cursor it returned,
// the progress line it reported, and the call it just spent.
//
// It refuses a terminal row for the same reason JobUpdateLive does — a call that
// finishes after a cancel must not resurrect the job — and it reports whether it
// took, so the driver can tell "cancelled underneath me" from "advanced".
patchClass(() => Store, "jobAdvance", function (this: Store, handle: string, cursor: string, progress: string, nextAt: Date): boolean {
  const res = this.db.exec(
    `UPDATE jobs SET cursor=?, progress=?, calls=calls+1, next_at=?, updated_at=?
		 WHERE handle=? AND state NOT IN ('done','failed','cancelled','lost')`,
    cursor,
    progress,
    writeTime(nextAt),
    nowText(),
    handle,
  );
  return res.rowsAffected() > 0;
});

// JobsDueForCall returns the tool jobs whose next call is due now, oldest first.
//
// Unlike JobsDueForPoll this applies no backoff, and the difference is not an
// oversight. For a plugin the sweeper polls work someone else is doing, so
// asking less often as a job ages costs nothing; for a tool the call IS the
// work, and backing it off would simply make the job slower than the tool asked
// to be.
patchClass(() => Store, "jobsDueForCall", function (this: Store,): Job[] | null {
  return this.queryJobs(
    `SELECT ` +
      jobColumns +
      `
		 FROM jobs
		 WHERE backend = ? AND state NOT IN ('done','failed','cancelled','lost')
		   AND (next_at = '' OR next_at <= ?)
		 ORDER BY created_at`,
    JobBackendTool,
    nowText(),
  );
});

// JobsResumable returns the non-terminal tool jobs, oldest first.
//
// This is the tool backend's answer to JobsMarkLost. A plugin job cannot survive
// a restart — it lived as a goroutine in a process this daemon did not start — but
// a tool job's entire live state is its cursor, in this row, so the sweeper simply
// makes the next call. Nothing here is marked lost.
patchClass(() => Store, "jobsResumable", function (this: Store,): Job[] | null {
  return this.queryJobs(
    `SELECT ` +
      jobColumns +
      `
		 FROM jobs
		 WHERE backend = ? AND state NOT IN ('done','failed','cancelled','lost')
		 ORDER BY created_at`,
    JobBackendTool,
  );
});

// JobsCountRunning returns how many non-terminal jobs exist across every owner.
//
// The daemon-wide admission check, distinct from JobCountOutstanding's per-owner
// one. It matters more since the tool backend landed: a plugin job is work
// someone else's process performs, but a tool job is work *this* daemon does, so
// the total is a real resource and not just a tidiness concern.
patchClass(() => Store, "jobsCountRunning", function (this: Store,): number {
  const [n] = this.db
    .queryRow(`SELECT count(*) FROM jobs WHERE state NOT IN ('done','failed','cancelled','lost')`)
    .scan() as [number];
  return n;
});
