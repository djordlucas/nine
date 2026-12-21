import net from "node:net";
import { describe, expect, it } from "vitest";

import { registerSkillTools } from "../agent/register_skills.js";
import type { Report } from "../context/report.js";
import { providerFunc, type Request } from "../llm/provider.js";
import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import type { Store } from "../memory/db.js";
import { SkillSourceAgent, type Skill } from "../memory/skills.js";
import { Client } from "../protocol/client.js";
import { TypeError as TypeErrorMsg, type StatusInfo } from "../protocol/types.js";
import { InternalAgent } from "./agents.js";
import { newDaemon, type Daemon, type RoleParams, type queryBackend } from "./daemon.js";
import { OrchestratorRole } from "./roles.js";
import { newInMemoryCheckpointStore, newInMemoryNotifStore } from "./store.js";
import { dial, finalResp, makeFactory, seqProvider, startDaemon } from "./harness.test.js";
import type { TurnOptions } from "./agent_worker.js";
import type { SessionEvent } from "../memory/events.js";
import "./index.js";

// Port of internal/runtime/daemon_test.go's unit tests (the helpers live in
// harness.test.js).

describe("daemon", () => {
  it("new conversation turns", async () => {
    const provider = seqProvider([finalResp("hello")]);
    const [, sock] = await startDaemon(makeFactory(provider), null, null);
    const c = await dial(sock);

    const id = await c.newConversation();
    expect(id).not.toBe("");

    const resp = await c.turn(id, "say hi");
    expect(resp).toBe("hello");
  });

  it("context inspection end to end", async () => {
    // The provider fails the test if called: `context` must never trigger an
    // LLM round-trip, even end-to-end through the daemon.
    let called = false;
    const provider = providerFunc(() => {
      called = true;
      return Promise.resolve(finalResp(""));
    });
    const [, sock] = await startDaemon(makeFactory(provider), null, null);
    const c = await dial(sock);

    const id = await c.newConversation();

    const raw = await c.context(id);
    const rep = JSON.parse(raw) as Report;
    expect(rep.budget).toBe(100_000);
    expect(rep.sections.length > 0).toBe(true);
    expect(rep.system).toContain("test agent");
    expect(called).toBe(false);

    // An unknown session id is a clean error, not a panic.
    await expect(c.context("no-such-id")).rejects.toThrow();
  });

  it("unknown conversation", async () => {
    const provider = seqProvider([finalResp("hi")]);
    const [, sock] = await startDaemon(makeFactory(provider), null, null);
    const c = await dial(sock);

    await expect(c.turn("no-such-id", "hello")).rejects.toThrow();
  });

  it("concurrent independent routing", async () => {
    // Two clients with different agent IDs must receive independent responses.
    const received = new Map<string, string>(); // agentID → response
    let callN = 0;
    const provider = providerFunc(() => {
      callN++;
      return Promise.resolve(finalResp(`response-${callN}`));
    });

    const [, sock] = await startDaemon(makeFactory(provider), null, null);

    const run = async (): Promise<void> => {
      const c = await Client.connect(sock);
      const id = await c.newConversation();
      const resp = await c.turn(id, "hi");
      received.set(id, resp);
      c.close();
    };
    await Promise.all([run(), run()]);

    expect(received.size).toBe(2);
    // Each conversation gets its own response (no cross-contamination).
    const ids = [...received.keys()];
    expect(ids[0] === ids[1]).toBe(false);
    expect(received.get(ids[0]!) === received.get(ids[1]!)).toBe(false);
  });

  it("attach resumes the checkpoint", async () => {
    const ckpt = newInMemoryCheckpointStore();
    const responses = [finalResp("turn1"), finalResp("turn2-after-attach")];
    const provider = seqProvider(responses);

    const [, sock] = await startDaemon(makeFactory(provider), ckpt, null);
    const c = await dial(sock);

    // First turn — establishes history in the checkpoint.
    const id = await c.newConversation();
    await c.turn(id, "first message");

    // Simulate reconnect: create a new daemon backed by the same checkpoint
    // store.
    const [, sock2] = await startDaemon(makeFactory(provider), ckpt, null);
    const c2 = await dial(sock2);

    await c2.attach(id);
    const resp = await c2.turn(id, "second message");
    expect(resp).toBe("turn2-after-attach");
  });

  // Stopping a session drops it from daemon status and deletes its
  // checkpoint, so it cannot be attached again.
  it("stop session", async () => {
    const ckpt = newInMemoryCheckpointStore();
    const provider = seqProvider([finalResp("hi")]);
    const [, sock] = await startDaemon(makeFactory(provider), ckpt, null);
    const c = await dial(sock);

    const id = await c.newConversation();
    await c.turn(id, "first message"); // establishes a checkpoint
    expect(ckpt.load(id)[1]).toBe(true);

    const msg = await c.stopSession(id, false);
    expect(msg).toContain("stopped");

    // The session is gone from status and its checkpoint is deleted.
    const info = await c.status();
    expect(info.agents.find((a) => a.id === id)).toBeUndefined();
    expect(ckpt.load(id)[1]).toBe(false);
  });

  // Stopping an unknown id is reported as an error.
  it("stop session not found", async () => {
    const ckpt = newInMemoryCheckpointStore();
    const provider = seqProvider([]);
    const [, sock] = await startDaemon(makeFactory(provider), ckpt, null);
    const c = await dial(sock);

    await expect(c.stopSession("no-such-session", false)).rejects.toThrow();
  });

  // --all clears every active session.
  it("stop all sessions", async () => {
    const ckpt = newInMemoryCheckpointStore();
    const provider = seqProvider([finalResp("a"), finalResp("b")]);
    const [, sock] = await startDaemon(makeFactory(provider), ckpt, null);
    const c = await dial(sock);

    for (const m of ["one", "two"]) {
      const id = await c.newConversation();
      await c.turn(id, m);
    }

    await c.stopSession("", true);
    const info = await c.status();
    expect(info.agents.length).toBe(0);
  });

  it("notification prepend", async () => {
    const notif = newInMemoryNotifStore();

    let captured: Request | null = null;
    const provider = providerFunc((_signal, req) => {
      captured = req;
      return Promise.resolve(finalResp("ok"));
    });

    const [, sock] = await startDaemon(makeFactory(provider), null, notif);
    const c = await dial(sock);

    const id = await c.newConversation();

    await notif.add(id, "background task completed");
    await c.turn(id, "what's new?");

    // The notification should be prepended to the user message.
    const found = (captured!.messages ?? []).some((m) => m.Text.includes("background task completed"));
    expect(found).toBe(true);
  });

  it("three turns history", async () => {
    const responses = [finalResp("reply-1"), finalResp("reply-2"), finalResp("reply-3")];
    const provider = seqProvider(responses);

    const [, sock] = await startDaemon(makeFactory(provider), null, null);
    const c = await dial(sock);

    const id = await c.newConversation();

    for (let i = 0; i < 3; i++) {
      const want = `reply-${i + 1}`;
      const got = await c.turn(id, `message ${i + 1}`);
      expect(got).toBe(want);
    }
  });

  it("invalid JSON", async () => {
    const provider = seqProvider([]);
    const [, sock] = await startDaemon(makeFactory(provider), null, null);

    const reply = await new Promise<string>((resolve, reject) => {
      const conn = net.connect(sock);
      conn.on("error", reject);
      conn.on("connect", () => {
        conn.write("not-json\n");
      });
      conn.on("data", (d) => {
        resolve(d.toString("utf8"));
        conn.destroy();
      });
    });
    const msg = JSON.parse(reply) as { type: string };
    expect(msg.type).toBe(TypeErrorMsg);
  });

  // ---- status / list_goals ----

  it("status", async () => {
    const provider = seqProvider([finalResp("ok")]);
    const [d, sock] = await startDaemon(makeFactory(provider), null, null);
    // Wire a queue-stat source so status surfaces LLM back-pressure (in prod
    // this is agentBuilder.queueDepth; here a fixed stub is enough to prove
    // the daemon threads it through).
    d.setQueueStatFn(async () => ({ pending: 3, inflight: 1, maxConcurrent: 4 }));
    const c = await dial(sock);

    // Create a conversation so there's at least one agent. The reply carries
    // the session's resolved role (orchestrator for a normal conversation).
    const [id, role] = await c.newConversationInteractive(false);
    expect(role).toBe(OrchestratorRole);

    const info: StatusInfo = await c.status();
    expect(info.uptime).not.toBe("");
    const found = info.agents.find((a) => a.id === id);
    expect(found, `agent ${id} not in status agents`).toBeDefined();
    expect(found!.role).toBe(OrchestratorRole);
    expect(info.llm_queue).toBeDefined();
    expect(info.llm_queue!.pending).toBe(3);
    expect(info.llm_queue!.inflight).toBe(1);
    expect(info.llm_queue!.max_concurrent).toBe(4);
  });

  // A new conversation must be in the durable session list immediately (not
  // only after its first checkpoint) and must journal a session_created
  // event, so the web roster can refresh the moment one is created from
  // anywhere.
  it("new conversation is listed and journaled", async () => {
    const store = await openTestStore();
    const provider = seqProvider([]);
    const [d, sock] = await startDaemon(makeFactory(provider), null, null);
    d.configureMemory(store);
    const sink = new captureSink();
    d.setEventSink(sink);

    const c = await dial(sock);
    const id = await c.newConversation();

    const listed = (store.sessionList() ?? []).some((s) => s.id === id);
    expect(listed).toBe(true);

    const journaled = sink.evs.some((ev) => ev.agent_id === id && ev.type === "session_created");
    expect(journaled).toBe(true);
  });

  it("list goals", async () => {
    const provider = seqProvider([]);
    const [d, sock] = await startDaemon(makeFactory(provider), null, null);
    const c = await dial(sock);

    // mockGoalStore: a minimal queryBackend stub for the list_goals verb.
    d.configureMemory({
      goalList: () => [{ id: "g1", description: "achieve greatness", status: "active" }],
    } as unknown as queryBackend);

    const raw = await c.listGoals();
    expect(raw).toContain("g1");
    expect(raw).toContain("achieve greatness");
  });

  // plugin_call reaches a core-intercepted tool. list_tools advertises
  // skill_*, memory_*, file_* and doc_* under the "core" plugin, but no
  // subprocess serves them, so a plugin-only lookup answered "unknown tool"
  // for a tool the client had just been shown.
  it("plugin_call reaches core tools", async () => {
    const store: Store = await openTestStore();
    store.skillUpsert({
      name: "deploy-checklist",
      description: "Steps to verify before shipping a release build.",
      source: SkillSourceAgent,
      tags: null,
    } as Skill);
    const { newDispatcher } = await import("../agent/dispatcher.js");
    const core = newDispatcher();
    registerSkillTools(core, store, null, null);

    const [d, sock] = await startDaemon(makeFactory(seqProvider([])), null, null);
    d.configureCoreTools(core);
    const c = await dial(sock);

    const out = await c.pluginCall("skill_list", {});
    expect(out).toContain("deploy-checklist");
  });

  // A tool the core dispatcher does not hold still falls through to the
  // plugin lookup rather than being answered by core.
  it("plugin_call unknown tool falls through", async () => {
    const { newDispatcher } = await import("../agent/dispatcher.js");
    const [d, sock] = await startDaemon(makeFactory(seqProvider([])), null, null);
    d.configureCoreTools(newDispatcher()); // core holds nothing
    const c = await dial(sock);

    let msg = "";
    try {
      await c.pluginCall("no_such_tool", {});
    } catch (e) {
      msg = (e as Error).message;
    }
    // No plugin manager is configured here, so the fall-through path is the
    // one that reports it.
    expect(msg).toContain("plugin caller not available");
  });

  // ---- integration test ----

  it("daemon integration", async () => {
    // Start daemon with mock LLM (no real API key needed).
    const ckpt = newInMemoryCheckpointStore();
    const notif = newInMemoryNotifStore();

    const allResponses = [
      finalResp("turn-1-reply"),
      finalResp("turn-2-reply"),
      finalResp("turn-3-reply"),
      finalResp("after-reconnect"),
      finalResp("with-notification"),
    ];
    const provider = seqProvider(allResponses);
    const factory = makeFactory(provider);

    const [, sock] = await startDaemon(factory, ckpt, notif);
    const c = await dial(sock);

    // Start conversation.
    const id = await c.newConversation();

    // 3 turns.
    for (let i = 1; i <= 3; i++) {
      const got = await c.turn(id, `turn ${i}`);
      expect(got).toBe(`turn-${i}-reply`);
    }
    c.close();

    // Reconnect via a new daemon instance backed by the same checkpoint
    // store.
    const [, sock2] = await startDaemon(factory, ckpt, notif);
    const c2 = await dial(sock2);

    await c2.attach(id);
    const resp = await c2.turn(id, "continuing after reconnect");
    expect(resp).toBe("after-reconnect");

    // Notification delivery.
    await notif.add(id, "async event arrived");
    let captured: Request | null = null;
    const capturingProvider = providerFunc((_signal, req) => {
      captured = req;
      return Promise.resolve(finalResp("with-notification"));
    });
    const [, sock3] = await startDaemon(makeFactory(capturingProvider), ckpt, notif);
    const c3 = await dial(sock3);
    await c3.attach(id);
    await c3.turn(id, "check notifications");

    const found = (captured!.messages ?? []).some((m) => m.Text.includes("async event arrived"));
    expect(found).toBe(true);
  }, 20_000);

  // A condition trigger wakes a session with a turn nobody waits on. Its
  // reply must not block the worker: the session has to answer the next
  // turn, and stop.
  it("a woken session keeps taking turns", async () => {
    let calls = 0;
    const provider = providerFunc(() => {
      calls++;
      return Promise.resolve(calls === 1 ? finalResp("handled the finding") : finalResp("still here"));
    });
    const [d, sock] = await startDaemon(makeFactory(provider), null, null);
    const c = await dial(sock);

    const id = await c.newConversation();
    expect(d.wakeAgent(id, "the predicate found something", 1)).toBe(true);
    const deadline = Date.now() + 5000;
    while (calls < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const resp = await c.turn(id, "anything new?");
    expect(resp).toBe("still here");
  }, 20_000);

  // The generated-tools tier is gone (adr/modular_nine.md §9.10): the
  // operator's tool_delete is answered with the removal, not a roster of
  // deletable tools.
  it("operator tool_delete refuses", async () => {
    const [, sock] = await startDaemon(makeFactory(seqProvider([])), null, null);
    const c = await dial(sock);

    let msg = "";
    try {
      await c.deleteTool("mine");
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain("generated-tools tier is removed");
  });

  // A process's turn runs in its own session, created on first use and
  // reused afterwards: the second turn's request carries the first exchange.
  it("a process turn runs in the process session", async () => {
    const requests: Request[] = [];
    const provider = providerFunc((_signal, req) => {
      requests.push(req);
      return Promise.resolve(finalResp(`reply ${requests.length}`));
    });
    const [d] = await startDaemon(makeFactory(provider), null, null);

    for (let i = 0; i < 2; i++) {
      const got = await d.processTurn(undefined, "digest-session", {} as RoleParams, "tick", { trigger: "idle" } as TurnOptions);
      expect(got[0]).toBe(`reply ${i + 1}`);
    }
    const last = requests[requests.length - 1]!;
    const sawFirstReply = (last.messages ?? []).some((m) => m.Role === "assistant" && m.Text === "reply 1");
    expect(sawFirstReply).toBe(true);
  });

  // A fresh turn starts from an empty history: the model sees only its own
  // text, not the turn before it.
  it("a fresh process turn sees no earlier turn", async () => {
    const requests: Request[] = [];
    const provider = providerFunc((_signal, req) => {
      requests.push(req);
      return Promise.resolve(finalResp(`reply ${requests.length}`));
    });
    const [d] = await startDaemon(makeFactory(provider), null, null);

    for (const text of ["first tick", "second tick"]) {
      await d.processTurn(undefined, "goal-session", {} as RoleParams, text, { trigger: "idle", fresh: true } as TurnOptions);
    }
    for (const m of requests[requests.length - 1]!.messages ?? []) {
      expect(m.Text.includes("first tick")).toBe(false);
      expect(m.Text === "reply 1").toBe(false);
    }
  });

  // A goal-bound process session that stalls — turns calling no tool —
  // pauses its goal, as the pursue routine did.
  it("a stalled goal session pauses its goal", async () => {
    const store = await openTestStore();
    store.goalCreate("g1", "keep notes tidy", "", "operator");
    const provider = seqProvider([]); // every turn answers "done", calling no tool
    const a = new InternalAgent();
    a.build = makeFactory(provider);
    a.stall = { limit: 2, onStall: null };
    const d = newDaemon("", a, null);
    d.configureProcesses(store, null);

    for (let i = 0; i < 2; i++) {
      await d.processTurn(undefined, "g1", { ownsGoal: true } as RoleParams, "tick", { trigger: "idle" } as TurnOptions);
    }
    const g = store.goalGet("g1");
    expect(g).not.toBeNull();
    expect(g!.status).toBe("paused");
  });
});

// captureSink records journaled events synchronously.
class captureSink {
  evs: SessionEvent[] = [];

  append(ev: SessionEvent): void {
    this.evs.push(ev);
  }

  async close(): Promise<void> {}
}
