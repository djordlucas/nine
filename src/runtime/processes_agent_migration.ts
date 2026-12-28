import { log } from "../util/logger.js";
import type { AgentStores } from "../memory/agent_stores.js";
import type { Store } from "../memory/db.js";
import { DefaultAgentID } from "../memory/agent_stores.js";
import { nowText } from "../memory/time.js";
import "../memory/processes.js";
import "../memory/goals.js";
import "../memory/agent_stores.js";

// Processes and the goals their pursue runs are bound to are agent-owned
// (adr/agent-db-consolidation.md §1): each agent holds and fires its own
// schedules in its database. This module carries the pre-agents registry rows
// there, once, and clears the registry copies — unlike the boards migration
// the registry rows are deleted, because a process row left behind would fire
// twice once the runner fans out across every agent database.

// ProcessesMigrationFlag marks a registry whose processes and goals rows have
// been carried into the per-agent databases.
export const ProcessesMigrationFlag = "migrated/processes_to_agent_stores";

// processColumns are the processes table's columns in insert order.
const processColumns = `id, tool, args, interval_secs, schedule, state, cursor,
	        calls, cycles, failures, last_error, last_call_at, next_at, generated,
	        report_to, mode, session_id, owner, role, delegates, goal_id, stopped_by, stopped_at,
	        budget_turns, budget_tokens, usage_turns, usage_tokens, usage_since, declared,
	        on_events, event_filter, event_content, created_at, updated_at`;

// ownerOf attributes one legacy process to an agent: the session it drives,
// resolved through the registry's session index, and the default agent when
// that is unknown — the home of daemon-spawned sessions (Q28). The goal rule
// cannot apply here: the goals move in the same pass.
function processOwner(reg: Store, sessionID: string): string {
  if (sessionID !== "") {
    const [agentID, ok] = reg.sessionIndexGet(sessionID);
    if (ok && agentID !== "") {
      return agentID;
    }
  }
  return DefaultAgentID;
}

// goalOwner attributes one legacy goal the same way: the session that created
// it (its parent), else the default agent — where config standing agents and
// operator-created goals seat.
function goalOwner(reg: Store, parentID: string): string {
  if (parentID !== "") {
    const [agentID, ok] = reg.sessionIndexGet(parentID);
    if (ok && agentID !== "") {
      return agentID;
    }
  }
  return DefaultAgentID;
}

// copyProcesses copies one agent's legacy process rows verbatim: the id is the
// primary key, and the run state (cursor, counts, failures) is history that
// must survive the move.
function copyProcesses(dst: Store, rows: unknown[][]): void {
  const cols = 34;
  for (const r of rows) {
    dst.db.exec(
      `INSERT OR IGNORE INTO processes (` + processColumns + `)
	     VALUES (${new Array(cols).fill("?").join(",")})`,
      ...r,
    );
  }
}

// copyGoals copies one agent's legacy goal rows verbatim.
function copyGoals(dst: Store, rows: unknown[][]): void {
  for (const r of rows) {
    dst.db.exec(
      `INSERT OR IGNORE INTO goals (id, description, status, parent_id, parent_type, created_at, updated_at)
	     VALUES (?,?,?,?,?,?,?)`,
      ...r,
    );
  }
}

// migrateProcessesToAgentStores carries the registry's legacy processes and
// goals rows into the owning agents' databases, once per registry. It cannot
// be an R-MEM.10 migration step: those run per database file, and this move
// writes across files. It runs from assemble, after the per-agent boot
// migration and before the process runner starts, guarded by a registry kv
// flag so it is idempotent across boots.
export async function migrateProcessesToAgentStores(mgr: AgentStores): Promise<void> {
  const reg = mgr.registry();
  const [, done] = reg.get(ProcessesMigrationFlag);
  if (done) {
    return;
  }

  const selectAll = (table: string, columns: string, ownerCol: (row: unknown[]) => string): Map<string, unknown[][]> => {
    const out = new Map<string, unknown[][]>();
    const rows = reg.db.query(`SELECT ` + columns + ` FROM ` + table);
    let all: unknown[][] = [];
    while (rows.next()) {
      all.push(rows.scan());
    }
    const err = rows.err();
    rows.close();
    if (err) throw err;
    for (const r of all) {
      const owner = ownerCol(r);
      let bucket = out.get(owner);
      if (bucket === undefined) {
        bucket = [];
        out.set(owner, bucket);
      }
      bucket.push(r);
    }
    return out;
  };

  const procRows = selectAll("processes", processColumns, (r) => processOwner(reg, r[16] as string));
  const goalRows = selectAll(
    "goals",
    `id, description, status, parent_id, parent_type, created_at, updated_at`,
    (r) => goalOwner(reg, (r[3] as string) ?? ""),
  );

  for (const [agentID, rows] of procRows) {
    const st = await mgr.agentStore(agentID);
    copyProcesses(st, rows);
  }
  for (const [agentID, rows] of goalRows) {
    const st = await mgr.agentStore(agentID);
    copyGoals(st, rows);
  }
  // The registry copies go only once every owner db holds its rows: a row left
  // behind fires twice under the runner's fan-out.
  reg.db.exec(`DELETE FROM processes`);
  reg.db.exec(`DELETE FROM goals`);
  reg.set(ProcessesMigrationFlag, nowText());
  log.info(
    "migrated processes and goals into agent databases",
    "processes", [...procRows.values()].reduce((n, v) => n + v.length, 0),
    "goals", [...goalRows.values()].reduce((n, v) => n + v.length, 0),
  );
}
