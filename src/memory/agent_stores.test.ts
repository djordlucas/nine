import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { open } from "./db.js";
import { DefaultAgentID, openAgentStores } from "./agent_stores.js";
import { migrateToAgentStores } from "./migrate_agents.js";
import { agentBundleTarWithDB, parseAgentBundleTar } from "./agent_bundle.js";
import type { SessionEvent } from "./events.js";
import "./conversations.js";
import "./events.js";
import "./agents.js";
import "./agent_stores.js";

function tmpDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "nine-agentstores-"));
}

// Port of internal/memory/agent_stores_test.go.
describe("agent stores open and LRU", () => {
  it("caps open stores and evicts least-recently-used", async () => {
    const dir = tmpDir();
    const m = await openAgentStores(path.join(dir, "nine.db"), 2);
    try {
      for (const id of ["agent_a", "agent_b", "agent_c"]) {
        await m.agentStore(id);
      }
      // Cap is 2: opening the third evicts the least-recently-used (agent_a).
      expect(await m.openCount()).toBe(2);
      // The evicted store's file still exists on disk.
      expect(existsSync(m.agentDBPath("agent_a"))).toBe(true);
      // Reopening agent_a evicts agent_b now.
      await m.agentStore("agent_a");
      expect(await m.openCount()).toBe(2);
      expect((await m.agentIDs())!).toHaveLength(3);
    } finally {
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("agent stores session index", () => {
  it("routes unmapped sessions to the default agent", async () => {
    const dir = tmpDir();
    const m = await openAgentStores(path.join(dir, "nine.db"), 0);
    try {
      // Unmapped sessions land in the default agent's db.
      const st = await m.storeForSession("conv_x");
      expect(st.dbPath).toBe(m.agentDBPath(DefaultAgentID));
      // Mapped sessions land in their agent's db.
      m.registry().sessionIndexSet("conv_y", "agent_z", "active");
      const st2 = await m.storeForSession("conv_y");
      expect(st2.dbPath).toBe(m.agentDBPath("agent_z"));
    } finally {
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Builds a legacy single-file store (conversations and journal rows in the one
// db) and checks the boot split: one agent per conversation, rows moved, index
// set, backup file kept (Q11/Q29).
describe("migrate to agent stores", () => {
  it("splits a legacy store and is idempotent", async () => {
    const dir = tmpDir();
    const dbPath = path.join(dir, "nine.db");

    const legacy = await open(dbPath);
    legacy.conversationCreate("conv_1");
    legacy.conversationCreate("conv_2");
    // A journal row recording conv_1's role (what legacyRole reads).
    const ev: SessionEvent = { agent_id: "conv_1", span_id: "", type: "session_created", payload: { role: "researcher" } };
    legacy.sessionEventsAppend([ev]);
    await legacy.queueMessage("conv_1", "hello");
    legacy.close();

    const m = await openAgentStores(dbPath, 0);
    try {
      await migrateToAgentStores(m);

      // Backup file kept (Q11).
      expect(existsSync(`${dbPath}.pre-agents.bak`)).toBe(true);
      // Registry conversations are drained; each legacy conversation is an agent.
      expect(m.registry().conversationGet("conv_1")).toBeNull();
      const agents = m.registry().agentList()!;
      expect(agents).toHaveLength(2);
      let sawResearcher = false;
      for (const a of agents) {
        if (a.role === "researcher") sawResearcher = true;
        // The conversation row moved into the agent's db; the journal stays in
        // the registry (the wire follow's single seq cursor requires one
        // global journal).
        const st = await m.agentStore(a.id);
        const index = m.registry().sessionIndexList()!;
        const entry = index.find((e) => e.agentID === a.id);
        expect(entry).toBeDefined();
        expect(st.conversationGet(entry!.id)).not.toBeNull();
      }
      expect(sawResearcher).toBe(true);
      // The event journal stays daemon-wide in the registry db.
      expect(m.registry().sessionEventsByAgent("conv_1")!).not.toHaveLength(0);
      // Session index maps both conversations.
      for (const c of ["conv_1", "conv_2"]) {
        expect(m.registry().sessionIndexGet(c)[1]).toBe(true);
      }
      // Re-running the migration is a no-op.
      await migrateToAgentStores(m);
      expect(m.registry().agentList()!).toHaveLength(2);
    } finally {
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("agent bundle with db round-trip", () => {
  it("tars a manifest plus the agent's database", async () => {
    const dir = tmpDir();
    const m = await openAgentStores(path.join(dir, "nine.db"), 0);
    try {
      const a = m.registry().agentCreate("WithDB", "writer", "[]", "", "", "");
      const st = await m.agentStore(a.id);
      st.conversationCreate("conv_in_agent");
      st.checkpointWAL();
      const dbBytes = readFileSync(m.agentDBPath(a.id));

      const tarBytes = agentBundleTarWithDB(a, dbBytes);
      const m2 = parseAgentBundleTar(tarBytes);
      expect(m2.name).toBe("WithDB");
      expect(m2.source_agent_id).toBe(a.id);
    } finally {
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
