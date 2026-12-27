import { log } from "../util/logger.js";
import { nowText } from "../memory/time.js";
import type { AgentStores } from "../memory/agent_stores.js";
import type { Store } from "../memory/db.js";
import "../memory/agent_identity.js";
import "../memory/agents.js";

// Agent identity and version-history placement across the per-agent layout
// (adr/agent-db-consolidation.md §1, §7a): the daemon writes its agent ID into
// each agent database (the recognition key), and an agent's version history
// lives in its own database, so it travels with an export.

// AgentVersionsMigrationFlag marks a registry whose agent_versions rows have
// been copied into the per-agent databases. The copy runs once: afterwards the
// agent database is the home of the history and the registry rows are legacy.
export const AgentVersionsMigrationFlag = "migrated/agent_versions_to_agent_stores";

// reconcileAgentIdentities runs at boot: every roster agent's database gets the
// daemon's ID written into it when it does not carry one (a database created
// before identities existed), and a database that carries another daemon's ID
// — an import awaiting agent_approve — is left alone and reported: it is
// unrecognized, and nothing operator-granted applies to it (§7a, fail closed).
export async function reconcileAgentIdentities(mgr: AgentStores): Promise<void> {
  const reg = mgr.registry();
  const agents = reg.agentList() ?? [];
  for (const a of agents) {
    try {
      const st = await mgr.agentStore(a.id);
      if (st.agentIdentity() === "") {
        st.writeAgentIdentity(a.id);
      } else if (!st.agentRecognized(a.id)) {
        log.info("agent database not recognized (imported; agent_approve adopts it)", "agent", a.id);
      }
    } catch (err) {
      log.warn("reconcile agent identity", "agent", a.id, "err", err);
    }
  }
}

// adoptImportedAgentDatabase makes an approved import this daemon's own: the
// roster ID is written into the database (recognition, §7a), and the file's
// internal keys — the version history and the conversation rows — are re-keyed
// from the source daemon's agent ID to this roster row, so the database is the
// agent's, whole. The registry's session index learns which sessions the file
// holds, so they route to it.
export async function adoptImportedAgentDatabase(mgr: AgentStores, rosterID: string): Promise<void> {
  const st = await mgr.agentStore(rosterID);
  st.writeAgentIdentity(rosterID);
  st.db.exec(`UPDATE agent_versions SET agent_id = ?`, rosterID);
  st.db.exec(`UPDATE conversations SET agent_id = ?`, rosterID);
  const reg = mgr.registry();
  const rows = st.db.query(`SELECT id FROM conversations`);
  const ids: string[] = [];
  try {
    while (rows.next()) {
      const [id] = rows.scan() as [string];
      ids.push(id);
    }
    const err = rows.err();
    if (err) throw err;
  } finally {
    rows.close();
  }
  for (const id of ids) {
    reg.sessionIndexSet(id, rosterID, "active");
  }
  log.info("adopted imported agent database", "agent", rosterID, "sessions", ids.length);
}

// migrateAgentVersionsToAgentStores copies the registry's agent_versions rows
// into each agent's database, once per registry. An agent's version history is
// its own (§1): it travels with the exported file. The registry rows stay as
// the transition fallback for stores that are not open.
export async function migrateAgentVersionsToAgentStores(mgr: AgentStores): Promise<void> {
  const reg = mgr.registry();
  const [, done] = reg.get(AgentVersionsMigrationFlag);
  if (done) {
    return;
  }
  const agents = reg.agentList() ?? [];
  for (const a of agents) {
    const st = await mgr.agentStore(a.id);
    const versions = reg.agentVersions(a.id) ?? [];
    for (const v of versions) {
      st.db.exec(
        `INSERT OR REPLACE INTO agent_versions (agent_id, version, definition, created_at) VALUES (?, ?, ?, ?)`,
        v.agent_id,
        v.version,
        v.definition,
        v.created_at,
      );
    }
  }
  reg.set(AgentVersionsMigrationFlag, nowText());
  log.info("migrated agent version history into agent databases", "agents", agents.length);
}

// copyVersionRow copies the registry's version row (agent_id, version) into
// the agent's own database — the history's home (§1). The registry row is
// still written synchronously by the store as the transition fallback.
function copyVersionRow(reg: Store, st: Store, agentID: string, version: number): void {
  let definition: string, createdAt: string;
  try {
    [definition, createdAt] = reg.db
      .queryRow(`SELECT definition, created_at FROM agent_versions WHERE agent_id = ? AND version = ?`, agentID, version)
      .scan() as [string, string];
  } catch {
    return; // no such row: nothing to carry over
  }
  st.db.exec(
    `INSERT OR REPLACE INTO agent_versions (agent_id, version, definition, created_at) VALUES (?, ?, ?, ?)`,
    agentID,
    version,
    definition,
    createdAt,
  );
}

// provisionNewAgentDatabase records the daemon's agent ID in a freshly created
// agent's database and carries its first version row over (§1, §7a).
// Creation-time, fire-and-forget: the boot reconcile closes any gap, and
// recognition is decided at boot and at approve.
export function provisionNewAgentDatabase(mgr: AgentStores, agentID: string, version: number): void {
  void mgr
    .agentStore(agentID)
    .then((st: Store) => {
      st.writeAgentIdentity(agentID);
      copyVersionRow(mgr.registry(), st, agentID, version);
    })
    .catch((err: unknown) => {
      log.warn("provision new agent database", "agent", agentID, "err", err);
    });
}

// recordAgentVersionBestEffort appends an agent's version row to its own
// database after an update (§1: the history lives there). Fire-and-forget: the
// registry row is still written synchronously as the transition fallback.
export function recordAgentVersionBestEffort(mgr: AgentStores, agentID: string, version: number): void {
  void mgr
    .agentStore(agentID)
    .then((st: Store) => {
      copyVersionRow(mgr.registry(), st, agentID, version);
    })
    .catch((err: unknown) => {
      log.warn("record agent version", "agent", agentID, "err", err);
    });
}
