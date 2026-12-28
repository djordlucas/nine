import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DefaultAgentID, openAgentStores, type AgentStores } from "../memory/agent_stores.js";
import { BoardQueued, BoardDone, BoardSourcePost, type BoardTask } from "../memory/board.js";
import { boardControl } from "./board_control.js";
import { newAgentStoreRouter } from "./agent_stores.js";
import { BoardMigrationFlag, migrateBoardsToAgentStores } from "./board_agent_migration.js";
import "../memory/board.js";
import "../memory/kv.js";
import "../memory/events.js";
import "../memory/agent_stores.js";

function tmpDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "nine-board-scoping-"));
}

// Boards are agent-owned (adr/agent-db-consolidation.md §6): a board and its
// tasks live in the owning agent's database, only that agent's sessions and
// sub-agents claim from it, and the operator posts to a named agent's board.
describe("boards agent scoping", () => {
  it("isolates boards per agent through the session resolver", async () => {
    const dir = tmpDir();
    const m = await openAgentStores(path.join(dir, "nine.db"), 0);
    try {
      const reg = m.registry();
      reg.sessionIndexSet("conv_a", "agent_a", "active");
      reg.sessionIndexSet("conv_b", "agent_b", "active");
      const router = newAgentStoreRouter(m);
      router.noteOpen("agent_a", await m.agentStore("agent_a"));
      router.noteOpen("agent_b", await m.agentStore("agent_b"));
      const bc = new boardControl(
        (sessionID: string) => router.storeFor(sessionID),
        2,
        100,
        null,
        null,
        null,
        reg, // journal: registry's global journal until §6a
      );

      // A posts to its own board; B neither sees nor claims the task.
      const t = bc.post("conv_a", "summarize", "do it", "", 0);
      const a = await m.agentStore("agent_a");
      const b = await m.agentStore("agent_b");
      const [inA] = a.boardTaskGet(t.id);
      expect(inA.id).toBe(t.id);
      expect(b.boardTaskList("", 0, 0)).toBe(null);
      expect(bc.list("conv_b", "", 0, 0)).toBe(null);
      expect(() => bc.claim("conv_b", t.id)).toThrow(/not queued/);

      // A's own session claims and completes; the transition journals into A's
      // own database (§6a) — the registry holds no agent board events.
      const claimed = bc.claim("conv_a", t.id);
      expect(claimed.claimed_by).toBe("conv_a");
      const done = bc.complete("conv_a", t.id, "done text");
      expect(done.status).toBe(BoardDone);
      const aevs = a.sessionEventsByAgent("conv_a") ?? [];
      expect(aevs.some((e) => e.type === "task_claimed")).toBe(true);
      expect(aevs.some((e) => e.type === "task_done")).toBe(true);
      const revs = reg.sessionEventsByAgent("conv_a") ?? [];
      expect(revs.some((e) => e.type === "task_done")).toBe(false);
    } finally {
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("routes the operator surface: default board, named board, fan-out reads", async () => {
    const dir = tmpDir();
    const m = await openAgentStores(path.join(dir, "nine.db"), 0);
    try {
      const reg = m.registry();
      const router = newAgentStoreRouter(m);
      const def = await m.agentStore(DefaultAgentID);
      router.noteOpen(DefaultAgentID, def);

      // Unnamed create lands on the default agent's board.
      const t0 = router.boardTaskCreate("root task", "s", "operator", BoardSourcePost, "", 0, 0);
      const [inDef] = def.boardTaskGet(t0.id);
      expect(inDef.id).toBe(t0.id);

      // A named create opens that agent's database and posts there.
      const t1 = await router.boardTaskCreateFor!("agent_a", "a task", "s", "operator", BoardSourcePost, "", 0, 0);
      const a = await m.agentStore("agent_a");
      const [inA] = a.boardTaskGet(t1.id);
      expect(inA.id).toBe(t1.id);
      expect(router.boardTaskGet(t1.id)[1]).toBe(true);

      // The daemon-wide list merges boards, newest first; a legacy registry
      // row rides along until §7 removes it.
      reg.boardTaskCreate("legacy task", "s", "operator", BoardSourcePost, "", 0, 0);
      const listed = (router.boardTaskList("", 0, 0) ?? []).map((t: BoardTask) => t.title);
      expect(listed).toContain("root task");
      expect(listed).toContain("a task");
      expect(listed).toContain("legacy task");
      expect(listed.indexOf("legacy task")).toBeLessThan(listed.indexOf("root task"));

      // Update and delete resolve by id across the agent stores.
      const [u] = router.boardTaskUpdate(t1.id, { title: "a task renamed" } as never);
      expect(u.title).toBe("a task renamed");
      expect(router.boardTaskDelete(t1.id)).toBe(true);
      expect(a.boardTaskGet(t1.id)[1]).toBe(false);
    } finally {
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates legacy registry rows to the owning agents once", async () => {
    const dir = tmpDir();
    const m = await openAgentStores(path.join(dir, "nine.db"), 0);
    try {
      const reg = m.registry();
      reg.sessionIndexSet("conv_x", "agent_x", "active");
      // One task attributed by its claimant, one unattributable (operator post).
      reg.boardTaskCreate("claimed task", "s", "operator", BoardSourcePost, "", 0, 0);
      reg.boardTaskCreate("orphan task", "s", "operator", BoardSourcePost, "", 0, 0);
      const rows = reg.boardTaskList("", 0, 0) ?? [];
      const claimedRow = rows.find((t: BoardTask) => t.title === "claimed task")!;
      reg.boardTaskClaim(claimedRow.id, "conv_x");

      await migrateBoardsToAgentStores(m);
      const x = await m.agentStore("agent_x");
      const def = await m.agentStore(DefaultAgentID);
      const xTasks = (x.boardTaskList("", 0, 0) ?? []).map((t: BoardTask) => t.title);
      const defTasks = (def.boardTaskList("", 0, 0) ?? []).map((t: BoardTask) => t.title);
      expect(xTasks).toContain("claimed task");
      expect(defTasks).toContain("orphan task");
      // The claim survived the move.
      const [moved] = x.boardTaskGet(claimedRow.id);
      expect(moved.claimed_by).toBe("conv_x");
      expect(moved.status).toBe("running");
      const [, done] = reg.get(BoardMigrationFlag);
      expect(done).toBe(true);

      // The copy runs once: a task deleted from the agent's board stays gone.
      x.boardTaskDelete(claimedRow.id);
      await migrateBoardsToAgentStores(m);
      expect((await m.agentStore("agent_x")).boardTaskGet(claimedRow.id)[1]).toBe(false);
    } finally {
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps a boardworker claiming only from its own agent's board", async () => {
    const dir = tmpDir();
    const m: AgentStores = await openAgentStores(path.join(dir, "nine.db"), 0);
    try {
      const reg = m.registry();
      reg.sessionIndexSet("conv_w", "agent_w", "active");
      const a = await m.agentStore("agent_a");
      const w = await m.agentStore("agent_w");
      // Queued work on both boards.
      a.boardTaskCreate("a's task", "s", "operator", BoardSourcePost, "", 0, 0);
      w.boardTaskCreate("w's task", "s", "operator", BoardSourcePost, "", 0, 0);

      // The boardworker resolver routes conv_w's claim to agent_w's board.
      const claimStore = (sessionID: string) => {
        const [agentID, ok] = reg.sessionIndexGet(sessionID);
        return ok && agentID !== "" ? m.openStoreMap().get(agentID) ?? null : null;
      };
      const st = claimStore("conv_w")!;
      const [task, ok] = st.boardTaskNextQueued();
      expect(ok).toBe(true);
      expect((task as BoardTask).title).toBe("w's task");
      const [claimed, cok] = st.boardTaskClaim((task as BoardTask).id, "conv_w");
      expect(cok).toBe(true);
      expect((claimed as BoardTask).claimed_by).toBe("conv_w");
      // agent_a's task was never visible to the claim.
      const [aTask] = (await m.agentStore("agent_a")).boardTaskList(BoardQueued, 0, 0) ?? [];
      expect((aTask as BoardTask).claimed_by).toBe("");
    } finally {
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
