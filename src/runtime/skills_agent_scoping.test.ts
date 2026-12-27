import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DefaultAgentID, openAgentStores } from "../memory/agent_stores.js";
import { SkillSourceAgent, type Skill } from "../memory/skills.js";
import "../memory/skills.js";
import "../memory/kv.js";
import { SkillsMigrationFlag, migrateSkillsToAgentStores } from "./skills_agent_migration.js";
import { newAgentStoreRouter } from "./agent_stores.js";

function tmpDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "nine-skills-scoping-"));
}

function agentSkill(name: string): Skill {
  return { name, description: "d", tags: null, content: "body of " + name, source: SkillSourceAgent };
}

// Skills are agent-scoped (adr/agent-db-consolidation.md §3): provisioning
// copies land in each agent database, a session's writes stay in its agent's
// database, and the operator's daemon-wide surface fans out across agents.
describe("skills agent scoping", () => {
  it("migrates legacy registry skills into every agent database once", async () => {
    const dir = tmpDir();
    const m = await openAgentStores(path.join(dir, "nine.db"), 0);
    try {
      m.registry().skillUpsert(agentSkill("legacy-note"));
      const a = await m.agentStore("agent_a");
      await m.agentStore("agent_b");

      await migrateSkillsToAgentStores(m);
      expect(a.skillGet("legacy-note")[1]).toBe(true);
      expect((await m.agentStore("agent_b")).skillGet("legacy-note")[1]).toBe(true);
      const [, done] = m.registry().get(SkillsMigrationFlag);
      expect(done).toBe(true);

      // The copy runs once: a skill an agent deletes afterwards stays deleted.
      a.skillDelete("legacy-note");
      await migrateSkillsToAgentStores(m);
      expect(a.skillGet("legacy-note")[1]).toBe(false);
    } finally {
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates agent-authored skills per agent and fans operator reads out", async () => {
    const dir = tmpDir();
    const m = await openAgentStores(path.join(dir, "nine.db"), 0);
    try {
      const router = newAgentStoreRouter(m);
      const a = await m.agentStore("agent_a");
      const b = await m.agentStore("agent_b");
      router.noteOpen("agent_a", a);
      router.noteOpen("agent_b", b);
      m.registry().skillUpsert(agentSkill("registry-only"));

      // A write through one agent's store is invisible to the other agent.
      b.skillUpsert(agentSkill("b-only"));
      expect(b.skillGet("b-only")[1]).toBe(true);
      expect(a.skillGet("b-only")[1]).toBe(false);

      // The operator's daemon-wide list merges open agent stores with the
      // registry's legacy rows, deduplicated by name and sorted.
      const names = router.skillList().map((s) => s.name);
      expect(names).toContain("b-only");
      expect(names).toContain("registry-only");
      expect(names).toEqual([...names].sort());
      // Deduplicated: a skill present in both a store and the registry once.
      a.skillUpsert(agentSkill("registry-only"));
      expect(router.skillList().filter((s) => s.name === "registry-only")).toHaveLength(1);

      // A get resolves through any open agent store before the registry.
      expect(router.skillGet("b-only")[1]).toBe(true);
      expect(router.skillGet("registry-only")[1]).toBe(true);

      // Operator writes provision the default agent's database, not the
      // registry's legacy table (assemble opens the default store at boot).
      await m.agentStore(DefaultAgentID);
      router.noteOpen(DefaultAgentID, await m.agentStore(DefaultAgentID));
      router.skillUpsert(agentSkill("operator-note"));
      const def = await m.agentStore(DefaultAgentID);
      expect(def.skillGet("operator-note")[1]).toBe(true);
      expect(m.registry().skillGet("operator-note")[1]).toBe(false);
      router.skillDelete("operator-note");
      expect(def.skillGet("operator-note")[1]).toBe(false);
    } finally {
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
