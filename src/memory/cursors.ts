// Ported from internal/memory/cursors.go.
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern).
import { ErrNoRows, Store } from "./db.js";
import { parseStoredTime } from "./time.js";
import type { SessionEvent } from "./events.js";
import { patchClass } from "../util/patch.js";

// parsePayload reads a stored payload back: the parsed JSON value, or the raw
// text if it does not parse (same as events.ts).
function parsePayload(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

declare module "./db.js" {
  interface Store {
    // SessionEventsAfter returns up to limit events with seq > afterSeq, in seq
    // (causal) order across all agents.
    sessionEventsAfter(afterSeq: number, limit: number): SessionEvent[] | null;
    // EventCursorGet returns the last seq subscriberID has processed, or 0 if it has
    // no recorded cursor yet.
    eventCursorGet(subscriberID: string): number;
    // EventCursorSet persists subscriberID's cursor position (upsert).
    eventCursorSet(subscriberID: string, seq: number): void;
  }
}

// SessionEventsAfter returns up to limit events with seq > afterSeq, in seq
// (causal) order across all agents. It is the forward read path for cursor-based
// journal subscribers (adr/reactive-events.md §3); pass the last processed seq
// to get the next batch.
patchClass(() => Store, "sessionEventsAfter", function (this: Store, afterSeq: number, limit: number): SessionEvent[] | null {
  if (limit <= 0) {
    limit = 256;
  }
  const rows = this.db.query(
    `SELECT seq, agent_id, turn, span_id, parent_span_id, type, ts, payload
		 FROM session_events WHERE seq > ? ORDER BY seq LIMIT ?`,
    afterSeq,
    limit,
  );

  let evs: SessionEvent[] | null = null;
  while (rows.next()) {
    const [seq, agentID, turn, spanID, parent, type, ts, payload] = rows.scan() as [
      number,
      string,
      number,
      string,
      string | null,
      string,
      string,
      string,
    ];
    // ts is parsed explicitly rather than scanned straight into a Date.
    // The driver can be asked to convert TEXT columns automatically, but that
    // would make the store's behaviour depend on a DSN flag that differs
    // between the writer and the read-only CLI pool — two explicit parses are
    // better than that kind of action at a distance.
    (evs ??= []).push({
      seq,
      agent_id: agentID,
      turn,
      span_id: spanID,
      parent_span_id: parent ?? "", // sql.NullString: "" when NULL
      type,
      ts: parseStoredTime(ts),
      payload: parsePayload(payload),
    });
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return evs;
});

// EventCursorGet returns the last seq subscriberID has processed, or 0 if it has
// no recorded cursor yet.
patchClass(() => Store, "eventCursorGet", function (this: Store, subscriberID: string): number {
  try {
    const [seq] = this.db
      .queryRow(`SELECT seq FROM event_cursors WHERE subscriber_id = ?`, subscriberID)
      .scan() as [number];
    return seq;
  } catch (e) {
    if (e === ErrNoRows) return 0;
    throw e;
  }
});

// EventCursorSet persists subscriberID's cursor position (upsert).
patchClass(() => Store, "eventCursorSet", function (this: Store, subscriberID: string, seq: number): void {
  this.db.exec(
    `INSERT INTO event_cursors(subscriber_id, seq) VALUES(?, ?)
		 ON CONFLICT (subscriber_id) DO UPDATE SET seq = EXCLUDED.seq`,
    subscriberID,
    seq,
  );
});
