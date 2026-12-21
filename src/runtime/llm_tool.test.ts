import { describe, expect, it } from "vitest";

import { newDispatcher } from "../agent/dispatcher.js";
import { providerFunc, type Provider, type Request, type Response } from "../llm/provider.js";
import { newQueue } from "../llm/queue.js";
import { registerLLMCompleteTool, llmCompleteToolName, llmChunkJournalKey, workerAgentIDKey, type llmChunkJournal } from "./llm_tool.js";
import { signalWithValue } from "./handlers.js";
import * as protocol from "../protocol/index.js";

// Port of internal/runtime/llm_tool_test.go.

function testQueue(provider?: Provider): ReturnType<typeof newQueue> {
  return newQueue(
    provider ??
      providerFunc((_signal, _req: Request): Promise<Response> =>
        Promise.resolve({ text: "pong", toolCalls: null, stopReason: "end_turn", thinkingUsed: false, usage: { inputTokens: 0, outputTokens: 0 } }),
      ),
    1,
  );
}

describe("llm_complete", () => {
  it("submits to the queue", async () => {
    const d = newDispatcher();
    const q = testQueue();
    registerLLMCompleteTool(d, () => q);

    const args = JSON.stringify({
      system: "you are a worker",
      messages: [{ role: "user", content: "ping" }],
    });
    const cr = await d.dispatch(undefined, llmCompleteToolName, args);
    const r = JSON.parse(cr.output) as { Text?: string; StopReason?: string };
    expect(r.Text).toBe("pong");
    expect(r.StopReason).toBe("end_turn");
  });

  it("requires messages", async () => {
    const d = newDispatcher();
    registerLLMCompleteTool(d, () => testQueue());
    await expect(d.dispatch(undefined, llmCompleteToolName, "{}")).rejects.toThrow();
  });

  it("refuses without a queue", async () => {
    const d = newDispatcher();
    registerLLMCompleteTool(d, () => null);
    const args = JSON.stringify({ messages: [{ role: "user", content: "x" }] });
    await expect(d.dispatch(undefined, llmCompleteToolName, args)).rejects.toThrow("no LLM queue");
  });

  // llm_complete from a worker connection journals streamed chunks as events
  // under the worker's agent id (adr/agent-processes.md §3). The daemon wires
  // the journal through the signal's context values; the test does the same.
  it("journals streamed chunks", async () => {
    const provider: Provider = providerFunc((_signal, req: Request): Promise<Response> => {
      req.onChunk?.("he");
      req.onChunk?.("llo");
      req.onThinkingChunk?.("hmm");
      return Promise.resolve({ text: "hello", toolCalls: null, stopReason: "end_turn", thinkingUsed: false, usage: { inputTokens: 0, outputTokens: 0 } });
    });
    const d = newDispatcher();
    registerLLMCompleteTool(d, () => newQueue(provider, 1));

    const journalled: protocol.Msg[] = [];
    const j: llmChunkJournal = (m) => journalled.push(m);
    const signal = signalWithValue(
      signalWithValue(undefined, llmChunkJournalKey, j),
      workerAgentIDKey,
      "w1",
    );

    await d.dispatch(signal, llmCompleteToolName, JSON.stringify({ messages: [{ role: "user", content: "hi" }] }));

    const chunks = journalled.filter((m) => m.type === protocol.TypeResponseChunk || m.type === protocol.TypeThinkingChunk).map((m) => m.text ?? "");
    expect(journalled.every((m) => m.agent_id === "w1")).toBe(true);
    expect(chunks.length).toBe(3);
    expect(chunks[0]! + chunks[1]!).toBe("hello");
    expect(chunks[2]).toBe("hmm");
  });
});
