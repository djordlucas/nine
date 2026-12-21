import { describe, expect, it } from "vitest";
import { Loop, newLoop, type Config } from "./loop.js";
import { Dispatcher } from "./dispatcher.js";
import { newQueue, providerFunc, PriorityConversation, type Request, type Response } from "../llm/index.js";
import { newBuilder, type ToolWithVector } from "../context/index.js";
import { RepeatStopAt } from "./repeats.js";

function noUsage() {
  return { inputTokens: 0, outputTokens: 0 };
}

function finalResp(text: string): Response {
  return { text, toolCalls: null, stopReason: "end_turn", thinkingUsed: false, usage: noUsage() };
}

function toolCallResp(id: string, name: string, args: unknown): Response {
  return { toolCalls: [{ ID: id, Name: name, input: args }], stopReason: "tool_use", text: "", thinkingUsed: false, usage: noUsage() };
}

function echoToolVec(): ToolWithVector {
  return { tool: { name: "echo", description: "echo args", input_schema: { type: "object" } } };
}

// A model that makes the same call again and again gets the result with a
// notice from the third call on, and the turn ends at the fifth, before
// another model request; the stop answer stays out of the history.
describe("repeated-call guard", () => {
  it("notices, then ends the turn", async () => {
    let calls = 0;
    let lastPrompt = "";
    const provider = providerFunc((_signal, req: Request) => {
      calls++;
      lastPrompt = JSON.stringify(req.messages ?? []);
      return Promise.resolve(toolCallResp("tc", "echo", { goal_id: "g1" }));
    });

    const queue = newQueue(provider, 1);
    const dispatcher = new Dispatcher();
    dispatcher.injectHandler("echo", (_signal, args) => "echoed: " + JSON.stringify(args));
    const loop = newLoop(
      {
        systemCore: "You are a test agent.",
        priority: PriorityConversation,
        tools: [echoToolVec()],
      },
      newBuilder({ budget: 100_000 }),
      queue,
      dispatcher,
    );

    const answer = await loop.run(undefined, "check the goal");
    expect(answer).toContain("echo was called 5 times");
    // The turn ends on the call that reaches the limit.
    expect(calls).toBe(RepeatStopAt);
    expect(lastPrompt).toContain("this is call 4 of echo");

    const state = new TextDecoder().decode(loop.saveState());
    expect(state).not.toContain("Stopped this turn"); // not the model's own words
  });

  // A call whose result changes is not stuck, however often it is made.
  it("lets changing calls run", async () => {
    let n = 0;
    const queue = newQueue(
      providerFunc(() => {
        if (++n > 6) return Promise.resolve(finalResp("finished"));
        return Promise.resolve(toolCallResp("tc", "poll", {}));
      }),
      1,
    );
    const dispatcher = new Dispatcher();
    let polls = 0;
    dispatcher.injectHandler("poll", () => ".".repeat(++polls));
    const loop = newLoop(
      {
        systemCore: "You are a test agent.",
        priority: PriorityConversation,
        tools: [{ tool: { name: "poll", description: "poll", input_schema: { type: "object" } } }],
      },
      newBuilder({ budget: 100_000 }),
      queue,
      dispatcher,
    );

    const answer = await loop.run(undefined, "wait for it");
    expect(answer).toBe("finished");
  });
});
