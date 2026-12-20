// Ported from internal/memory/sessions.go.
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern).
import { ErrNoRows, Store, errorMessage } from "./db.js";
import { parseStoredTime } from "./time.js";
import "./conversations.js"; // installs conversationNameLoad, called by sessionList
import { patchClass } from "../util/patch.js";

// SessionSummary is one session as `nine sessions` lists it.
//
// Wire type: property names are the json tag names.
//
// Protected marks a session the retention reaper must never take: one that is
// still someone's job to run. See SessionsReapable for what that means and why
// it is decided here rather than by the caller.
export interface SessionSummary {
  id: string;
  name?: string;
  status: string;
  created_at?: string;
  updated_at?: string;
  age_seconds: number;
  protected?: boolean;
  // Events is how many journal rows the session still has — a rough measure of
  // how much would be lost, shown so `nine session delete` is an informed
  // decision rather than a blind one.
  events?: number;
}

// SessionDeleteCounts reports what a cascade removed, per table. It exists so a
// deletion can be logged and printed in full: "deleted session X" is not an
// auditable statement, and this is the one operation in Nine that destroys
// history.
//
// Wire type: property names are the json tag names.
export class SessionDeleteCounts {
  conversations = 0;
  events = 0;
  notifications = 0;
  user_notifications = 0;
  related = 0;
  human_requests = 0;
  interactive = 0;
  tool_state = 0;
  jobs = 0;

  // Total is every row the cascade removed.
  total(): number {
    return (
      this.conversations +
      this.events +
      this.notifications +
      this.user_notifications +
      this.related +
      this.human_requests +
      this.interactive +
      this.tool_state +
      this.jobs
    );
  }
}

declare module "./db.js" {
  interface Store {
    // SessionList returns every session, most recently active first.
    sessionList(): SessionSummary[] | null;
    // SessionGet returns one session's summary, or (null, false).
    sessionGet(id: string): [SessionSummary | null, boolean];
    // SessionsReapable returns the sessions older than maxAgeMs that the
    // retention sweep may delete. (maxAge is a Go time.Duration, in
    // milliseconds here.)
    sessionsReapable(maxAgeMs: number): SessionSummary[] | null;
    // SessionDelete removes a session and everything keyed to it, in one
    // transaction, and reports what it took.
    sessionDelete(id: string): SessionDeleteCounts;
    // SessionExists reports whether a conversation row exists for id.
    sessionExists(id: string): boolean;
  }
}

// SessionList returns every session, most recently active first.
patchClass(() => Store, "sessionList", function (this: Store,): SessionSummary[] | null {
  const rows = this.db.query(
    `SELECT c.id, c.status, c.created_at, c.updated_at,
	        (SELECT count(*) FROM session_events e WHERE e.agent_id = c.id),
	        (SELECT count(*) FROM goals g
	           WHERE g.id = c.id AND g.status = 'active'),
	        (SELECT count(*) FROM processes p WHERE p.session_id = c.id)
	   FROM conversations c
	  ORDER BY c.updated_at DESC, c.id`,
  );

  // One `now` for the whole result set, so two sessions touched a microsecond
  // apart cannot report ages that disagree about their ordering.
  const now = new Date();
  let out: SessionSummary[] | null = null;
  while (rows.next()) {
    const [id, status, createdAt, updatedAt, events, activeGoal, processes] = rows.scan() as [
      string,
      string,
      string,
      string,
      number,
      number,
      number,
    ];
    const sum: SessionSummary = {
      id,
      status,
      created_at: createdAt === "" ? undefined : createdAt, // omitempty
      updated_at: updatedAt === "" ? undefined : updatedAt, // omitempty
      age_seconds: 0,
      events: events === 0 ? undefined : events, // omitempty
      // omitempty: false and "" are dropped on marshal, modeled as undefined
      protected: activeGoal > 0 || processes > 0 ? true : undefined,
    };
    const t = parseStoredTime(sum.updated_at ?? "");
    if (!Number.isNaN(t.getTime())) {
      // Go: !t.IsZero()
      const age = Math.trunc((now.getTime() - t.getTime()) / 1000); // int(now.Sub(t).Seconds())
      if (age > 0) {
        sum.age_seconds = age;
      }
    }
    const name = this.conversationNameLoad(sum.id);
    sum.name = name === "" ? undefined : name; // omitempty
    (out ??= []).push(sum);
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return out;
});

// SessionGet returns one session's summary, or (null, false).
patchClass(() => Store, "sessionGet", function (this: Store, id: string): [SessionSummary | null, boolean] {
  const all = this.sessionList() ?? [];
  for (const sum of all) {
    if (sum.id === id) {
      return [sum, true];
    }
  }
  return [null, false];
});

// SessionsReapable returns the sessions older than maxAgeMs that the retention
// sweep may delete. maxAgeMs <= 0 returns nothing (retention disabled).
//
// **Age is measured from last activity, not creation.** A session that has been
// running for a year and was used this morning is not stale; one created this
// morning and abandoned is not old enough. `updated_at` is what moves on a turn.
//
// Two kinds of session are **never** returned, and this is the part that makes
// automatic deletion safe to switch on:
//
//   - one whose id matches an **active goal**. A pursue session's id *is* its
//     goal id, so this is an exact test, not a heuristic.
//   - one a **process drives** (adr/process-sessions.md). That covers standing
//     agents declared in nine.toml, self-reflection, and every other process
//     session, stopped ones included: a stopped process can be started again.
//
// Both are idle by design: a standing agent that wakes weekly looks stale after
// ten days precisely because it is working correctly. Reaping either would
// silently dismantle configured behaviour, which is the failure this exclusion
// exists to prevent.
patchClass(() => Store, "sessionsReapable", function (this: Store, maxAgeMs: number): SessionSummary[] | null {
  if (maxAgeMs <= 0) {
    return null;
  }
  const all = this.sessionList() ?? [];
  const cutoff = Math.trunc(maxAgeMs / 1000); // int(maxAge.Seconds())
  let out: SessionSummary[] | null = null;
  for (const sum of all) {
    if (sum.protected === true || sum.age_seconds < cutoff) {
      continue;
    }
    // (Go tests sum.Protected; undefined here means false.)
    (out ??= []).push(sum);
  }
  return out;
});

// SessionDelete removes a session and everything keyed to it, in one
// transaction, and reports what it took.
//
// This is the only operation in Nine that destroys history rather than bounding
// it, so two properties are deliberate. It is **all or nothing** — a partial
// cascade would leave journal rows pointing at a conversation that no longer
// exists, which is worse than either outcome. And it **reports every count**, so
// the deletion can be logged in full rather than as a bare "deleted".
//
// Tool state is removed for the *conversation* scope only: a `scope_key` of the
// session id. Tool-scoped state (`scope_key = ”`) is shared across every caller
// and is nobody's session to delete (removed with the toolvm, adr/modular_nine.md 9.10).
//
// A non-terminal job owned by this session is removed with it, which for the
// tool backend *is* the cancellation: the sweeper finds no row and makes no
// further call. A plugin job's goroutine lives in another process and cannot be
// stopped from here — the runtime attempts that before calling this.
patchClass(() => Store, "sessionDelete", function (this: Store, id: string): SessionDeleteCounts {
  const c = new SessionDeleteCounts();
  if (id === "") {
    throw new Error("session id is required");
  }

  const tx = this.db.beginWrite();
  try {
    const steps: { set: (n: number) => void; query: string; args: unknown[] }[] = [
      { set: (n) => (c.events = n), query: `DELETE FROM session_events WHERE agent_id = ?`, args: [id] },
      {
        set: (n) => (c.notifications = n),
        query: `DELETE FROM notifications WHERE conversation_id = ?`,
        args: [id],
      },
      {
        set: (n) => (c.user_notifications = n),
        query: `DELETE FROM user_notifications WHERE agent_id = ?`,
        args: [id],
      },
      // Both directions: a link is symmetric in meaning even though the primary
      // key is ordered, so leaving the mirror row would dangle.
      {
        set: (n) => (c.related = n),
        query: `DELETE FROM related_sessions WHERE agent_id = ? OR related_agent_id = ?`,
        args: [id, id],
      },
      { set: (n) => (c.human_requests = n), query: `DELETE FROM human_requests WHERE agent_id = ?`, args: [id] },
      { set: (n) => (c.interactive = n), query: `DELETE FROM interactive_sessions WHERE id = ?`, args: [id] },
      { set: (n) => (c.tool_state = n), query: `DELETE FROM tool_state WHERE scope_key = ?`, args: [id] },
      { set: (n) => (c.jobs = n), query: `DELETE FROM jobs WHERE owner_id = ?`, args: [id] },
      { set: (n) => (c.conversations = n), query: `DELETE FROM conversations WHERE id = ?`, args: [id] },
    ];
    for (const st of steps) {
      let res;
      try {
        res = tx.exec(st.query, ...st.args);
      } catch (e) {
        throw new Error(`session delete ${id}: ${errorMessage(e)}`);
      }
      st.set(res.rowsAffected());
    }

    // The display name lives in kv under a per-session key rather than on the
    // conversation row, so it needs removing by hand or it outlives its session.
    try {
      tx.exec(`DELETE FROM kv WHERE key = ?`, "name:" + id);
    } catch (e) {
      throw new Error(`session delete ${id}: ${errorMessage(e)}`);
    }

    tx.commit();
  } finally {
    tx.rollback(); // no-op once Commit succeeds (Go's deferred tx.Rollback)
  }
  return c;
});

// SessionExists reports whether a conversation row exists for id.
patchClass(() => Store, "sessionExists", function (this: Store, id: string): boolean {
  try {
    this.db.queryRow(`SELECT 1 FROM conversations WHERE id = ?`, id).scan();
    return true;
  } catch (e) {
    if (e === ErrNoRows) return false;
    throw e;
  }
});
