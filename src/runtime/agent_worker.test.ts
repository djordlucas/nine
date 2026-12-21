import { describe, expect, it } from "vitest";

import { newLoop } from "../agent/loop.js";
import { newDispatcher } from "../agent/dispatcher.js";
import type { Report, Section } from "../context/report.js";
import { newBuilder } from "../context/builder.js";
import { PriorityConversation, providerFunc, type Provider, type Request, type Response } from "../llm/provider.js";
import { newQueue } from "../llm/queue.js";
import { newAgentWorker, type AgentWorker } from "./agent_worker.js";
import type { StallConfig } from "./agent_worker.js";
import "./index.js";

// Port of internal/runtime/agent_worker_test.go.

// workerLoop creates an agent.Loop backed by provider.
function workerLoop(provider: Provider): ReturnType<typeof newLoop> {
  const builder = newBuilder({ budget: 100_000 });
  const queue = newQueue(provider, 1);
  const dispatcher = newDispatcher();
  return newLoop({ systemCore: "test", priority: PriorityConversation }, builder, queue, dispatcher);
}

// constProvider returns a provider that always responds with text.
const constProvider = (text: string): Provider =>
  providerFunc((_signal, _req: Request): Promise<Response> =>
    Promise.resolve({ text, toolCalls: null, stopReason: "end_turn", thinkingUsed: false, usage: { inputTokens: 0, outputTokens: 0 } }),
  );

function sectionByName(rep: Report, name: string): Section | undefined {
  return rep.sections.find((s) => s.name === name);
}

describe("AgentWorker", () => {
  it("fails fast on an already-cancelled context", async () => {
    const w = newAgentWorker("agent-1", workerLoop(constProvider("ok")), null, null, { limit: 0, onStall: null }, null);

    // Fill the inbox (capacity 1) with a blocking request so the next turn
    // cannot enqueue and must fall through to the aborted signal.
    void w.turn(undefined, "filler").catch(() => {});
    await new Promise((r) => setTimeout(r, 10));

    const ctrl = new AbortController();
    ctrl.abort(); // already cancelled

    const [, err] = await w.turn(ctrl.signal, "should fail fast");
    expect(err).not.toBeNull();
    w.stop();
  }, 10_000);

  it("inspects the context without an LLM call", async () => {
    // A provider that fails the test if it is ever called — inspectContext
    // must assemble the context without any LLM round-trip.
    const provider = providerFunc((_signal, _req: Request): Promise<Response> => {
      throw new Error("inspectContext must not call the LLM");
    });
    const w = newAgentWorker("agent-ctx", workerLoop(provider), null, null, { limit: 0, onStall: null }, null);

    const rep = await w.inspectContext(undefined);
    expect(rep.budget).toBe(100_000);
    // system-core ("test" + injected current-time preamble) is always present.
    const core = sectionByName(rep, "system-core");
    expect(core, "system-core included").toBeDefined();
    expect(core!.included).toBe(true);
    expect(core!.tokens).toBeGreaterThan(0);
    expect(rep.system).toContain("Current time:");
    w.stop();
  });

  it("returns an error for a turn after the worker was stopped", async () => {
    const w = newAgentWorker("agent-2", workerLoop(constProvider("ok")), null, null, { limit: 0, onStall: null }, null);

    // Stop the worker; a turn submitted afterwards must observe the stop and
    // return an error rather than hang.
    w.stop();
    const [, err] = await Promise.race([
      w.turn(undefined, "after stop"),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("turn did not return after the worker was stopped")), 2000)),
    ]);
    expect(err).not.toBeNull();
  }, 10_000);

  it("keeps a turn succeeding when the checkpoint save fails", async () => {
    let saveCalled = false;
    const saveCkpt = (_id: string, _data: Uint8Array) => {
      saveCalled = true;
      throw new Error("disk full");
    };

    const w = newAgentWorker("agent-3", workerLoop(constProvider("done")), saveCkpt, null, { limit: 0, onStall: null }, null);

    // The turn must succeed even though the checkpoint save fails (non-fatal).
    const [result, err] = await w.turn(undefined, "hello");
    expect(err).toBeNull();
    expect(result).toBe("done");
    expect(saveCalled).toBe(true);
    w.stop();
  });

  it("does not panic on stall detection with no OnStall", async () => {
    // StallConfig.limit set but onStall is null — must not throw.
    const stall: StallConfig = { limit: 2, onStall: null };
    const w = newAgentWorker("agent-4", workerLoop(constProvider("no tools")), null, null, stall, null);

    for (let i = 0; i < 2; i++) {
      const [, err] = await w.turn(undefined, "turn");
      expect(err, `turn ${i + 1}`).toBeNull();
    }
    w.stop();
  });

  // Guards the race that swallowed replies: a client that sends its next
  // message the moment a reply lands must find the worker idle, or the daemon
  // queues the message and its reply goes nowhere. The onComplete callback is
  // held open to widen the window after the reply.
  it("is not busy once its reply was sent", async () => {
    const w: AgentWorker = newAgentWorker("agent-busy", workerLoop(constProvider("ok")), null, null, { limit: 0, onStall: null }, null);

    const release = new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
    w.onComplete = () => void release;

    const [, err] = await w.turn(undefined, "hello");
    expect(err).toBeNull();
    expect(w.isBusy()).toBe(false);
    w.stop();
  });
});
