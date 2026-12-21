import { describe, expect, it } from "vitest";

import { newLoop } from "../agent/loop.js";
import { newDispatcher } from "../agent/dispatcher.js";
import { newBuilder, type ToolWithVector } from "../context/builder.js";
import { providerFunc, PriorityConversation, type Request, type Response } from "../llm/provider.js";
import { newQueue } from "../llm/queue.js";
import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import { fromEvents, session } from "../replay/replay.js";
import { newAgentWorker } from "./agent_worker.js";
import "./index.js";
import { newSQLEventSink } from "./eventsink.js";

// Port of internal/runtime/replay_roundtrip_test.go.

// A recorded real session replays deterministically with no live LLM or tool
// calls (adr/event-log.md §11): it records a genuine worker turn to the store
// via the sink, then rebuilds the session from the durable journal and
// re-executes it through the replay harness, asserting the answer reproduces.
describe("record then replay", () => {
  it("reproduces the recorded answer without live services", async () => {
    const store = await openTestStore();

    // --- record: a real turn (tool call, then answer) captured to the journal ---
    let liveCalls = 0;
    const provider = providerFunc((_signal, _req: Request): Promise<Response> => {
      liveCalls++;
      if (liveCalls === 1) {
        return Promise.resolve({
          text: "let me check",
          toolCalls: [{ ID: "c1", Name: "echo", Input: JSON.stringify({ v: "hi" }) }],
          stopReason: "tool_use",
          thinkingUsed: false,
          usage: { inputTokens: 0, outputTokens: 0 },
        });
      }
      return Promise.resolve({
        text: "the answer is hi",
        toolCalls: null,
        stopReason: "end_turn",
        thinkingUsed: false,
        usage: { inputTokens: 0, outputTokens: 0 },
      });
    });

    const builder = newBuilder({ budget: 100_000 });
    const queue = newQueue(provider, 1);
    const dispatcher = newDispatcher();
    let toolRuns = 0;
    dispatcher.injectHandler("echo", (_signal, args) => {
      toolRuns++;
      return "echoed:" + String(args);
    });
    const tools: ToolWithVector[] = [{ tool: { name: "echo", description: "echoes" } }];
    const loop = newLoop({ systemCore: "test-core", priority: PriorityConversation, tools }, builder, queue, dispatcher);

    const sink = newSQLEventSink(store, null);
    const w = newAgentWorker("agent-rr", loop, null, null, { limit: 0, onStall: null }, sink);
    const [original, recErr] = await w.turn(undefined, "what is it?");
    expect(recErr).toBeNull();
    w.stop();
    await sink.close();
    expect(original).toBe("the answer is hi");
    const liveBefore = liveCalls;
    const toolBefore = toolRuns;

    // --- replay: rebuild from the journal and re-execute, no live services ---
    const events = store.sessionEventsByAgent("agent-rr");
    const rec = fromEvents(events);
    const answers = await session(undefined, rec);

    expect(answers.length).toBe(1);
    expect(answers[0]).toBe(original);
    // The replay must not have touched the live provider or the real tool.
    expect(liveCalls).toBe(liveBefore);
    expect(toolRuns).toBe(toolBefore);
  });
});
