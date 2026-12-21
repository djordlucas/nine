import { describe, expect, it } from "vitest";

import type { Loop } from "../agent/loop.js";
import { InternalAgent } from "./agents.js";
import type { LoopFactory, RoleParams } from "./daemon.js";
import { newSupervisor } from "./supervisor.js";
import type { StallConfig } from "./agent_worker.js";

// Port of internal/runtime/agents_test.go.

const nilLoop: LoopFactory = (_id: string, _p: RoleParams): Loop => null as unknown as Loop;

// Without a supervisor or notification store, a session has no hooks: no stall
// detection, no notifications, no completion callback.
describe("InternalAgent", () => {
  it("has no hooks without a supervisor", async () => {
    const a = new InternalAgent();
    a.build = nilLoop;
    const s = await a.newSession("a", {} as RoleParams);
    expect(s.stall.limit).toBe(0);
    expect(s.stall.onStall).toBeNull();
    expect(s.notifications).toBeNull();
    expect(s.onComplete).toBeNull();
  });

  // A supervisor brings a goal session stall detection after five quiet turns,
  // and every session a completion callback; a session that owns no goal does
  // not stall. An explicit stall config takes precedence over the default.
  it("wires supervisor hooks per session", async () => {
    const sup = newSupervisor(8);
    const withSup = () => {
      const a = new InternalAgent();
      a.build = nilLoop;
      a.supervisor = sup;
      return a;
    };

    const s = await withSup().newSession("a", { ownsGoal: true } as RoleParams);
    expect(s.stall.limit).toBe(5);
    expect(s.stall.onStall).not.toBeNull();
    const c = await withSup().newSession("self-reflection", {} as RoleParams);
    expect(c.stall.limit).toBe(0);
    expect(s.onComplete).not.toBeNull();

    const own: StallConfig = { limit: 2, onStall: () => {} };
    const a = withSup();
    a.stall = own;
    const s2 = await a.newSession("a", {} as RoleParams);
    expect(s2.stall.limit).toBe(2);
  });
});
