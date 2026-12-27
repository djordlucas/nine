import { log } from "../util/logger.js";
import { nowText } from "../memory/time.js";
import type { AgentStores } from "../memory/agent_stores.js";
import { SkillSourceAgent, SkillSourceBuiltin, SkillSourceUser, type Skill } from "../memory/skills.js";

// SkillsMigrationFlag marks the registry of a database whose skills rows have
// already been copied into the per-agent databases. The copy runs once: an
// agent store owns its skills afterwards (adr/agent-db-consolidation.md §3),
// so a re-run would resurrect a skill an agent deleted.
export const SkillsMigrationFlag = "migrated/skills_to_agent_stores";

// migrateSkillsToAgentStores copies the registry's legacy skills rows into
// every agent database, once per registry (adr/agent-db-consolidation.md §3).
//
// Before the per-agent layout every skill lived in the one daemon-wide store,
// so the registry's rows are the only record of skills authored before it. The
// copy preserves what each agent could see: every agent database receives every
// row. Afterwards ownership takes over — a session's skill writes land in its
// agent's database, and the registry rows stop being written.
//
// It cannot be an R-MEM.10 migration step: those run per database file, and
// this move writes across files. It runs from assemble, after the per-agent
// boot migration, and is guarded by a registry kv flag so it is idempotent
// across boots.
export async function migrateSkillsToAgentStores(mgr: AgentStores): Promise<void> {
  const reg = mgr.registry();
  const [, done] = reg.get(SkillsMigrationFlag);
  if (done) {
    return;
  }
  const sources = [SkillSourceBuiltin, SkillSourceUser, SkillSourceAgent];
  const rows: Skill[] = [];
  for (const source of sources) {
    rows.push(...(reg.skillsBySource(source) ?? []));
  }
  const ids = (await mgr.agentIDs()) ?? [];
  for (const id of ids) {
    const st = await mgr.agentStore(id);
    for (const sk of rows) {
      st.skillUpsert(sk);
    }
  }
  reg.set(SkillsMigrationFlag, nowText());
  log.info("migrated skills into agent databases", "agents", ids.length, "skills", rows.length);
}
