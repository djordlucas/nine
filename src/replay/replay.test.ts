import { describe, expect, it } from "vitest";
import type { SessionEvent } from "../memory/events.js";
import { fromEvents, session } from "./replay.js";

function ev(seq: number, turn: number, type: string, payload: Record<string, unknown>): SessionEvent {
  return { seq, turn, agent_id: "a", span_id: "s", type, payload };
}

// oneToolTurn is a synthetic journal for a turn that calls "echo" then answers.
function oneToolTurn(): SessionEvent[] {
  return [
    ev(1, 1, "turn_start", { input: "what is it?", trigger: "user" }),
    ev(2, 1, "llm_request", { llm_call_n: 1 }),
    ev(3, 1, "llm_response", {
      text: "let me check",
      stop_reason: "tool_use",
      tool_calls: [{ ID: "c1", Name: "echo", Input: { v: "hi" } }],
    }),
    ev(4, 1, "tool_start", { name: "echo" }),
    ev(5, 1, "tool_end", { name: "echo", output: "echoed:hi" }),
    ev(6, 1, "llm_response", { text: "the answer is hi", stop_reason: "end_turn" }),
    ev(7, 1, "turn_end", { result: "the answer is hi" }),
  ];
}

describe("fromEvents", () => {
  it("groups a turn", () => {
    const rec = fromEvents(oneToolTurn());
    expect(rec.turns).toHaveLength(1);
    const turn = rec.turns[0]!;
    expect(turn.input).toBe("what is it?");
    expect(turn.result).toBe("the answer is hi");
  });
});

describe("session", () => {
  it("replays deterministically with no live calls", async () => {
    const rec = fromEvents(oneToolTurn());
    const a1 = await session(undefined, rec);
    const a2 = await session(undefined, rec);
    expect(a1).toEqual(["the answer is hi"]);
    expect(a2).toEqual(a1);
    expect(a1[0]).toBe(rec.turns[0]!.result);
  });

  it("consumes responses across turn boundaries in order", async () => {
    const events = [
      ev(1, 1, "turn_start", { input: "q1" }),
      ev(2, 1, "llm_response", { text: "a1", stop_reason: "end_turn" }),
      ev(3, 1, "turn_end", { result: "a1" }),
      ev(4, 2, "turn_start", { input: "q2" }),
      ev(5, 2, "llm_response", { text: "a2", stop_reason: "end_turn" }),
      ev(6, 2, "turn_end", { result: "a2" }),
    ];
    const rec = fromEvents(events);
    const answers = await session(undefined, rec);
    expect(answers).toEqual(["a1", "a2"]);
  });
});
