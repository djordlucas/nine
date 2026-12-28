// Ported from internal/memory/events.go.
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern).
import { ErrNoRows, Store } from "./db.js";
import { nowText, parseStoredTime, writeTime } from "./time.js";
import "./journal_state.js"; // installs journalWritten, called by sessionEventsAppend
import { patchClass } from "../util/patch.js";

// SessionEvent is one row of the append-only session execution journal
// (adr/event-log.md §6). It captures a single step of a session's execution —
// a turn boundary, an LLM request/response, a tool call, a context update, or a
// sub-agent lifecycle event — as a durable, causally-ordered record. Seq and TS
// are assigned by the database on insert — seq by the daemon-wide allocator
// when one is installed (see eventSeqAllocator), else by the store's own
// AUTOINCREMENT.
//
// Wire type: property names are the json tag names. ts is a Date in memory and
// JSON-marshals to an RFC3339 string, as Go's time.Time does; payload is a
// json.RawMessage in Go — unknown here, holding the parsed JSON value, which
// JSON.stringify re-embeds raw.
export interface SessionEvent {
  // seq/turn/ts are optional because append callers leave them at the Go zero
  // value (seq and ts are database-assigned on insert; turn 0 marks a
  // state-change event). Events read back from the journal always have them.
  seq?: number;
  agent_id: string;
  turn?: number;
  span_id: string;
  parent_span_id?: string;
  type: string;
  ts?: Date;
  payload?: unknown;
}

declare module "./db.js" {
  interface Store {
    // SessionEventsAppend inserts a batch of events in one round-trip.
    sessionEventsAppend(evs: SessionEvent[]): void;
    // SessionEventsScrub prunes the journal (keepTurns turns per agent,
    // maxAgeMs old) and returns the number of rows deleted.
    sessionEventsScrub(keepTurns: number, maxAgeMs: number): number;
    // LatestTurnResult returns the answer text of the most recent completed
    // turn for agentID, or "" if it has none.
    latestTurnResult(agentID: string): string;
    // LastEventSeq returns the seq of agentID's latest journaled event, or 0.
    lastEventSeq(agentID: string): number;
    // SessionAgents returns the distinct agent ids present in the journal, sorted.
    sessionAgents(): string[] | null;
    // SessionEventsByAgent returns every journaled event for agentID in causal
    // (seq) order.
    sessionEventsByAgent(agentID: string): SessionEvent[] | null;
  }
}

// payloadText renders an event's payload for storage: a string is raw JSON text
// already (Go's json.RawMessage bytes) and is stored as-is; anything else is
// stringified. An empty payload becomes "{}".
function payloadText(payload: unknown): string {
  if (payload === undefined || payload === null || payload === "") return "{}";
  return typeof payload === "string" ? payload : JSON.stringify(payload);
}

// eventSeqAllocator, when installed, hands out daemon-wide journal seqs for
// events that do not carry one. Under the per-agent layout (adr/
// agent-db-consolidation.md §6a) the journal's rows are stored in each
// agent's own database, so a per-file AUTOINCREMENT would order events only
// within one file; the daemon therefore assigns seqs from one registry
// counter, and the merged journal — the wire's journal_follow, the
// subscribers, trace and replay — keeps a single seq order across files. A
// store opened outside the daemon (the CLI) leaves it unset and keeps
// per-file seqs, which is what a single-file read always had.
export type eventSeqAllocator = (n: number) => number;

let seqAllocator: eventSeqAllocator | null = null;

// installEventSeqAllocator wires the daemon-wide seq source; the daemon sets
// it at boot, before any store is opened.
export function installEventSeqAllocator(fn: eventSeqAllocator | null): void {
  seqAllocator = fn;
}

// allocSeqs fills in seqs for the events of one batch that lack one: n
// consecutive values from the installed allocator. Returns null when there is
// no allocator (per-file AUTOINCREMENT stays in charge) or nothing to assign.
function allocSeqs(evs: SessionEvent[]): boolean {
  if (seqAllocator === null) {
    return false;
  }
  let missing = 0;
  for (const e of evs) {
    if (!e.seq) {
      missing++;
    }
  }
  if (missing === 0) {
    return false;
  }
  const first = seqAllocator(missing);
  let i = 0;
  for (const e of evs) {
    if (!e.seq) {
      e.seq = first + i;
      i++;
    }
  }
  return true;
}

// parsePayload reads a stored payload back: the parsed JSON value, or the raw
// text if it does not parse.
function parsePayload(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

// SessionEventsAppend inserts a batch of events in one round-trip. Seq is
// database-assigned and TS is stamped here; the passed values for those fields
// are ignored. An empty batch is a no-op.
patchClass(() => Store, "sessionEventsAppend", function (this: Store, evs: SessionEvent[]): void {
  if (evs.length === 0) return;
  allocSeqs(evs);
  let b = `INSERT INTO session_events(${evs.some((e) => e.seq) ? "seq, " : ""}agent_id, turn, span_id, parent_span_id, type, payload, ts) VALUES `;
  const args: unknown[] = [];
  // One timestamp for the whole batch rather than one per event: the previous
  // backend's now() was transaction time and constant across the multi-row
  // INSERT, and preserving that keeps within-batch ordering carried purely by
  // seq, which is what replay already assumes.
  const ts = nowText();
  const withSeq = evs.some((e) => e.seq);
  for (let i = 0; i < evs.length; i++) {
    if (i > 0) b += ",";
    b += withSeq ? "(?,?,?,?,?,?,?,?)" : "(?,?,?,?,?,?,?)";
    const e = evs[i]!;
    const parent = e.parent_span_id ? e.parent_span_id : null; // sql.NullString: NULL when ""
    if (withSeq) {
      args.push(e.seq ?? 0);
    }
    args.push(e.agent_id, e.turn ?? 0, e.span_id, parent, e.type, payloadText(e.payload), ts);
  }
  this.db.exec(b, ...args);
  this.journalWritten();
});

// SessionEventsScrub bounds journal growth (adr/event-log.md §9, v4). It prunes,
// per agent, every event that falls outside the most recent keepTurns turns, and
// (independently) every event older than maxAgeMs. A row is removed if it violates
// either bound. keepTurns <= 0 disables turn-based pruning; maxAgeMs <= 0 disables
// age-based pruning. Returns the total number of rows deleted. Intended to run at
// boot, like WorkflowScrub. (maxAge is a Go time.Duration, in milliseconds here.)
patchClass(() => Store, "sessionEventsScrub", function (this: Store, keepTurns: number, maxAgeMs: number): number {
  let total = 0;
  if (keepTurns > 0) {
    // Keep the last keepTurns turns per agent; drop everything below that.
    const res = this.db.exec(
      `DELETE FROM session_events
			 WHERE seq IN (
			   SELECT e.seq FROM session_events e
			   JOIN (SELECT agent_id, max(turn) AS mx FROM session_events GROUP BY agent_id) m
			     ON m.agent_id = e.agent_id
			   WHERE e.turn <= m.mx - ?)`,
      keepTurns,
    );
    total += res.rowsAffected();
  }
  if (maxAgeMs > 0) {
    const res = this.db.exec(`DELETE FROM session_events WHERE ts < ?`, writeTime(new Date(Date.now() - maxAgeMs)));
    total += res.rowsAffected();
  }
  return total;
});

// LatestTurnResult returns the answer text of the most recent completed turn
// (the last turn_end event) for agentID, or "" if it has none. It backs the
// related-session enrichment the context builder surfaces on a later turn
// (adr/reactive-events.md §5): a one-line gist of what a linked prior session
// concluded, so the surfaced link is meaningful rather than an opaque id.
patchClass(() => Store, "latestTurnResult", function (this: Store, agentID: string): string {
  let payload: string;
  try {
    [payload] = this.db
      .queryRow(
        `SELECT payload FROM session_events
		 WHERE agent_id = ? AND type = 'turn_end'
		 ORDER BY seq DESC LIMIT 1`,
        agentID,
      )
      .scan() as [string];
  } catch (e) {
    if (e === ErrNoRows) return "";
    throw e;
  }
  let p: { result?: string };
  try {
    p = JSON.parse(payload) as { result?: string };
  } catch {
    return ""; // malformed payload is not fatal to a turn
  }
  return (p.result ?? "").trim();
});

// LastEventSeq returns the seq of agentID's latest journaled event, or 0 when
// it has none.
patchClass(() => Store, "lastEventSeq", function (this: Store, agentID: string): number {
  const [seq] = this.db
    .queryRow(`SELECT max(seq) FROM session_events WHERE agent_id = ?`, agentID)
    .scan() as [number | null];
  return seq ?? 0; // sql.NullInt64: 0 when NULL
});

// SessionAgents returns the distinct agent ids present in the journal, sorted.
patchClass(() => Store, "sessionAgents", function (this: Store,): string[] | null {
  const rows = this.db.query(`SELECT DISTINCT agent_id FROM session_events ORDER BY agent_id`);
  let agents: string[] | null = null;
  while (rows.next()) {
    const [a] = rows.scan() as [string];
    (agents ??= []).push(a);
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return agents;
});

// SessionEventsByAgent returns every journaled event for agentID in causal
// (seq) order. It is the read path behind observational replay (adr/event-log.md
// §3, §10).
patchClass(() => Store, "sessionEventsByAgent", function (this: Store, agentID: string): SessionEvent[] | null {
  const rows = this.db.query(
    `SELECT seq, agent_id, turn, span_id, parent_span_id, type, ts, payload
		 FROM session_events WHERE agent_id = ? ORDER BY seq`,
    agentID,
  );
  let evs: SessionEvent[] | null = null;
  while (rows.next()) {
    const [seq, agentID2, turn, spanID, parent, type, ts, payload] = rows.scan() as [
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
      agent_id: agentID2,
      turn,
      span_id: spanID,
      parent_span_id: parent ?? "", // sql.NullString.String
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
