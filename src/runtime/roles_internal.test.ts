import { describe, expect, it } from "vitest";

import type { BudgetConfig } from "../config/config.js";
import { openTestStore } from "../memory/helpers.test.js";
import { newDaemon } from "./daemon.js";
import { processRole } from "./handlers.js";
import { PursueRole } from "./roles.js";
import { reconcileSelfReflection } from "./bootstrap.js";
import { InternalAgent } from "./agents.js";
import type { RoleParams } from "./daemon.js";
import "./index.js";

// Port of internal/runtime/roles_internal_test.go.

// A session a process drives runs under that process's role
// (adr/process-sessions.md): the pursue role for a goal session, a standing
// agent's declared work role, the reflection role for self-reflection. Any
// other session is a conversation.
describe("processRole", () => {
  it("comes from the session's owning process", async () => {
    const store = await openTestStore();
    const a = new InternalAgent();
    a.build = () => null as never;
    const d = newDaemon("", a, null);
    d.configureProcesses(store, null);
    const signal = undefined;

    expect(await d.spawnGoalSession(signal, "tidy", "")).toBe(true);
    expect(await d.spawnStandingSession(signal, "sec-watch", "monitor", true, 3_600_000, "", {} as BudgetConfig)).toBe(true);
    expect(await d.spawnStandingSession(signal, "plain", "", false, 3_600_000, "", {} as BudgetConfig)).toBe(true);
    // Reflection is no longer a process-owned session (per-agent child agent,
    // reflect_agent.go), so reconcile creates nothing here.
    reconcileSelfReflection(store, 3_600_000);

    const cases: Array<{ session: string; want: RoleParams }> = [
      { session: "tidy", want: { role: PursueRole, ownsGoal: true, delegates: false, process: true } },
      { session: "sec-watch", want: { role: "monitor", ownsGoal: true, delegates: true, process: true } },
      { session: "plain", want: { role: PursueRole, ownsGoal: true, delegates: false, process: true } },
    ];
    for (const tc of cases) {
      const [got, ok] = processRole(d, tc.session);
      expect(ok, tc.session).toBe(true);
      expect(got, tc.session).toEqual(tc.want);
    }
    const [, ok] = processRole(d, "a-conversation");
    expect(ok).toBe(false);
  });
});
