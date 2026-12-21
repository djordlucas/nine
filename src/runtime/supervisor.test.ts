
import { describe, expect, it } from "vitest";

import type { SessionEvent } from "../memory/events.js";
import {
  EventAgentCompletes,
  EventGapReported,
  EventGoalStalls,
  newSupervisor,
  type Event,
  type EventKind,
} from "./supervisor.js";

// Port of internal/runtime/supervisor_test.go.

// fakeEventStore is an in-memory SupervisorStore for tests that don't need a
// real database: it records appended events and serves them by cursor.
export class fakeEventStore {
  events: SessionEvent[] = [];
  cursors: Record<string, number> = {};

  sessionEventsAppend(evs: SessionEvent[]): void {
    for (const e of evs) {
      e.seq = this.events.length + 1;
      this.events.push(e);
    }
  }
  sessionEventsAfter(after: number, limit: number): SessionEvent[] {
    const out: SessionEvent[] = [];
    for (const e of this.events) {
      if ((e.seq ?? 0) <= after) continue;
      out.push(e);
      if (limit > 0 && out.length >= limit) break;
    }
    return out;
  }
  eventCursorGet(id: string): number {
    return this.cursors[id] ?? 0;
  }
  eventCursorSet(id: string, seq: number): void {
    this.cursors[id] = seq;
  }

  // eventsOfKind decodes journaled supervisor events of the given kind.
  eventsOfKind(kind: EventKind): Event[] {
    const out: Event[] = [];
    for (const e of this.events) {
      if (e.type !== "supervisor") continue;
      const p = JSON.parse(String(e.payload)) as { kind?: string; agent_id?: string; payload?: string };
      if (p.kind === kind) {
        out.push({ kind: p.kind!, agentID: p.agent_id ?? "", payload: p.payload ?? "" });
      }
    }
    return out;
  }

  count(): number {
    return this.events.length;
  }
}

// An unattached supervisor never panics and run exits cleanly (used by
// wiring-only tests that don't exercise events).
describe("Supervisor", () => {
  it("is inert without a store", async () => {
    const s = newSupervisor(0);
    s.post({ kind: EventAgentCompletes, agentID: "test", payload: "" }); // no-op, must not throw
    const ctrl = new AbortController();
    const done = s.run(ctrl.signal);
    ctrl.abort();
    await Promise.race([done, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("run did not return after abort")), 1000))]);
  });

  // Posted events are durably journaled and the supervisor consumes them via
  // its cursor-backed subscription.
  it("journals and consumes", async () => {
    const store = new fakeEventStore();
    const s = newSupervisor(16);
    s.attach(store);

    const ctrl = new AbortController();
    void s.run(ctrl.signal);

    const events: Event[] = [
      { kind: EventAgentCompletes, agentID: "a1", payload: "" },
      { kind: EventGoalStalls, agentID: "a2", payload: "" },
      { kind: EventGapReported, agentID: "a3", payload: "no rename tool" },
    ];
    for (const e of events) {
      s.post(e);
    }

    // All three are durably journaled (synchronous append on post).
    expect(store.count()).toBe(3);

    // The subscription consumes them: its cursor advances to the last event.
    const deadline = Date.now() + 2000;
    while (store.eventCursorGet("supervisor") !== 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(store.eventCursorGet("supervisor")).toBe(3);
    ctrl.abort();
  });

  // Journaled events are recoverable by kind.
  it("recovers events by kind", () => {
    const store = new fakeEventStore();
    const s = newSupervisor(16);
    s.attach(store);

    s.post({ kind: EventAgentCompletes, agentID: "a1", payload: "" });
    s.post({ kind: EventGoalStalls, agentID: "a2", payload: "" });
    s.post({ kind: EventAgentCompletes, agentID: "a3", payload: "" });

    expect(store.eventsOfKind(EventAgentCompletes).length).toBe(2);
    const stalls = store.eventsOfKind(EventGoalStalls);
    expect(stalls.length).toBe(1);
    expect(stalls[0]!.agentID).toBe("a2");
  });

  // A stall pauses the owning goal and posts one feed notification per event
  // (dedup key = journal seq); a gap report posts to the feed;
  // agent_completes stays log-only.
  it("reacts to consumed events", async () => {
    const store = new fakeEventStore();
    const s = newSupervisor(16);
    s.attach(store);

    const notes: Array<{ dedup: string; agent: string; text: string }> = [];
    const paused: string[] = [];
    s.setReactions({
      notify: (dedupKey: string, agentID: string, text: string) => notes.push({ dedup: dedupKey, agent: agentID, text }),
      pauseGoal: (agentID: string) => paused.push(agentID),
    });

    const ctrl = new AbortController();
    void s.run(ctrl.signal);

    s.post({ kind: EventGoalStalls, agentID: "goal-1", payload: "" });
    s.post({ kind: EventGapReported, agentID: "conv-1", payload: "no http fetch tool" });
    s.post({ kind: EventAgentCompletes, agentID: "goal-1", payload: "" });

    const deadline = Date.now() + 2000;
    while (store.eventCursorGet("supervisor") !== 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(store.eventCursorGet("supervisor")).toBe(3);

    expect(paused).toEqual(["goal-1"]);
    expect(notes.length).toBe(2);
    expect(notes[0]!.dedup).toBe("supervisor-1");
    expect(notes[0]!.agent).toBe("goal-1");
    expect(notes[0]!.text).toContain("paused");
    expect(notes[1]!.dedup).toBe("supervisor-2");
    expect(notes[1]!.text).toContain("no http fetch tool");
    ctrl.abort();
  });

  // No reactions wired — events are still journaled and consumed, nothing
  // panics.
  it("consumes without reaction hooks", async () => {
    const store = new fakeEventStore();
    const s = newSupervisor(16);
    s.attach(store);

    const ctrl = new AbortController();
    void s.run(ctrl.signal);

    s.post({ kind: EventGoalStalls, agentID: "goal-9", payload: "" });

    const deadline = Date.now() + 2000;
    while (store.eventCursorGet("supervisor") !== 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(store.eventCursorGet("supervisor")).toBe(1);
    ctrl.abort();
  });
});
