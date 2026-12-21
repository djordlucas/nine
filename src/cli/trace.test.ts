import { describe, expect, it } from "vitest";
import { formatReplay, formatTrace, formatTraceTree, type SubAgentFetch } from "./trace.js";
import { parseTurnFlag } from "./commands.js";
import type { SessionEvent } from "../memory/events.js";
import type { Writer } from "./output.js";

function bufWriter(): { w: Writer; out: () => string } {
  let s = "";
  return { w: { write: (c: string | Uint8Array) => { s += c; } }, out: () => s };
}

function ev(seq: number, turn: number, spanID: string, type: string, payload: unknown, parentSpan?: string): SessionEvent {
  return {
    seq,
    turn,
    agent_id: "",
    span_id: spanID,
    type,
    payload: JSON.parse(JSON.stringify(payload)) as object,
    ...(parentSpan !== undefined ? { parent_span_id: parentSpan } : {}),
  };
}

// sampleTurn returns a one-turn journal matching the shape produced by the
// runtime journal: turn_start → llm_request/response → tool start/end →
// turn_end.
function sampleTurn(): SessionEvent[] {
  return [
    ev(1, 1, "t1", "turn_start", { input: "what is it?", trigger: "user" }),
    ev(
      2,
      1,
      "t1.llm1",
      "llm_request",
      {
        system: "you are nine",
        tool_names: ["echo", "memory_get"],
        tokens_used: 948,
        budget: 100000,
        llm_call_n: 1,
        messages: [{ Role: "user", Text: "what is it?" }],
      },
      "t1",
    ),
    ev(
      3,
      1,
      "t1.llm1",
      "llm_response",
      {
        text: "let me check",
        stop_reason: "tool_use",
        llm_call_n: 1,
        tool_calls: [{ Name: "echo", Input: { v: "hi" } }],
      },
      "t1",
    ),
    ev(4, 1, "t1.tool1", "tool_start", { name: "echo", input: { v: "hi" } }, "t1.llm1"),
    ev(
      5,
      1,
      "t1.tool1",
      "tool_end",
      { name: "echo", output: "echoed:hi", duration_ms: 4, attempts: 1 },
      "t1.llm1",
    ),
    ev(6, 1, "t1", "turn_end", { result: "the answer is hi", tool_count: 1, duration_ms: 42 }),
  ];
}

// parentWithSubAgent returns a parent turn that spawns sub-agent subID.
function parentWithSubAgent(subID: string): SessionEvent[] {
  return [
    ev(1, 1, "t1", "turn_start", { input: "delegate it", trigger: "user" }),
    ev(2, 1, "t1", "sub_agent_start", { sub_id: subID, task: "research the thing" }),
    ev(3, 1, "t1", "sub_agent_end", { sub_id: subID, status: "done" }),
    ev(4, 1, "t1", "turn_end", { result: "delegated", tool_count: 1, duration_ms: 50 }),
  ];
}

describe("formatTrace", () => {
  it("renders a full turn", () => {
    const { w, out } = bufWriter();
    formatTrace(w, "agent-x", sampleTurn(), 0);
    for (const want of [
      "session agent-x — 6 events across 1 turn(s)",
      'user: "what is it?"',
      "call 1 · 948/100000 tok · tools: echo,memory_get",
      "tool_use · 1 tool call(s)",
      "echo · 4ms · ok",
      "ok · 1 tools · 42ms",
    ]) {
      expect(out(), want).toContain(want);
    }
  });

  it("nests sub-agents to full depth", () => {
    // child spawns grandchild, so the tree must recurse to full depth.
    const child = parentWithSubAgent("grandchild-1");
    const grandchild = sampleTurn();

    const fetch: SubAgentFetch = (id: string) => {
      if (id === "child-1") return child;
      if (id === "grandchild-1") return grandchild;
      return null;
    };

    const { w, out } = bufWriter();
    formatTraceTree(w, "parent-1", parentWithSubAgent("child-1"), 0, fetch);
    for (const want of [
      "session parent-1 — 4 events across 1 turn(s)",
      "    └─ sub-agent child-1 — 4 events across 1 turn(s)", // one level in
      "        └─ sub-agent grandchild-1 — 6 events across 1 turn(s)", // two levels in
      'user: "what is it?"', // a grandchild event, proving full-depth recursion
    ]) {
      expect(out(), want).toContain(want);
    }
  });

  it("notes a missing child without aborting", () => {
    // A sub_agent_start whose sub-agent has no journal (e.g. never persisted)
    // must not abort the trace — it notes the gap and continues.
    const fetch: SubAgentFetch = () => null;

    const { w, out } = bufWriter();
    formatTraceTree(w, "parent-1", parentWithSubAgent("gone-1"), 0, fetch);
    expect(out()).toContain("sub-agent gone-1 — no events recorded");
    // The parent's own events after the missing child must still render.
    expect(out()).toContain("sub_agent_end    gone-1 done");
    expect(out()).toContain("ok · 1 tools · 50ms");
  });

  it("handles empty and filtered-empty", () => {
    const { w, out } = bufWriter();
    formatTrace(w, "ghost", null, 0);
    expect(out().trim()).toBe("no events recorded for ghost");

    const again = bufWriter();
    formatTrace(again.w, "agent-x", sampleTurn(), 9);
    expect(again.out().trim()).toBe("no events for turn 9 of agent-x");
  });

  it("filters by turn", () => {
    const events = [...sampleTurn()];
    // Add a second turn; the filter must exclude it.
    events.push(ev(7, 2, "t2", "turn_start", { input: "again", trigger: "idle" }));

    const { w, out } = bufWriter();
    formatTrace(w, "agent-x", events, 1);
    const got = out();
    expect(got).not.toContain("again");
    expect(got).not.toContain("idle");
    expect(got).toContain("what is it?");
  });
});

describe("formatReplay", () => {
  it("renders the full turn", () => {
    const { w, out } = bufWriter();
    formatReplay(w, "agent-x", sampleTurn(), 1);
    for (const want of [
      "session agent-x · turn 1",
      "trigger: user",
      "input:   what is it?",
      "── LLM call 1 ",
      "request:  948/100000 tokens · 1 msg window · tools: echo, memory_get",
      "system:   you are nine",
      "response: stop=tool_use",
      "text: let me check",
      '→ call echo {"v":"hi"}',
      "tool echo  (4ms, 1 attempt(s), ok)",
      "output: echoed:hi",
      "result (ok · 1 tools · 42ms): the answer is hi",
    ]) {
      expect(out(), want).toContain(want);
    }
  });

  it("handles a missing turn", () => {
    const { w, out } = bufWriter();
    formatReplay(w, "agent-x", sampleTurn(), 5);
    expect(out().trim()).toBe("no events for turn 5 of agent-x");
  });
});

describe("parseTurnFlag", () => {
  it.each([
    [[], 0, false],
    [["--turn", "3"], 3, false],
    [["--turn=7"], 7, false],
    [["--turn"], 0, true],
    [["--turn", "x"], 0, true],
    [["--bogus"], 0, true],
  ] as Array<[string[], number, boolean]>)("%j → %s err=%s", (args, want, wantErr) => {
    const [got, err] = parseTurnFlag(args);
    expect(err !== null).toBe(wantErr);
    expect(got).toBe(want);
  });
});
