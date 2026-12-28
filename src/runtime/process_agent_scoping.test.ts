import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DefaultAgentID, openAgentStores, type AgentStores } from "../memory/agent_stores.js";
import { ProcessRunning, ProcessSlice, ProcessStopped } from "../memory/processes.js";
import { newAgentStoreRouter } from "./agent_stores.js";
import {
  migrateProcessesToAgentStores,
  ProcessesMigrationFlag,
} from "./processes_agent_migration.js";
import "../memory/processes.js";
import "../memory/goals.js";
import "../memory/agent_stores.js";

function tmpDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "nine-process-scoping-"));
}

// Processes and goals are agent-owned (adr/agent-db-consolidation.md §1): a
// process's row lives in the database of the agent its session runs from (or
// the default agent when it has none), each agent holds and fires its own
// schedules, and reads fan out across the open agent databases.
describe("processes agent scoping", () => {
  it("routes process rows to the owning agent and fans reads out", async () => {
    const dir = tmpDir();
    const m = await openAgentStores(path.join(dir, "nine.db"), 0);
    try {
      const reg = m.registry();
      reg.sessionIndexSet("conv_a", "agent_a", "active");
      reg.sessionIndexSet("conv_b", "agent_b", "active");
      const router = newAgentStoreRouter(m);
      router.noteOpen("agent_a", await m.agentStore("agent_a"));
      router.noteOpen("agent_b", await m.agentStore("agent_b"));
      const def = await m.agentStore(DefaultAgentID);
      router.noteOpen(DefaultAgentID, def);

      // A process driving a session lands in that session's agent's database;
      // a process with no session lands in the default agent's.
      router.processUpsertDefinition({
        id: "goal:g1",
        tool: "pursue",
        mode: "live",
        state: "",
        session_id: "conv_a",
        owner: true,
        goal_id: "g1",
      });
      router.processUpsertDefinition({
        id: "watcher",
        tool: "watch",
        mode: ProcessSlice,
        state: "",
        owner: true,
      });
      const a = await m.agentStore("agent_a");
      const b = await m.agentStore("agent_b");
      const [, okA] = a.processGet("goal:g1");
      const [, okDef] = def.processGet("watcher");
      expect(okA).toBe(true);
      expect(okDef).toBe(true);
      const [, okB] = b.processGet("goal:g1");
      expect(okB).toBe(false);

      // Daemon-wide reads merge every open store; writes by id route to the
      // store holding the row.
      const list = router.processList() ?? [];
      expect(list.map((p) => p.id).sort()).toEqual(["goal:g1", "watcher"]);
      expect(router.processSetState("watcher", ProcessRunning)).toBe(true);
      const [w] = def.processGet("watcher");
      expect(w.state).toBe(ProcessRunning);
      // The goal process's row defaults to running, so the watcher makes two.
      expect(router.processesRunning()).toBe(2);
      expect(router.processStop("watcher", "operator")).toBe(true);
      const [w2] = def.processGet("watcher");
      expect(w2.state).toBe(ProcessStopped);
      router.processDelete("watcher");
      expect(router.processGet("watcher")[1]).toBe(false);

      // A goal bound to a process is found in whatever agent db holds it, and
      // the goal's process routes there on its next upsert.
      a.goalCreate("g1", "ship it", "", "conversation");
      router.processUpsertDefinition({
        id: "goal:g1",
        tool: "pursue",
        mode: "live",
        state: "",
        session_id: "g1",
        owner: true,
        goal_id: "g1",
      });
      const [, stillA] = a.processGet("goal:g1");
      expect(stillA).toBe(true);
      const goals = router.goalList() ?? [];
      expect(goals.map((g) => g.id)).toEqual(["g1"]);
      router.goalUpdateStatus("g1", "paused");
      expect(a.goalGet("g1")?.status).toBe("paused");
      // The operator surface seats in the default agent's database.
      router.goalCreate("g9", "operator goal", "", "config");
      expect(def.goalGet("g9")?.description).toBe("operator goal");
    } finally {
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates the registry's legacy rows once and clears the copies", async () => {
    const dir = tmpDir();
    const m = await openAgentStores(path.join(dir, "nine.db"), 0);
    try {
      const reg = m.registry();
      reg.sessionIndexSet("conv_a", "agent_a", "active");
      // Legacy shape: rows in the registry, verbatim run state included.
      reg.processUpsertDefinition({
        id: "goal:g1",
        tool: "pursue",
        mode: "live",
        state: "",
        session_id: "conv_a",
        owner: true,
        goal_id: "g1",
      });
      reg.processSetState("goal:g1", ProcessRunning);
      reg.goalCreate("g1", "ship it", "conv_a", "conversation");
      reg.processUpsertDefinition({
        id: "watcher",
        tool: "watch",
        mode: ProcessSlice,
        state: "",
        owner: true,
      });

      await migrateProcessesToAgentStores(m);

      const a = await m.agentStore("agent_a");
      const def = await m.agentStore(DefaultAgentID);
      const [p, okA] = a.processGet("goal:g1");
      expect(okA).toBe(true);
      expect(p.state).toBe(ProcessRunning);
      expect(a.goalGet("g1")?.description).toBe("ship it");
      const [, okDef] = def.processGet("watcher");
      expect(okDef).toBe(true);
      // The registry copies are gone: a row left behind would fire twice.
      expect(reg.processList()).toBe(null);
      expect(reg.goalList()).toBe(null);
      const [, flag] = reg.get(ProcessesMigrationFlag);
      expect(flag).toBe(true);

      // Idempotent across boots: a re-run copies nothing new.
      const [, again] = def.processGet("watcher");
      expect(again).toBe(true);
      await migrateProcessesToAgentStores(m);
      expect(a.processList()?.length).toBe(1);
    } finally {
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
