import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { newDispatcher } from "../agent/dispatcher.js";
import { newLoop } from "../agent/loop.js";
import { registerGapReport } from "../agent/register_subagents.js";
import { registerMemoryTools } from "../agent/register_memory.js";
import { registerSkillTools } from "../agent/register_skills.js";
import { newBuilder } from "../context/builder.js";
import { embedderFunc, type Embedder } from "../embed/embedder.js";
import { PriorityConversation, providerFunc, type Provider, type Request, type Response, type ToolCall } from "../llm/provider.js";
import { newQueue } from "../llm/queue.js";
import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import { Client } from "../protocol/client.js";
import { InternalAgent } from "./agents.js";
import { newDaemon, type RoleParams } from "./daemon.js";
import { EventGapReported, EventGoalStalls, newSupervisor, type Event } from "./supervisor.js";
import { fakeEventStore } from "./supervisor.test.js";
import { finalResp, makeFactory } from "./harness.test.js";
import "./index.js";

// Port of internal/runtime/protocol_test.go.

// mockEmbedder returns a fixed vector for any text.
function mockEmbedder(vec: number[]): Embedder {
  return embedderFunc(async (_signal: AbortSignal | undefined, _text: string) => [...vec]);
}

async function eventually(what: string, ok: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5000;
  for (;;) {
    if (await ok()) return;
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

// ---- stall detection ----

describe("stall detection", () => {
  it("fires after the Nth no-tool turn", async () => {
    const stallLimit = 3;

    const sup = newSupervisor(16);
    const supStore = new fakeEventStore();
    sup.attach(supStore);
    const supCtrl = new AbortController();
    void sup.run(supCtrl.signal).catch(() => {});
    const cleanups: Array<() => void> = [];
    cleanups.push(() => supCtrl.abort());

    // LLM always answers without using any tools — triggers the stall counter.
    const provider = providerFunc((_signal: AbortSignal | undefined, _req: Request) =>
      Promise.resolve(finalResp("just talking")),
    );

    const stallCh: string[] = [];

    const factory = (id: string, _p: RoleParams) =>
      newLoop(
        { systemCore: "test", priority: PriorityConversation },
        newBuilder({ budget: 100_000 }),
        newQueue(provider, 1),
        newDispatcher(),
      );

    const dir = mkdtempSync(path.join(tmpdir(), "nine-stall-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const sockPath = path.join(dir, "s.sock");
    const a = new InternalAgent();
    a.build = factory;
    a.stall = {
      limit: stallLimit,
      onStall: (agentID: string) => {
        sup.post({ kind: EventGoalStalls, agentID, payload: "" });
        stallCh.push(agentID);
      },
    };
    const d = newDaemon(sockPath, a, null);
    const ctrl = new AbortController();
    cleanups.push(() => {
      ctrl.abort();
      void d.stop();
    });
    void d.start(ctrl.signal).catch(() => {});

    // waitForSock
    const c = await waitForSock(sockPath);
    cleanups.push(() => c.close());

    const id = await c.newConversation();

    // Send stallLimit turns with no tool calls; the stall should fire after
    // the Nth turn.
    for (let i = 0; i < stallLimit; i++) {
      await c.turn(id, "say something");
    }

    await eventually("the stall event", () => stallCh.length > 0);
    expect(stallCh[0]).toBe(id);
    expect(supStore.eventsOfKind(EventGoalStalls).length > 0).toBe(true);
    for (const fn of cleanups.splice(0)) fn();
  }, 20_000);
});

async function waitForSock(sockPath: string): Promise<Client> {
  for (let i = 0; i < 200; i++) {
    try {
      return await Client.connect(sockPath);
    } catch {
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  throw new Error("daemon socket never appeared: " + sockPath);
}

// ---- gap_report ----

describe("gap_report", () => {
  it("posts the gap to the supervisor", async () => {
    const sup = newSupervisor(16);
    const supStore = new fakeEventStore();
    sup.attach(supStore);
    const supCtrl = new AbortController();
    void sup.run(supCtrl.signal).catch(() => {});
    const cleanups: Array<() => void> = [];
    cleanups.push(() => supCtrl.abort());

    let postedDesc = "";
    let called = 0;
    const realProvider: Provider = providerFunc((_signal: AbortSignal | undefined, _req: Request) => {
      called++;
      if (called === 1) {
        // LLM calls gap_report on turn 1.
        const resp: Response = {
          text: "",
          toolCalls: [{ ID: "tc1", Name: "gap_report", input: `{"description":"no file rename tool exists"}` } as unknown as ToolCall] as ToolCall[],
          stopReason: "tool_use",
          thinkingUsed: false,
          usage: { inputTokens: 0, outputTokens: 0 },
        };
        return Promise.resolve(resp);
      }
      return Promise.resolve(finalResp("reported"));
    });

    const factory = (id: string, _p: RoleParams) => {
      const dispatcher = newDispatcher();
      registerGapReport(dispatcher, (desc: string) => {
        postedDesc = desc;
        sup.post({
          kind: EventGapReported,
          agentID: id,
          payload: desc,
        } as Event);
      });
      return newLoop(
        { systemCore: "test", priority: PriorityConversation },
        newBuilder({ budget: 100_000 }),
        newQueue(realProvider, 1),
        dispatcher,
      );
    };

    const dir = mkdtempSync(path.join(tmpdir(), "nine-gap-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const sockPath = path.join(dir, "s.sock");
    const a = new InternalAgent();
    a.build = factory;
    const dm = newDaemon(sockPath, a, null);
    const ctrl = new AbortController();
    cleanups.push(() => {
      ctrl.abort();
      void dm.stop();
    });
    void dm.start(ctrl.signal).catch(() => {});

    const c = await waitForSock(sockPath);
    cleanups.push(() => c.close());

    const id = await c.newConversation();
    await c.turn(id, "try to rename a file");

    // Verify the supervisor received the event.
    await eventually("the gap event", () => supStore.eventsOfKind(EventGapReported).length > 0);
    expect(supStore.eventsOfKind(EventGapReported)[0]!.payload).toBe("no file rename tool exists");
    expect(postedDesc).toBe("no file rename tool exists");
    for (const fn of cleanups.splice(0)) fn();
  }, 20_000);
});

// ---- memory_embed / memory_query (unit) ----

describe("memory tools", () => {
  it("memory_embed stores the vector", async () => {
    const store = await openTestStore();
    const fixedVec = [0.1, 0.2, 0.3];
    const emb = mockEmbedder(fixedVec);

    const d = newDispatcher();
    registerMemoryTools(d, store, emb, [], false);

    const res = await d.dispatch(undefined, "memory_embed", {
      id: "test-1",
      namespace: "notes",
      key: "note1",
      text: "hello world",
    });
    expect(res.output).toContain("3-dim");
    // Verify the vector was actually stored.
    const results = store.vectorQuery("notes", fixedVec, 1) ?? [];
    expect(results.length > 0).toBe(true);
    expect(results[0]!.key).toBe("note1");
  });

  it("memory_query returns the hit", async () => {
    const store = await openTestStore();
    const fixedVec = [0.1, 0.2, 0.3];
    const emb = mockEmbedder(fixedVec);

    // Pre-seed a vector so the query returns a result.
    store.vectorStore("n:note1", "notes", "note1", fixedVec);

    const d = newDispatcher();
    registerMemoryTools(d, store, emb, [], false);

    const res = await d.dispatch(undefined, "memory_query", {
      namespace: "notes",
      query: "hello",
      top_k: 3,
    });
    expect(res.output).toContain("note1");
  });

  // ---- skill tools ----

  it("skill_write indexes the skill", async () => {
    const store = await openTestStore();
    const vec = [1, 0, 0];
    const emb = mockEmbedder(vec);

    const d = newDispatcher();
    registerSkillTools(d, store, emb, null);

    await d.dispatch(undefined, "skill_write", {
      name: "my-skill",
      description: "does something useful",
      content: "steps",
    });
    const results = store.vectorQuery("skills", vec, 1) ?? [];
    expect(results.length > 0).toBe(true);
    expect(results[0]!.key).toBe("my-skill");
  });

  // TestMemoryEmbedQueryIntegration wires the real memory tools to a
  // deterministic embedder, so it needs no model and runs everywhere.
  it("embed/query integration", async () => {
    const store = await openTestStore();

    // A deterministic fake embedder (no Ollama needed): different texts get
    // slightly different vectors so the query works.
    let embedCallCount = 0;
    const deterministicEmbed = embedderFunc(async (_signal: AbortSignal | undefined, _text: string) => {
      embedCallCount++;
      return [embedCallCount * 0.1, 1 - embedCallCount * 0.1, 0.5];
    });

    const d = newDispatcher();
    registerMemoryTools(d, store, deterministicEmbed, [], false);

    // Embed a sentence.
    const res = await d.dispatch(undefined, "memory_embed", {
      id: "integ-1",
      namespace: "test",
      key: "sentence1",
      text: "the quick brown fox",
    });
    expect(res.output).toContain("dim");

    // Query for it — the store has only one entry, so it is the top result.
    const qres = await d.dispatch(undefined, "memory_query", {
      namespace: "test",
      query: "fox running fast",
      top_k: 1,
    });
    expect(qres.output).toContain("sentence1");
  });
});
