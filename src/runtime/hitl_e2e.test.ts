import { describe, expect, it } from "vitest";

import { newDispatcher } from "../agent/dispatcher.js";
import { newLoop } from "../agent/loop.js";
import { registerAskHuman } from "../agent/register_human.js";
import { newBuilder } from "../context/builder.js";
import { PriorityConversation, type Provider, type Response, type ToolCall } from "../llm/provider.js";
import { newQueue } from "../llm/queue.js";
import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import { TypeHumanInputRequired } from "../protocol/types.js";
import { newHITL } from "./hitl.js";
import type { RoleParams } from "./daemon.js";
import { dial, finalResp, seqProvider, startDaemon } from "./harness.test.js";
import "./index.js";

// Port of internal/runtime/hitl_e2e_test.go.

// The full daemon path an interactive client uses: an interactive
// conversation whose LLM calls ask_human, answered over a second connection.
// Reproduces "no pending question for that request".
describe("HITL end to end", () => {
  it("asks and answers over two connections", async () => {
    const store = await openTestStore();

    const hitl = newHITL(store, 60_000);

    // LLM: first call asks the human, second call returns the answer text.
    const provider: Provider = seqProvider([
      {
        text: "",
        toolCalls: [{ ID: "call-1", Name: "ask_human", input: `{"question":"Proceed?"}` } as unknown as ToolCall] as ToolCall[],
        stopReason: "tool_use",
        thinkingUsed: false,
        usage: { inputTokens: 0, outputTokens: 0 },
      },
      finalResp("done"),
    ]);
    const builder = newBuilder({ budget: 100_000 });
    const queue = newQueue(provider, 4);
    const factory = (agentID: string, params: RoleParams) => {
      const interactive = params.interactive ?? false;
      const d = newDispatcher();
      if (interactive) {
        registerAskHuman(d, agentID, (signal, agentID, question, options) => hitl.ask(signal, agentID, question, options));
      }
      return newLoop({ systemCore: "test", priority: PriorityConversation }, builder, queue, d);
    };

    const [d, sock] = await startDaemon(factory, null, null);
    hitl.setEmit((id, msg) => d.emitProgress(id, msg));
    d.configureHITL(hitl);

    // Turn connection.
    const c = await dial(sock);
    const [id] = await c.newConversationInteractive(true);

    let reqID = "";
    const doneP = c.turnWithProgress(id, "hi", (evt) => {
      if (evt.type === TypeHumanInputRequired && evt.humanRequest != null) {
        reqID = evt.humanRequest.requestId;
      }
    });

    // Wait for the question to surface.
    const deadline = Date.now() + 5000;
    while (reqID === "" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(reqID).not.toBe("");

    // Answer on a second connection, as the API server does.
    const a = await dial(sock);
    await a.answerHuman(id, reqID, "yes");

    const text = await doneP;
    expect(text).toBe("done");
  }, 20_000);
});
