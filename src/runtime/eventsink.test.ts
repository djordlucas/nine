import { describe, expect, it } from "vitest";

import type { SessionEvent } from "../memory/events.js";
import { newSQLEventSink } from "./eventsink.js";
import { openTestStore } from "../memory/helpers.test.js";

// Port of internal/runtime/eventsink_test.go.

// collectingStore is a minimal sessionEventStore that records appended events.
class collectingStore {
  events: SessionEvent[] = [];
  sessionEventsAppend(evs: SessionEvent[]): void {
    this.events.push(...evs);
  }
}

// The sink calls onFlush after writing a batch, so subscribers wake on newly
// journaled events.
describe("sqlEventSink", () => {
  it("notifies on flush and drains on close", async () => {
    const store = new collectingStore();
    let flushes = 0;
    const sink = newSQLEventSink(store, () => {
      flushes++;
    });

    sink.append({ agent_id: "a", turn: 1, span_id: "t1", type: "turn_end" });
    // Close drains and flushes the buffered event before returning.
    await sink.close();

    expect(store.events).toHaveLength(1);
    expect(flushes).toBeGreaterThan(0);
  });

  // An event appended after Close is dropped, not sent on the closed channel:
  // a process session's turn can still be finishing when the sink closes.
  // Close is idempotent.
  it("drops an append after close, and close is idempotent", async () => {
    const store = await openTestStore();
    const sink = newSQLEventSink(store, null);
    await sink.close();
    sink.append({ agent_id: "late", span_id: "", type: "turn_end" });
    await sink.close();
  });
});
