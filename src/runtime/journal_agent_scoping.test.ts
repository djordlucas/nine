import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DefaultAgentID, openAgentStores, type AgentStores } from "../memory/agent_stores.js";
import { installEventSeqAllocator } from "../memory/events.js";
import { newAgentStoreRouter } from "./agent_stores.js";
import { JournalMigrationFlag, migrateJournalToAgentStores } from "./journal_agent_migration.js";
import "../memory/events.js";
import "../memory/cursors.js"; // installs Store.prototype.sessionEventsAfter/Bounds
import "../memory/agent_stores.js";
import "../memory/processes.js";
import "../memory/goals.js";

function tmpDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "nine-journal-scoping-"));
}

// The journal is split by origin (adr/agent-db-consolidation.md §6a): agent
// events are stored in the agent's own database, daemon events in the
// registry, and the merged journal keeps one seq order — the order the
// wire's journal_follow cursor (R-PROTO.15) and the subscribers depend on.
describe("journal agent scoping", () => {
  it("routes appends by origin and merges reads on the shared seq", async () => {
    const dir = tmpDir();
    const m = await openAgentStores(path.join(dir, "nine.db"), 0);
    installEventSeqAllocator(null);
    try {
      const reg = m.registry();
      reg.sessionIndexSet("conv_a", "agent_a", "active");
      reg.sessionIndexSet("conv_b", "agent_b", "active");
      const router = newAgentStoreRouter(m);
      router.noteOpen("agent_a", await m.agentStore("agent_a"));
      router.noteOpen("agent_b", await m.agentStore("agent_b"));
      const def = await m.agentStore(DefaultAgentID);
      router.noteOpen(DefaultAgentID, def);

      // Daemon-wide seqs: the registry hands them out, so rows in different
      // files never share a seq and the merged order is total.
      let seq = 0;
      installEventSeqAllocator((n: number): number => {
        seq += n;
        return seq - n + 1;
      });

      // A session's events land in its agent's database; daemon events (an
      // id nothing resolves) stay in the registry.
      router.sessionEventsAppend([
        { agent_id: "conv_a", turn: 1, span_id: "s1", type: "turn_start" },
        { agent_id: "conv_b", turn: 1, span_id: "s2", type: "turn_start" },
        { agent_id: "daemon", turn: 0, span_id: "state", type: "instance_named" },
      ]);
      const a = await m.agentStore("agent_a");
      const b = await m.agentStore("agent_b");
      const aevs = a.sessionEventsByAgent("conv_a") ?? [];
      expect(aevs.map((e) => e.type)).toEqual(["turn_start"]);
      expect((b.sessionEventsByAgent("conv_b") ?? []).length).toBe(1);
      expect((reg.sessionEventsByAgent("daemon") ?? []).length).toBe(1);
      expect(a.sessionEventsByAgent("conv_b")).toBe(null);

      // Merged daemon-wide reads: bounds span every store, After merges and
      // orders on seq, and one id's rows merge across its home and the
      // registry fallback.
      const [oldest, latest] = router.sessionEventsBounds();
      expect(oldest).toBe(1);
      expect(latest).toBe(3);
      const all = router.sessionEventsAfter(0, 10) ?? [];
      expect(all.map((e) => e.seq)).toEqual([1, 2, 3]);
      expect(all.map((e) => e.agent_id)).toEqual(["conv_a", "conv_b", "daemon"]);
      const tail = router.sessionEventsAfter(1, 10) ?? [];
      expect(tail.map((e) => e.agent_id)).toEqual(["conv_b", "daemon"]);
      // lastEventSeq resolves per id across its stores.
      expect(router.lastEventSeq("conv_a")).toBe(1);
      expect(router.sessionAgents()).toEqual(["conv_a", "conv_b", "daemon"]);
      installEventSeqAllocator(null);
    } finally {
      installEventSeqAllocator(null);
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates the registry's legacy rows to their agents once", async () => {
    const dir = tmpDir();
    const m = await openAgentStores(path.join(dir, "nine.db"), 0);
    installEventSeqAllocator(null);
    try {
      const reg = m.registry();
      reg.sessionIndexSet("conv_a", "agent_a", "active");
      // Legacy shape: rows in the registry's journal — a session's trajectory
      // and a daemon event nothing resolves.
      reg.sessionEventsAppend([
        { agent_id: "conv_a", turn: 1, span_id: "s1", type: "turn_start" },
        { agent_id: "daemon", turn: 0, span_id: "state", type: "instance_named" },
      ]);
      // A goal whose events name it: the goal's id resolves to its agent. The
      // row is written directly — a goalCreate would journal into the agent's
      // own db under a local seq, and the daemon always has the global seq
      // allocator installed by the time any agent store is open.
      const a = await m.agentStore("agent_a");
      a.db.exec(`INSERT INTO goals (id, description) VALUES ('g1', 'ship it')`);
      reg.sessionEventsAppend([{ agent_id: "g1", turn: 0, span_id: "state", type: "goal_created" }]);

      await migrateJournalToAgentStores(m);

      const aevs = a.sessionEventsByAgent("conv_a") ?? [];
      expect(aevs.map((e) => e.type)).toEqual(["turn_start"]);
      const gev = a.sessionEventsByAgent("g1") ?? [];
      expect(gev.map((e) => e.type)).toEqual(["goal_created"]);
      // The daemon's own rows stay; the moved ones are gone from the registry.
      const dev = reg.sessionEventsByAgent("daemon") ?? [];
      expect(dev.length).toBe(1);
      expect(reg.sessionEventsByAgent("conv_a")).toBe(null);
      expect(reg.sessionEventsByAgent("g1")).toBe(null);
      // The seq counter is primed above the highest migrated seq.
      const [cur] = reg.get("journal/seq");
      expect(Number(cur)).toBe(3);
      const [, flag] = reg.get(JournalMigrationFlag);
      expect(flag).toBe(true);
      // Idempotent: a re-run moves nothing new.
      await migrateJournalToAgentStores(m);
      expect((a.sessionEventsByAgent("conv_a") ?? []).length).toBe(1);
    } finally {
      installEventSeqAllocator(null);
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
