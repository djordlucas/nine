import { log } from "../util/logger.js";
import { nowText } from "../memory/time.js";
import type { AgentStores } from "../memory/agent_stores.js";
import type { Store } from "../memory/db.js";
import { DefaultAgentID } from "../memory/agent_stores.js";
import type { BoardTask } from "../memory/board.js";
import "../memory/board.js";
import "../memory/agent_stores.js";

// Boards are agent-owned (adr/agent-db-consolidation.md §6): a board and its
// tasks live in the owning agent's database. This module carries the
// pre-agents registry rows there, once.

// BoardMigrationFlag marks a registry whose board_tasks rows have been copied
// into the per-agent databases. The copy runs once: afterwards each agent owns
// its board, and a re-run would resurrect a task an agent deleted.
export const BoardMigrationFlag = "migrated/board_tasks_to_agent_stores";

// ownerOf attributes one legacy row to an agent: the claimant's session
// first, the poster's second — both resolve through the registry's session
// index — and the default agent when neither is known. The default agent owns
// root sessions, which is where unattributed board work came from.
function ownerOf(reg: Store, claimedBy: string, postedBy: string): string {
  for (const sessionID of [claimedBy, postedBy]) {
    if (sessionID === "" || sessionID === "operator") {
      continue;
    }
    const [agentID, ok] = reg.sessionIndexGet(sessionID);
    if (ok && agentID !== "") {
      return agentID;
    }
  }
  return DefaultAgentID;
}

// migrateBoardsToAgentStores copies the registry's legacy board_tasks rows into
// the owning agents' databases, once per registry. It cannot be an R-MEM.10
// migration step: those run per database file, and this move writes across
// files. It runs from assemble, after the per-agent boot migration, guarded by
// a registry kv flag so it is idempotent across boots.
export async function migrateBoardsToAgentStores(mgr: AgentStores): Promise<void> {
  const reg = mgr.registry();
  const [, done] = reg.get(BoardMigrationFlag);
  if (done) {
    return;
  }
  const rows = reg.boardTaskList("", 0, 0) ?? [];
  const byAgent = new Map<string, BoardTask[]>();
  for (const t of rows) {
    const owner = ownerOf(reg, t.claimed_by ?? "", t.posted_by ?? "");
    (byAgent.get(owner) ?? byAgent.set(owner, []).get(owner)!).push(t);
  }
  for (const [agentID, tasks] of byAgent) {
    const st = await mgr.agentStore(agentID);
    for (const t of tasks) {
      // A row the agent's board already holds keeps its own copy; the id is
      // the primary key. The insert is verbatim — the store's create would
      // mint a new id and reset the lifecycle, and the legacy claim and
      // timestamps are history that must survive the move.
      const [, exists] = st.boardTaskGet(t.id);
      if (exists) {
        continue;
      }
      st.db.exec(
        `INSERT OR IGNORE INTO board_tasks
           (id, title, spec, posted_by, claimed_by, status, result, source, role, priority, depth,
            created_at, claimed_at, finished_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        t.id,
        t.title,
        t.spec ?? "",
        t.posted_by ?? "",
        t.claimed_by ?? "",
        t.status,
        t.result ?? "",
        t.source,
        t.role ?? "",
        t.priority,
        t.depth,
        t.created_at,
        t.claimed_at ?? "",
        t.finished_at ?? "",
        t.updated_at !== "" ? t.updated_at : nowText(),
      );
    }
  }
  reg.set(BoardMigrationFlag, nowText());
  log.info("migrated board tasks into agent databases", "rows", rows.length);
}
