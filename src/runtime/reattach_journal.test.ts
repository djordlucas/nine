import { describe, expect, it } from "vitest";

import type { SessionEvent } from "../memory/events.js";
import type { Msg } from "../protocol/types.js";
import { TypeHistoryError, TypeHistoryUser, TypeResponse, TypeSubAgentEnd, TypeSubAgentStart, TypeToolEnd, TypeToolStart } from "../protocol/types.js";
import { newDaemon } from "./daemon.js";
import { InternalAgent } from "./agents.js";
import "./index.js";

// Port of internal/runtime/reattach_journal_test.go.

// mockGoalStore stubs only what the journal reattach path reads.
function mockGoalStore(events: SessionEvent[]): {
  sessionEventsByAgent(_id: string): SessionEvent[];
} {
  return { sessionEventsByAgent: () => events };
}

// The test reaches the daemon's private journal reattach, the way Go's
// export_test.go exposes JournalReplayForTest.
interface reattachDaemon {
  journalReplay(agentID: string): [Msg[] | null, string];
  journalHistory(agentID: string): Msg[] | null;
}

function newDaemonWith(store: unknown): reattachDaemon {
  const a = new InternalAgent();
  a.build = () => null as never;
  const d = newDaemon("/tmp/unused.sock", a, null);
  d.configureMemory(store as never);
  return d as unknown as reattachDaemon;
}

// The store hands the reattach path a parsed payload object (memory/events.ts
// decodes the JSON column on read), not the wire string.
const ev = (seq: number, turn: number, type: string, payload: unknown): SessionEvent =>
  ({ seq, turn, span_id: "", agent_id: "agent-x", type, payload }) as SessionEvent;

// The journal-backed reattach snapshot (adr/event-log.md §7.6): with an empty
// in-memory ring — the state after a daemon restart — attach sources the last
// turn's tool trajectory and final response from the durable journal.
describe("journalReplay", () => {
  it("rebuilds the last turn from the durable journal", () => {
    const events: SessionEvent[] = [
      // An older turn that must be excluded (only the last turn replays).
      ev(1, 1, "tool_start", { name: "old_tool" }),
      ev(2, 1, "turn_end", { result: "old answer" }),
      // The last turn.
      ev(3, 2, "turn_start", { input: "hi", trigger: "user" }),
      ev(4, 2, "tool_start", { name: "echo", input: { v: 1 } }),
      ev(5, 2, "tool_end", { name: "echo", output: "1" }),
      ev(6, 2, "sub_agent_start", { sub_id: "s1", task: "dig" }),
      ev(7, 2, "sub_agent_end", { sub_id: "s1", status: "done" }),
      ev(8, 2, "turn_end", { result: "final answer" }),
    ];

    const d = newDaemonWith(mockGoalStore(events));
    const [msgs, response] = d.journalReplay("agent-x");

    expect(response).toBe("final answer");
    const wantTypes = [TypeToolStart, TypeToolEnd, TypeSubAgentStart, TypeSubAgentEnd];
    expect(msgs!.length).toBe(wantTypes.length);
    for (const [i, want] of wantTypes.entries()) {
      expect(msgs![i]!.type).toBe(want);
    }
    expect(msgs![0]!.tool_name).toBe("echo");
    expect(msgs![3]!.status).toBe("done");
    // The excluded older turn must not leak in.
    expect(msgs!.some((m) => m.tool_name === "old_tool")).toBe(false);
  });

  it("is empty when the journal has nothing", () => {
    const d = newDaemonWith(mockGoalStore([]));
    const [msgs, response] = d.journalReplay("ghost");
    expect(msgs === null || msgs.length === 0).toBe(true);
    expect(response).toBe("");
  });
});

// The full-transcript reconstruction spans every turn — user prompts, tool/
// sub-agent activity, and responses in order — so a reattaching client sees
// the whole conversation, not just the last turn.
describe("journalHistory", () => {
  it("reconstructs the whole transcript", () => {
    const events: SessionEvent[] = [
      // Turn 1: a user prompt with a tool call and a response.
      ev(1, 1, "turn_start", { input: "first", trigger: "user" }),
      ev(2, 1, "tool_start", { name: "echo" }),
      ev(3, 1, "tool_end", { name: "echo", output: "1" }),
      ev(4, 1, "turn_end", { result: "answer one" }),
      // Turn 2: an idle/background turn — no user bubble, but its response shows.
      ev(5, 2, "turn_start", { trigger: "idle" }),
      ev(6, 2, "turn_end", { result: "background note" }),
      // Turn 3: a second user prompt.
      ev(7, 3, "turn_start", { input: "second", trigger: "user" }),
      ev(8, 3, "turn_end", { result: "answer two" }),
      // Turn 4: a prompt whose turn failed keeps its error in the transcript.
      ev(9, 4, "turn_start", { input: "third", trigger: "user" }),
      ev(10, 4, "turn_end", { error: "llm: HTTP 404" }),
    ];

    const d = newDaemonWith(mockGoalStore(events));
    const msgs = d.journalHistory("agent-x")!;

    const wants: Array<{ typ: string; text: string }> = [
      { typ: TypeHistoryUser, text: "first" },
      { typ: TypeToolStart, text: "" },
      { typ: TypeToolEnd, text: "" },
      { typ: TypeResponse, text: "answer one" },
      { typ: TypeResponse, text: "background note" }, // idle turn: response but no user bubble
      { typ: TypeHistoryUser, text: "second" },
      { typ: TypeResponse, text: "answer two" },
      { typ: TypeHistoryUser, text: "third" },
      { typ: TypeHistoryError, text: "llm: HTTP 404" },
    ];
    expect(msgs.length).toBe(wants.length);
    for (const [i, w] of wants.entries()) {
      expect(msgs[i]!.type, `msg[${i}].type`).toBe(w.typ);
      if (w.text !== "") {
        expect(msgs[i]!.text, `msg[${i}].text`).toBe(w.text);
      }
    }
  });
});
