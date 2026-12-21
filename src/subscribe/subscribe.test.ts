import { describe, expect, it } from "vitest";
import type { SessionEvent } from "../memory/events.js";
import { newSubscription, type Handler, type Store } from "./subscribe.js";

// fakeStore is the journal subset a Subscription needs (Go's memtest.Open
// equivalent, without SQLite).
class fakeStore implements Store {
  events: SessionEvent[] = [];
  cursors = new Map<string, number>();

  append(...evs: Omit<SessionEvent, "seq">[]): void {
    for (const e of evs) this.events.push({ ...e, seq: this.events.length + 1 });
  }

  sessionEventsAfter(afterSeq: number, limit: number): SessionEvent[] {
    return this.events.filter((e) => (e.seq ?? 0) > afterSeq).slice(0, limit);
  }

  eventCursorGet(subscriberID: string): number {
    return this.cursors.get(subscriberID) ?? 0;
  }

  eventCursorSet(subscriberID: string, seq: number): void {
    this.cursors.set(subscriberID, seq);
  }
}

// recorder records the seqs it processes.
class recorder implements Handler {
  private seqs: number[] = [];
  constructor(
    private readonly id_: string,
    private readonly types_: string[] = [],
  ) {}
  id(): string {
    return this.id_;
  }
  types(): string[] {
    return this.types_;
  }
  handle(_signal: AbortSignal | undefined, ev: SessionEvent): null {
    this.seqs.push(ev.seq ?? 0);
    return null;
  }
  count(): number {
    return this.seqs.length;
  }
  snapshot(): number[] {
    return [...this.seqs];
  }
}

// waitFor polls until fn() is true or the deadline passes.
async function waitFor(fn: () => boolean): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("condition not met before deadline");
}

function baseEvent(turn: number, span: string, type: string): Omit<SessionEvent, "seq"> {
  return { agent_id: "a", turn, span_id: span, type };
}

describe("Subscription", () => {
  it("delivers in order and filters by type", async () => {
    const store = new fakeStore();
    store.append(
      baseEvent(1, "t1", "turn_start"),
      baseEvent(1, "t1", "tool_end"),
      baseEvent(1, "t1", "turn_end"),
      baseEvent(1, "t1", "tool_end"),
    );

    // Only tool_end events; expect 2 of the 4.
    const h = new recorder("sub-filter", ["tool_end"]);
    const sub = newSubscription(store, h);
    const ctl = new AbortController();
    void sub.run(ctl.signal);
    sub.notify();

    await waitFor(() => h.count() === 2);
    const got = h.snapshot();
    expect(got[1]!).toBeGreaterThan(got[0]!);

    // Cursor advanced past every event (including filtered-out ones).
    await waitFor(() => {
      const c = store.eventCursorGet("sub-filter");
      const last = store.sessionEventsAfter(0, 10);
      return c === (last[last.length - 1]?.seq ?? 0);
    });
    ctl.abort();
  });

  it("resumes from the cursor after a restart", async () => {
    const store = new fakeStore();
    store.append(baseEvent(1, "t1", "turn_start"), baseEvent(1, "t1", "turn_end"));

    // First run consumes the two existing events, then we stop it (the "restart").
    const h1 = new recorder("sub-resume");
    const sub1 = newSubscription(store, h1);
    const ctl1 = new AbortController();
    void sub1.run(ctl1.signal);
    sub1.notify();
    await waitFor(() => h1.count() === 2);
    ctl1.abort();

    // New events arrive while "down".
    store.append(baseEvent(2, "t2", "turn_start"), baseEvent(2, "t2", "turn_end"));

    // A fresh subscription with the same ID resumes from the cursor and
    // processes ONLY the two new events.
    const h2 = new recorder("sub-resume");
    const sub2 = newSubscription(store, h2);
    const ctl2 = new AbortController();
    void sub2.run(ctl2.signal);
    sub2.notify();
    await waitFor(() => h2.count() === 2);

    await new Promise((r) => setTimeout(r, 50));
    expect(h2.count()).toBe(2);
    const firstLast = h1.snapshot()[1]!;
    for (const seq of h2.snapshot()) {
      expect(seq).toBeGreaterThan(firstLast);
    }
    ctl2.abort();
  });
});

