// Port of internal/runtime/journal_follow.go.
//
// Following the journal (spec/contracts/wire-protocol.md, journal_follow).
//
// A follower reads the whole journal forward from a seq, the way a subscriber
// does, but for a client: the API server's GET /api/v1/events. It reads the
// store, not the sink's queue, so what it sends is exactly what trace and
// replay read later, and a follower that drops and returns with its last seq
// misses nothing still in the journal.
//
// The Daemon methods that live in the Go file (JournalWritten, followJournal,
// handleListHumanRequests) are thin wrappers on Daemon in daemon.ts delegating
// to the exported daemon* functions here: importing the Daemon class value at
// module scope here would hit a TDZ error under the daemon ↔ journal_follow
// import cycle.
import type { Socket } from "node:net";

import * as protocol from "../protocol/index.js";
import type { SessionEvent } from "../memory/events.js";
import { errorMessage } from "../memory/db.js";
import type { Daemon, MsgEncoder } from "./daemon.js";

// followBatch is how many events one journal_follow message carries at most.
const followBatch = 256;
// followMaxTail bounds the backlog a new follower may ask for.
const followMaxTail = 1000;
// followMaxBacklog is how far behind a returning follower may resume. A
// client further back reloads what it shows (a reset) rather than replaying
// a day of journal it will mostly discard.
const followMaxBacklog = 10000;
// followPollMs is the fallback wake when no journal write rang the bell, for
// a store that was not given the hook.
const followPollMs = 1000; // Go: followPoll = time.Second

// bell wakes every waiter on it. A waiter takes the promise before it reads,
// then waits on it after, so a ring between the two is not lost. Both methods
// are synchronous: the check-and-set is atomic in JS (Go guards it with a
// mutex), and ring must never block — it is called from inside store writes.
export class bell {
  private p: Promise<void> | null = null;
  private resolve: (() => void) | null = null;

  // wait returns a promise resolved by the next ring (immediately if this call
  // took the promise a ring is about to resolve).
  wait(): Promise<void> {
    if (this.p === null) {
      this.p = new Promise<void>((res) => {
        this.resolve = res;
      });
    }
    return this.p;
  }

  ring(): void {
    if (this.p !== null) {
      this.resolve?.();
      this.p = null;
      this.resolve = null;
    }
  }
}

// daemonJournalWritten is Daemon.JournalWritten: it wakes the journal's
// followers. The store calls it after every journal write (memory
// Store.onJournal); it never blocks and takes no daemon lock, so it is safe
// from inside any handler.
export function daemonJournalWritten(d: Daemon): void {
  d.journalBell.ring();
}

// followStart decides where a follower's feed starts. after is the last seq the
// client has (0: none), tail the backlog a new client asks for; oldest and
// latest are the journal's bounds (memory Store.sessionEventsBounds). reset is
// true when after cannot be honoured, and the feed then starts from now.
export function followStart(after: number, tail: number, oldest: number, latest: number): [start: number, reset: boolean] {
  if (after <= 0) {
    tail = Math.min(Math.max(tail, 0), followMaxTail);
    let start = Math.max(latest - tail, 0);
    if (oldest > 0) {
      start = Math.max(start, oldest - 1);
    }
    return [start, false];
  }
  if (after > latest) {
    // A seq this journal never assigned: another database, or one restored
    // from a backup.
    return [latest, true];
  }
  if (after < latest && (oldest === 0 || after < oldest - 1)) {
    // Events the client has not seen were scrubbed.
    return [latest, true];
  }
  if (latest - after > followMaxBacklog) {
    return [latest, true];
  }
  return [after, false];
}

// aborted resolves when signal aborts (never, for undefined = context.Background()).
function aborted(signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return new Promise<void>(() => {});
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((res) => signal.addEventListener("abort", () => res(), { once: true }));
}

// daemonFollowJournal is Daemon.followJournal: it sends the journal to conn
// from where followStart says until the client hangs up or the daemon shuts
// down. It owns conn and closes it on return, as watch does.
export async function daemonFollowJournal(
  d: Daemon,
  signal: AbortSignal | undefined,
  conn: Socket,
  enc: MsgEncoder,
  after: number,
  tail: number,
): Promise<void> {
  try {
    if (d.store === null) {
      enc.encode(protocol.newErrorMsg("journal not available"));
      return;
    }
    const [oldest, latest] = d.store.sessionEventsBounds();
    const [cursor0, reset] = followStart(after, tail, oldest, latest);
    let cursor = cursor0;
    const ack: protocol.Msg = { type: protocol.TypeJournalFollow, after: cursor };
    if (reset) {
      ack.status = protocol.StatusJournalReset;
    }
    if (!enc.encode(ack)) {
      return;
    }

    // io.Copy(io.Discard, conn) in a goroutine: drain the socket in the
    // background; when the client hangs up, gone resolves.
    const gone = new Promise<void>((res) => {
      conn.on("data", () => {}); // discard
      const done = () => res();
      conn.once("end", done);
      conn.once("close", done);
      conn.once("error", done);
    });

    // Created once so the abort listener is not re-registered every round.
    const abortP = aborted(signal);
    for (;;) {
      // A waiter takes the promise before it reads, then waits on it after, so
      // a ring between the two is not lost.
      const rung = d.journalBell.wait();
      for (;;) {
        const evs = d.store.sessionEventsAfter(cursor, followBatch);
        if (evs === null || evs.length === 0) {
          break;
        }
        if (!enc.encode(journalBatch(evs))) {
          return;
        }
        cursor = evs[evs.length - 1]!.seq ?? cursor;
        if (evs.length < followBatch) {
          break;
        }
      }
      // select { <-rung; <-tick.C; <-gone; <-ctx.Done() }
      // The poll fallback is a fresh timeout per round (Go uses a 1s ticker;
      // both guarantee a wake within followPoll when no ring comes).
      const outcome = await Promise.race([
        rung.then(() => "rung" as const),
        new Promise<"tick">((res) => setTimeout(() => res("tick"), followPollMs)),
        gone.then(() => "gone" as const),
        abortP.then(() => "abort" as const),
      ]);
      if (outcome === "gone" || outcome === "abort") {
        return;
      }
    }
  } finally {
    conn.end(); // defer conn.Close()
  }
}

export function journalBatch(evs: SessionEvent[]): protocol.Msg {
  const out: protocol.JournalEvent[] = evs.map((e) => {
    const je: protocol.JournalEvent = {
      seq: e.seq ?? 0,
      agent_id: e.agent_id,
      turn: e.turn ?? 0,
      span_id: e.span_id,
      type: e.type,
      ts: e.ts ? e.ts.toISOString() : "", // Go marshals time.Time as RFC3339
      payload: e.payload,
    };
    // parent_span_id is omitempty on the wire: leave it unset when empty.
    if (e.parent_span_id) je.parent_span_id = e.parent_span_id;
    return je;
  });
  return protocol.newTextMsg(protocol.TypeJournalFollow, JSON.stringify(out));
}

// daemonHandleListHumanRequests is Daemon.handleListHumanRequests: it returns
// the ask_human questions still waiting.
export function daemonHandleListHumanRequests(d: Daemon, enc: MsgEncoder): void {
  if (d.store === null) {
    enc.encode(protocol.newTextMsg(protocol.TypeListHumanRequests, `[]`));
    return;
  }
  let rows;
  try {
    rows = d.store.humanRequestListPending();
  } catch (err) {
    enc.encode(protocol.newErrorMsg(errorMessage(err)));
    return;
  }
  const out: protocol.PendingQuestion[] = rows.map((r) => ({
    id: r.id,
    agent_id: r.agent_id,
    question: r.question,
    options: r.options,
    created_at: r.created_at,
    expires_at: r.expires_at.toISOString(), // Go marshals time.Time as RFC3339
  }));
  enc.encode(protocol.newTextMsg(protocol.TypeListHumanRequests, JSON.stringify(out)));
}
