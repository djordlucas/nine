import { describe, expect, it } from "vitest";

import { newDispatcher } from "../agent/dispatcher.js";
import { newLoop } from "../agent/loop.js";
import { newBuilder } from "../context/builder.js";
import { PriorityConversation, providerFunc, type Provider, type Request, type Response, type ToolCall, type Usage } from "../llm/provider.js";
import { newQueue } from "../llm/queue.js";
import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import type { SessionEvent } from "../memory/events.js";
import { newAgentWorker } from "./agent_worker.js";
import { newSQLEventSink } from "./eventsink.js";
import "./index.js";

// Port of internal/runtime/journal_test.go.

// scriptedResponses returns the responses in order, sticking on the last.
function scriptedResponses(...responses: Response[]): Provider {
  let i = 0;
  return providerFunc((_signal: AbortSignal | undefined, _req: Request) => {
    const r = responses[i]!;
    if (i < responses.length - 1) {
      i++;
    }
    return Promise.resolve(r);
  });
}

function zeroUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0 };
}

// TestJournalReconstructsTurn is the v1 gate (adr/event-log.md §11): after a
// turn runs, its exact LLM request/response and full tool trajectory are
// reconstructable from the durable journal, independent of the live worker.
describe("journal", () => {
  it("reconstructs a turn", async () => {
    const store = await openTestStore();

    // Turn shape: model calls a tool, then answers with the tool's result.
    const provider = scriptedResponses(
      {
        text: "let me check",
        toolCalls: [{ ID: "c1", Name: "echo", input: `{"v":"hi"}` } as unknown as ToolCall] as ToolCall[],
        stopReason: "tool_use",
        thinkingUsed: false,
        usage: zeroUsage(),
      },
      { text: "the answer is hi", toolCalls: null, stopReason: "end_turn", thinkingUsed: false, usage: zeroUsage() },
    );

    const dispatcher = newDispatcher();
    dispatcher.injectHandler("echo", (_signal, args: unknown) => "echoed:" + (typeof args === "string" ? args : JSON.stringify(args)));

    const loop = newLoop(
      {
        systemCore: "test-core",
        priority: PriorityConversation,
        tools: [{ tool: { name: "echo", description: "echoes input" } }],
      },
      newBuilder({ budget: 100_000 }),
      newQueue(provider, 1),
      dispatcher,
    );

    const sink = newSQLEventSink(store, null);
    const w = newAgentWorker("agent-journal", loop, null, null, { limit: 0, onStall: null }, sink);

    const [answer, err] = await w.turn(undefined, "what is it?");
    expect(err).toBeNull();
    expect(answer).toBe("the answer is hi");
    await w.stop();
    // Flush the async sink so every event is durably written before we read.
    await sink.close();

    const evs = store.sessionEventsByAgent("agent-journal") ?? [];

    const byType = new Map<string, SessionEvent[]>();
    for (const e of evs) {
      const list = byType.get(e.type) ?? [];
      list.push(e);
      byType.set(e.type, list);
    }

    // The turn is bracketed and both inner LLM calls are captured.
    for (const [typ, n] of [
      ["turn_start", 1],
      ["turn_end", 1],
      ["llm_request", 2],
      ["llm_response", 2],
      ["tool_start", 1],
      ["tool_end", 1],
    ] as Array<[string, number]>) {
      expect((byType.get(typ) ?? []).length, typ).toBe(n);
    }

    // The exact request is reconstructable: the first llm_request carries the
    // user's text and the advertised tool.
    const req = (byType.get("llm_request")![0]!.payload ?? {}) as {
      messages?: Array<{ Text?: string }>;
      tool_names?: string[];
    };
    expect(req.messages?.[0]?.Text).toBe("what is it?");
    expect(req.tool_names).toEqual(["echo"]);

    // The raw response is reconstructable: the first llm_response carries the
    // tool call the model requested.
    const resp = (byType.get("llm_response")![0]!.payload ?? {}) as {
      tool_calls?: Array<{ Name?: string }>;
    };
    expect(resp.tool_calls?.[0]?.Name).toBe("echo");

    // The tool trajectory is reconstructable with the model-visible output.
    const end = (byType.get("tool_end")![0]!.payload ?? {}) as {
      name?: string;
      output?: string;
      attempts?: number;
    };
    expect(end.name).toBe("echo");
    expect(end.output).toBe(`echoed:{"v":"hi"}`);
    expect(end.attempts).toBe(1);

    // The tree links: the tool span's parent is the first LLM call's span.
    const ts = byType.get("tool_start")![0]!;
    expect(ts.parent_span_id).toBe(byType.get("llm_request")![0]!.span_id);

    // turn_end reflects the tool count and terminal answer.
    const te = (byType.get("turn_end")![0]!.payload ?? {}) as { result?: string; tool_count?: number };
    expect(te.tool_count).toBe(1);
    expect(te.result).toBe("the answer is hi");
  });

  // Provider-reported token usage reaches the journal, and reconciles against
  // the context builder's pre-send estimate through the shared LLM-call span:
  // the estimate lives on llm_request, the actual on llm_response, and the two
  // are joined on span_id rather than duplicated onto one event.
  it("records token usage", async () => {
    const store = await openTestStore();

    const provider = scriptedResponses({
      text: "done",
      toolCalls: null,
      stopReason: "end_turn",
      thinkingUsed: false,
      usage: { inputTokens: 4321, outputTokens: 21 },
    });

    const loop = newLoop(
      { systemCore: "test-core", priority: PriorityConversation },
      newBuilder({ budget: 100_000 }),
      newQueue(provider, 1),
      newDispatcher(),
    );

    const sink = newSQLEventSink(store, null);
    const w = newAgentWorker("agent-usage", loop, null, null, { limit: 0, onStall: null }, sink);
    const [, err] = await w.turn(undefined, "hello");
    expect(err).toBeNull();
    await w.stop();
    await sink.close();

    const evs = store.sessionEventsByAgent("agent-usage") ?? [];
    const reqEv = evs.find((e) => e.type === "llm_request");
    const respEv = evs.find((e) => e.type === "llm_response");
    expect(reqEv).toBeDefined();
    expect(respEv).toBeDefined();
    // Estimate and actual are joinable on span_id.
    expect(reqEv!.span_id).toBe(respEv!.span_id);

    const resp = (respEv!.payload ?? {}) as { input_tokens?: number; output_tokens?: number };
    expect(resp.input_tokens).toBe(4321);
    expect(resp.output_tokens).toBe(21);

    // The other half of the reconciliation: the estimate is on llm_request.
    const req = (reqEv!.payload ?? {}) as { tokens_used?: number; budget?: number };
    expect((req.tokens_used ?? 0) > 0).toBe(true);
    expect(req.budget).toBe(100_000);
  });

  // A provider that reports no counts must leave the usage keys off the payload
  // entirely, so a zero is never mistaken for a measured zero.
  it("omits unreported usage", async () => {
    const store = await openTestStore();

    const provider = scriptedResponses({
      text: "done",
      toolCalls: null,
      stopReason: "end_turn",
      thinkingUsed: false,
      usage: zeroUsage(),
    });
    const loop = newLoop(
      { systemCore: "test-core", priority: PriorityConversation },
      newBuilder({ budget: 100_000 }),
      newQueue(provider, 1),
      newDispatcher(),
    );

    const sink = newSQLEventSink(store, null);
    const w = newAgentWorker("agent-nousage", loop, null, null, { limit: 0, onStall: null }, sink);
    const [, err] = await w.turn(undefined, "hello");
    expect(err).toBeNull();
    await w.stop();
    await sink.close();

    const evs = store.sessionEventsByAgent("agent-nousage") ?? [];
    for (const e of evs) {
      if (e.type !== "llm_response") {
        continue;
      }
      const keys = (e.payload ?? {}) as Record<string, unknown>;
      expect("input_tokens" in keys).toBe(false);
      expect("output_tokens" in keys).toBe(false);
    }
  });
});
