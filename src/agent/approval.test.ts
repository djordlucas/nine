import { describe, expect, it } from "vitest";
import { Dispatcher } from "./dispatcher.js";
import { registerAskHuman } from "./register_human.js";
import { newLoop, type Config } from "./loop.js";
import { newQueue, providerFunc, PriorityConversation, type Response } from "../llm/index.js";
import { newBuilder, type ToolWithVector } from "../context/index.js";
import { ApprovalError } from "./dispatcher.js";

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

describe("approval gate", () => {
  it("allows a gated call through", async () => {
    const d = new Dispatcher();
    d.injectHandler("shell", () => "ran");
    let called = false;
    d.setApproval(["shell"], (_signal, name: string) => {
      called = true;
      expect(name).toBe("shell");
      return null;
    });

    const res = await d.dispatch(undefined, "shell", { command: "ls" });
    expect(called).toBe(true);
    expect(res.output).toBe("ran");
  });

  it("blocks a gated call before the handler runs", async () => {
    let ran = false;
    const d = new Dispatcher();
    d.injectHandler("shell", () => {
      ran = true;
      return "ran";
    });
    d.setApproval(["shell"], () => new Error("rejected by user"));

    const err = await d.dispatch(undefined, "shell", {}).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).not.toBeNull();
    expect(ran).toBe(false);
  });

  it("leaves ungated tools untouched", async () => {
    const d = new Dispatcher();
    d.injectHandler("echo", () => "ok");
    d.setApproval(["shell"], () => {
      throw new Error("gate consulted for an ungated tool");
    });

    await expect(d.dispatch(undefined, "echo", {})).resolves.toBeTruthy();
  });

  it("registerAskHuman passes the question through", async () => {
    const d = new Dispatcher();
    let gotQ = "";
    let gotOpts: string[] = [];
    registerAskHuman(d, "agent-1", (_signal, agentID: string, q: string, opts: string[]) => {
      expect(agentID).toBe("agent-1");
      gotQ = q;
      gotOpts = opts;
      return "the answer";
    });

    const res = await d.dispatch(undefined, "ask_human", { question: "Proceed?", options: ["a", "b"] });
    expect(gotQ).toBe("Proceed?");
    expect(gotOpts).toHaveLength(2);
    expect(res.output).toBe("the answer");
  });

  it("registerAskHuman requires a question", async () => {
    const d = new Dispatcher();
    registerAskHuman(d, "agent-1", () => {
      throw new Error("fn called despite empty question");
    });
    await expect(d.dispatch(undefined, "ask_human", { question: "  " })).rejects.toThrow();
  });

  // A human's refusal is a decision, not a transient failure: the loop must
  // dispatch the gated call once and hand the refusal to the model, rather
  // than re-running it (and re-prompting the same person) maxToolRetries+1
  // times. With parallel sub-agent gates (R-HITL.5) the retry version
  // multiplies into a barrage of identical questions.
  describe("rejection is not retried", () => {
    it.each([
      { name: "rejection is terminal", gateErr: () => new ApprovalError(new Error("tool echo rejected by user")), wantGates: 1 },
      { name: "plain error still retries", gateErr: () => new Error("transient glitch"), wantGates: 3 },
    ])("$name", async ({ gateErr, wantGates }) => {
      let gateCalls = 0;
      let handlerCalls = 0;
      let providerCalls = 0;

      const dispatcher = new Dispatcher();
      dispatcher.injectHandler("echo", () => {
        handlerCalls++;
        return "ran";
      });
      dispatcher.setApproval(["echo"], () => {
        gateCalls++;
        return gateErr();
      });

      const loop = newLoop(
        {
          systemCore: "You are a test agent.",
          priority: PriorityConversation,
          tools: [echoToolVec()],
        } as Config,
        newBuilder({ budget: 100_000 }),
        newQueue(
          providerFunc(() => {
            if (providerCalls++ === 0) return Promise.resolve(toolCallResp("c1", "echo", {}));
            return Promise.resolve(finalResp("done"));
          }),
          1,
        ),
        dispatcher,
      );

      await loop.run(undefined, "go");
      expect(gateCalls).toBe(wantGates);
      expect(handlerCalls).toBe(0);
    });
  });
});
