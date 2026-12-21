import { describe, expect, it } from "vitest";

import type { Msg } from "../protocol/types.js";
import { TypeHumanInputRequired } from "../protocol/types.js";
import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import type { Store } from "../memory/db.js";
import { newHITL, type HITL } from "./hitl.js";
import type { Request, Response, ToolCall } from "../llm/provider.js";
import { rolesTestBuilder, runAgentCall, scriptedProvider, toolNames } from "./builder_roles.test.js";
import "./index.js";

// Port of internal/runtime/hitl_subagent_test.go.

// gateRecorder captures the human_input_required messages a HITL coordinator
// emits, and optionally answers each one so the blocked asker proceeds.
class gateRecorder {
  msgs: Msg[] = [];
  // the owning session each message was emitted to, index-aligned
  to: string[] = [];

  record(agentID: string, msg: Msg): void {
    this.msgs.push(msg);
    this.to.push(agentID);
  }

  snapshot(): [Msg[], string[]] {
    return [[...this.msgs], [...this.to]];
  }
}

// answerWith wires a HITL emit hook that records every prompt and answers it
// with reply, so a gated tool call unblocks instead of waiting out the
// timeout.
function answerWith(hitl: HITL, g: gateRecorder, reply: string): void {
  hitl.setEmit((agentID: string, msg: Msg) => {
    if (msg.type !== TypeHumanInputRequired) {
      return;
    }
    g.record(agentID, msg);
    void hitl.answer(msg.request_id!, reply);
  });
}

// memorySetCall is a tool call the core dispatcher can always serve, used as
// the stand-in for a risky tool listed in [hitl].require_approval.
function memorySetCall(): Response {
  return {
    text: "",
    stopReason: "tool_use",
    toolCalls: [{ ID: "t1", Name: "memory_set", input: `{"key":"k","value":"v"}` } as unknown as ToolCall],
    thinkingUsed: false,
    usage: { inputTokens: 0, outputTokens: 0 },
  };
}

function finalText(text: string): Response {
  return { text, toolCalls: null, stopReason: "end_turn", thinkingUsed: false, usage: { inputTokens: 0, outputTokens: 0 } };
}

// delegateThenGate scripts: root delegates once, the sub-agent calls the
// gated tool, then everyone wraps up.
function delegateThenGate(n: number, _req: Request): Response {
  switch (n) {
    case 1:
      return runAgentCall("store something", "");
    case 2:
      return memorySetCall();
  }
  return finalText("done");
}

describe("sub-agent HITL gates", () => {
  // R-HITL.5: a tool in require_approval that a *sub-agent* reaches for is
  // put to the human, on the owning session's stream and attributed to the
  // sub-agent. Before this, delegation was a way around the gate entirely.
  it("a gated sub-agent tool prompts the owning session", async () => {
    const store = await openTestStore();
    const hitl = newHITL(store, 60_000);
    const g = new gateRecorder();
    answerWith(hitl, g, "yes");

    const p = new scriptedProvider(delegateThenGate);
    const factory = rolesTestBuilder(p, (c) => {
      c.loop.memory = store;
      c.hitl = hitl;
      c.approvalTools = ["memory_set"];
      c.gateSubAgents = true;
    });
    const loop = await factory.Build("root-1", true);
    await loop.run(undefined, "go");

    const [msgs, to] = g.snapshot();
    expect(msgs.length).toBe(1);
    // Routed to the session a human is watching, not the sub-agent's own ID
    // — which is not a session at all, so emitting there would drop the
    // prompt.
    expect(to[0]).toBe("root-1");
    expect(msgs[0]!.agent_id).toBe("root-1");
    // Attribution: without it the user sees a prompt for work they never
    // asked for.
    expect(msgs[0]!.origin).toContain("sub-agent");
    expect(msgs[0]!.origin).toContain("store something");
    expect(msgs[0]!.question).toContain("memory_set");
  });

  // A root session's own gated call is unchanged by all this: still
  // prompted, still unattributed (no sub-agent is involved).
  it("a root gated tool prompt is unattributed", async () => {
    const store = await openTestStore();
    const hitl = newHITL(store, 60_000);
    const g = new gateRecorder();
    answerWith(hitl, g, "yes");

    const p = new scriptedProvider((n: number): Response => (n === 1 ? memorySetCall() : finalText("done")));
    const factory = rolesTestBuilder(p, (c) => {
      c.loop.memory = store;
      c.hitl = hitl;
      c.approvalTools = ["memory_set"];
      c.gateSubAgents = true;
    });
    const loop = await factory.Build("root-1", true);
    await loop.run(undefined, "go");

    const [msgs] = g.snapshot();
    expect(msgs.length).toBe(1);
    expect(msgs[0]!.origin ?? "").toBe("");
  });

  // [hitl].gate_sub_agents = false restores the old behavior: the sub-agent
  // runs the gated tool unprompted. The root's own gate is unaffected.
  it("sub-agent gating can be disabled", async () => {
    const store = await openTestStore();
    const hitl = newHITL(store, 60_000);
    const g = new gateRecorder();
    answerWith(hitl, g, "yes");

    const p = new scriptedProvider(delegateThenGate);
    const factory = rolesTestBuilder(p, (c) => {
      c.loop.memory = store;
      c.hitl = hitl;
      c.approvalTools = ["memory_set"];
      c.gateSubAgents = false;
    });
    const loop = await factory.Build("root-1", true);
    await loop.run(undefined, "go");

    const [msgs] = g.snapshot();
    expect(msgs.length).toBe(0);
  });

  // R-HITL.1's surviving half: a non-interactive root (goal/pursue,
  // reflection, CLI one-shot) has no human attached, so neither it nor its
  // sub-agents are gated — blocking there would hang on a question nobody
  // can see.
  it("a non-interactive root never gates sub-agents", async () => {
    const store = await openTestStore();
    const hitl = newHITL(store, 60_000);
    const g = new gateRecorder();
    answerWith(hitl, g, "yes");

    const p = new scriptedProvider(delegateThenGate);
    const factory = rolesTestBuilder(p, (c) => {
      c.loop.memory = store;
      c.hitl = hitl;
      c.approvalTools = ["memory_set"];
      c.gateSubAgents = true;
    });
    const loop = await factory.Build("root-1", false);
    await loop.run(undefined, "go");

    const [msgs] = g.snapshot();
    expect(msgs.length).toBe(0);
  });

  // Gates propagate, ask_human does not (R-HITL.1). A sub-agent is a bounded
  // worker: it may be stopped for permission, but never gets to interrogate
  // the user itself.
  it("a sub-agent never advertises ask_human", async () => {
    const store = await openTestStore();
    const hitl = newHITL(store, 60_000);
    const g = new gateRecorder();
    answerWith(hitl, g, "yes");

    const p = new scriptedProvider(delegateThenGate);
    const factory = rolesTestBuilder(p, (c) => {
      c.loop.memory = store;
      c.hitl = hitl;
      c.approvalTools = ["memory_set"];
      c.gateSubAgents = true;
    });
    const loop = await factory.Build("root-1", true);
    await loop.run(undefined, "go");

    expect(p.nCalls() >= 2).toBe(true);
    expect(toolNames(p.call(1)).has("ask_human")).toBe(true);
    expect(toolNames(p.call(2)).has("ask_human")).toBe(false);
  });

  // Rejecting a sub-agent's gate fails that tool call, and the failure is
  // the model's to handle — the same contract as a rejected root-session
  // gate.
  it("a sub-agent gate rejection fails the call", async () => {
    const store = await openTestStore();
    const hitl = newHITL(store, 60_000);
    const g = new gateRecorder();
    answerWith(hitl, g, "no");

    let subObservation = "";
    const p = new scriptedProvider((n: number, req: Request): Response => {
      switch (n) {
        case 1:
          return runAgentCall("store something", "");
        case 2:
          return memorySetCall();
        case 3:
          // The sub-agent's next turn carries the rejected call's result.
          for (const m of req.messages ?? []) {
            for (const r of m.ToolResults ?? []) {
              subObservation += r.Content;
            }
          }
          break;
      }
      return finalText("done");
    });
    const factory = rolesTestBuilder(p, (c) => {
      c.loop.memory = store;
      c.hitl = hitl;
      c.approvalTools = ["memory_set"];
      c.gateSubAgents = true;
    });
    const loop = await factory.Build("root-1", true);
    await loop.run(undefined, "go");

    const [msgs] = g.snapshot();
    expect(msgs.length).toBe(1);
    expect(subObservation).toContain("rejected by user");
  });

  // A run_agents fan-out can have several sub-agents at a gate simultaneously.
  // Each must get its own request (distinct IDs), all routed to the one
  // session the human is watching — a shared pending row would collide and
  // one asker would be answered twice while the other waits out its timeout.
  it("parallel sub-agent gates get distinct requests", async () => {
    const fanout = 3;

    const store: Store = await openTestStore();
    const hitl = newHITL(store, 60_000);
    const g = new gateRecorder();

    // Hold every prompt until all `fanout` have arrived, forcing them to be
    // genuinely concurrent rather than serialised by luck of scheduling.
    const held: string[] = [];
    hitl.setEmit((agentID: string, msg: Msg) => {
      if (msg.type !== TypeHumanInputRequired) {
        return;
      }
      g.record(agentID, msg);
      held.push(msg.request_id!);
      if (held.length === fanout) {
        for (const id of [...held]) {
          void hitl.answer(id, "yes");
        }
      }
    });

    const tasks: Array<Record<string, string>> = [];
    for (let i = 0; i < fanout; i++) {
      tasks.push({ task: String.fromCharCode("a".charCodeAt(0) + i) + "-task" });
    }
    const input = JSON.stringify({ tasks, timeout_seconds: 60 });

    let turn = 0;
    const p = new scriptedProvider((_n: number, _req: Request): Response => {
      turn++;
      if (turn === 1) {
        return {
          text: "",
          stopReason: "tool_use",
          toolCalls: [{ ID: "t1", Name: "run_agents", input } as unknown as ToolCall],
          thinkingUsed: false,
          usage: { inputTokens: 0, outputTokens: 0 },
        };
      }
      if (turn <= 1 + fanout) {
        // each sub-agent's first turn hits the gate
        return memorySetCall();
      }
      return finalText("done");
    });

    const factory = rolesTestBuilder(p, (c) => {
      c.loop.memory = store;
      c.hitl = hitl;
      c.approvalTools = ["memory_set"];
      c.gateSubAgents = true;
    });
    const loop = await factory.Build("root-1", true);
    await loop.run(undefined, "go");

    const [msgs, to] = g.snapshot();
    expect(msgs.length).toBe(fanout);
    const ids = new Set<string>();
    msgs.forEach((m, i) => {
      expect(ids.has(m.request_id!), "parallel askers collided on one pending row").toBe(false);
      ids.add(m.request_id!);
      expect(to[i]).toBe("root-1");
      expect(m.origin !== "").toBe(true);
    });
  }, 20_000);
});
