import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import type { SessionEvent } from "../memory/events.js";
import type { Handler } from "../subscribe/subscribe.js";
import { newDaemon } from "./daemon.js";
import { InternalAgent } from "./agents.js";
import "./index.js";

// Port of internal/runtime/subscriber_host_test.go.

// countingHandler records how many events it has processed.
class countingHandler implements Handler {
  n = 0;
  id(): string {
    return "counting";
  }
  types(): string[] {
    return ["turn_end"];
  }
  handle(_signal: AbortSignal | undefined, _ev: SessionEvent): Error | null {
    this.n++;
    return null;
  }
}

// A subscriber registered on the daemon is started by Start and woken by
// NotifySubscribers to drain new journal events.
describe("daemon subscriber hosting", () => {
  it("hosts and wakes a subscriber", async () => {
    const store = await openTestStore();
    const a = new InternalAgent();
    a.build = () => null as never;
    const dir = mkdtempSync(path.join(tmpdir(), "nine-sub-"));
    const d = newDaemon(path.join(dir, "s.sock"), a, null);
    d.configureMemory(store);

    const h = new countingHandler();
    d.addSubscriber(h);

    const ctrl = new AbortController();
    void d.start(ctrl.signal).catch(() => {});

    // Journal two turn_end events and one filtered-out event, then wake the
    // subscriber (as the sink would after a flush).
    store.sessionEventsAppend([
      { agent_id: "a", turn: 1, span_id: "t1", type: "turn_end" },
      { agent_id: "a", turn: 1, span_id: "t1", type: "tool_end" },
      { agent_id: "a", turn: 2, span_id: "t2", type: "turn_end" },
    ]);
    d.notifySubscribers();

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && h.n < 2) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(h.n).toBe(2);
    ctrl.abort();
    await d.stop();
  });
});
