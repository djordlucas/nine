// Ported from internal/memory/hitl.go.
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern).
import { ErrNoRows, Store } from "./db.js";
import { EvHumanInputAnswered, EvHumanInputRequested, EvHumanInputTimedOut } from "./journal_state.js";
import { patchClass } from "../util/patch.js";

// rfc3339 renders t the way Go's t.UTC().Format(time.RFC3339) does: RFC3339 in
// UTC with no fractional seconds.
function rfc3339(t: Date): string {
  return t.toISOString().replace(/\.\d{3}Z$/, "Z");
}

// HumanRequest is one row from the human_requests table — a pending,
// answered, or timed-out request for human input raised by an interactive
// session's ask_human tool or an approval gate.
//
// Wire type: property names are the json tag names. expires_at is a time.Time in
// Go: a Date in memory, an RFC3339 string on the wire.
export interface HumanRequest {
  id: string;
  agent_id: string;
  question: string;
  options?: string[];
  status: string; // pending | answered | timed_out
  answer?: string;
  created_at: string;
  answered_at?: string;
  expires_at: Date;
}

declare module "./db.js" {
  interface Store {
    // HumanRequestCreate inserts a new pending request. options is stored as a
    // JSON array (NULL when empty). Times are stored as RFC3339 strings.
    humanRequestCreate(id: string, agentID: string, question: string, options: string[] | null, expiresAt: Date): void;
    // HumanRequestGetPending returns the most recent pending request for
    // agentID, or null if none is pending.
    humanRequestGetPending(agentID: string): HumanRequest | null;
    // HumanRequestListPending returns every request still waiting for an
    // answer, oldest first.
    humanRequestListPending(): HumanRequest[];
    // HumanRequestAnswer marks a request answered, recording the answer and time.
    humanRequestAnswer(id: string, answer: string): void;
    // HumanRequestMarkTimedOut marks a request timed_out.
    humanRequestMarkTimedOut(id: string): void;
    // HumanRequestExpireStale marks every pending request whose expires_at is
    // at or before now as timed_out. Called once at daemon startup.
    humanRequestExpireStale(now: Date): void;
    // InteractiveSessionAdd records id as an interactive session. Idempotent.
    interactiveSessionAdd(id: string): void;
    // InteractiveSessionExists reports whether id was started interactively.
    interactiveSessionExists(id: string): boolean;
  }
}

// HumanRequestCreate inserts a new pending request. options is stored as a
// JSON array (NULL when empty). Times are stored as RFC3339 strings.
patchClass(() => Store, "humanRequestCreate", function (this: Store,
  id: string,
  agentID: string,
  question: string,
  options: string[] | null,
  expiresAt: Date,
): void {
  let opts: string | null = null; // sql.NullString: NULL when there are no options
  if (options !== null && options.length > 0) {
    opts = JSON.stringify(options);
  }
  this.db.exec(
    `INSERT INTO human_requests(id, agent_id, question, options, status, created_at, expires_at)
		 VALUES(?,?,?,?,'pending',?,?)`,
    id,
    agentID,
    question,
    opts,
    rfc3339(new Date()),
    rfc3339(expiresAt),
  );
  this.journalState(agentID, EvHumanInputRequested, {
    id,
    question,
    options,
    expires_at: rfc3339(expiresAt),
  });
});

// HumanRequestGetPending returns the most recent pending request for agentID,
// or null if none is pending.
patchClass(() => Store, "humanRequestGetPending", function (this: Store, agentID: string): HumanRequest | null {
  return scanHumanRequest(
    this.db.queryRow(
      `SELECT id, agent_id, question, options, status, answer, created_at, answered_at, expires_at
		 FROM human_requests
		 WHERE agent_id = ? AND status = 'pending'
		 ORDER BY created_at DESC
		 LIMIT 1`,
      agentID,
    ),
  );
});

// HumanRequestListPending returns every request still waiting for an answer,
// oldest first. One past its deadline is left out: its session has stopped
// waiting, and the row is marked timed_out at the next boot.
patchClass(() => Store, "humanRequestListPending", function (this: Store,): HumanRequest[] {
  const rows = this.db.query(
    `SELECT id, agent_id, question, options, status, answer, created_at, answered_at, expires_at
		 FROM human_requests
		 WHERE status = 'pending' AND expires_at > ?
		 ORDER BY created_at ASC, id ASC`,
    rfc3339(new Date()),
  );
  // Go initializes out := []HumanRequest{} — a non-nil empty slice, so this
  // returns [] (not null) when nothing is pending.
  const out: HumanRequest[] = [];
  while (rows.next()) {
    const hr = scanHumanRequest(rows);
    if (hr === null) continue; // unreachable for Rows, which never raises ErrNoRows
    out.push(hr);
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return out;
});

// HumanRequestAnswer marks a request answered, recording the answer and time.
patchClass(() => Store, "humanRequestAnswer", function (this: Store, id: string, answer: string): void {
  let agentID: string;
  try {
    [agentID] = this.db
      .queryRow(
        `UPDATE human_requests
		 SET status = 'answered', answer = ?, answered_at = ?
		 WHERE id = ?
		 RETURNING agent_id`,
        answer,
        rfc3339(new Date()),
        id,
      )
      .scan() as [string];
  } catch (e) {
    if (e === ErrNoRows) return;
    throw e;
  }
  this.journalState(agentID, EvHumanInputAnswered, { id, answer });
});

// HumanRequestMarkTimedOut marks a request timed_out. Used on expiry,
// cancellation, or daemon shutdown.
patchClass(() => Store, "humanRequestMarkTimedOut", function (this: Store, id: string): void {
  let agentID: string;
  try {
    [agentID] = this.db
      .queryRow(
        `UPDATE human_requests SET status = 'timed_out' WHERE id = ? AND status = 'pending'
		 RETURNING agent_id`,
        id,
      )
      .scan() as [string];
  } catch (e) {
    if (e === ErrNoRows) return;
    throw e;
  }
  this.journalState(agentID, EvHumanInputTimedOut, { id });
});

// HumanRequestExpireStale marks every pending request whose expires_at is at or
// before now as timed_out. Called once at daemon startup.
patchClass(() => Store, "humanRequestExpireStale", function (this: Store, now: Date): void {
  const rows = this.db.query(
    `UPDATE human_requests SET status = 'timed_out'
		 WHERE status = 'pending' AND expires_at <= ?
		 RETURNING id, agent_id`,
    rfc3339(now),
  );
  const done: { id: string; agentID: string }[] = [];
  while (rows.next()) {
    const [id, agentID] = rows.scan() as [string, string];
    done.push({ id, agentID });
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  for (const e of done) {
    this.journalState(e.agentID, EvHumanInputTimedOut, { id: e.id });
  }
});

// InteractiveSessionAdd records agentID as an interactive session so the flag
// survives a daemon restart. Idempotent.
patchClass(() => Store, "interactiveSessionAdd", function (this: Store, id: string): void {
  this.db.exec(`INSERT INTO interactive_sessions(id) VALUES(?) ON CONFLICT (id) DO NOTHING`, id);
});

// InteractiveSessionExists reports whether agentID was started interactively.
patchClass(() => Store, "interactiveSessionExists", function (this: Store, id: string): boolean {
  try {
    this.db.queryRow(`SELECT 1 FROM interactive_sessions WHERE id = ?`, id).scan();
  } catch (e) {
    if (e === ErrNoRows) return false;
    throw e;
  }
  return true;
});

function scanHumanRequest(row: { scan(): unknown[] }): HumanRequest | null {
  let cols: unknown[];
  try {
    cols = row.scan();
  } catch (e) {
    if (e === ErrNoRows) return null;
    throw e;
  }
  const [id, agentID, question, opts, status, answer, createdAt, answeredAt, expiresAt] = cols as [
    string,
    string,
    string,
    string | null,
    string,
    string | null,
    string,
    string | null,
    string,
  ];
  const hr: HumanRequest = {
    id,
    agent_id: agentID,
    question,
    status,
    created_at: createdAt,
    // Go leaves ExpiresAt at the zero time.Time when the stored value does not
    // parse; the ported zero time is an Invalid Date (see parseStoredTime).
    expires_at: new Date(NaN),
  };
  if (opts !== null && opts !== "") {
    try {
      hr.options = JSON.parse(opts) as string[];
    } catch {
      // best-effort; absent options just render as none
    }
  }
  if (answer !== null) {
    hr.answer = answer;
  }
  if (answeredAt !== null) {
    hr.answered_at = answeredAt;
  }
  const t = new Date(expiresAt); // Go: time.Parse(time.RFC3339, expiresAt)
  if (!Number.isNaN(t.getTime())) {
    hr.expires_at = t;
  }
  return hr;
}
