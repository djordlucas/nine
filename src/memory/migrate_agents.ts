// Ported from internal/memory/migrate_agents.go.
//
// Boot migration to per-agent databases (adr/agents-concept.md A4, Q11, Q29):
// a database written by a pre-agents binary holds everything in the single
// [memory].path file. At boot, every legacy conversation becomes its own agent
// (Q29 — adopting the role recorded on its session_created journal event), its
// keyed rows move into agents/<agentID>.db, the shared key-less tables move to
// the default agent's db, and the original file is kept as
// <path>.pre-agents.bak (Q11).
import { readFile, writeFile } from "node:fs/promises";

import { ErrNoRows, Store, errorMessage } from "./db.js";
import { DefaultAgentID, type AgentStores } from "./agent_stores.js";
import { AgentActive } from "./agents.js";
import { patchClass } from "../util/patch.js";

// keyedTables maps a per-agent table to the column that keys it to a session
// (conversation) id. capability_grants is handled specially (keyed by request).
const keyedTables: { table: string; col: string }[] = [
  { table: "conversations", col: "id" },
  { table: "related_sessions", col: "agent_id" },
  { table: "interactive_sessions", col: "id" },
  { table: "jobs", col: "owner_id" },
  // workflows, goals, notifications, user_notifications, human_requests,
  // capability_requests/grants and session_events are deliberately absent:
  // their writes journal state events, and the wire follow's single seq
  // cursor only works with one global journal in the registry db.
];

// sharedTables have no agent key; they belong to the default agent.
const sharedTables = ["kv", "files", "workspace_files", "vectors", "tools", "tool_state"];

declare module "./db.js" {
  interface Store {
    // Path returns the file the store was opened from, "" when unknown (in-memory).
    path(): string;
  }
}

// Path returns the file the store was opened from, "" when unknown (in-memory).
patchClass(() => Store, "path", function (this: Store,): string {
  return this.dbPath;
});

// MigrateToAgentStores runs the split on boot. It is a no-op when the registry
// holds no conversation rows (a fresh or already-migrated database).
export async function migrateToAgentStores(m: AgentStores): Promise<void> {
  const reg = m.registry();
  let n: number;
  try {
    [n] = reg.db.queryRow(`SELECT count(*) FROM conversations`).scan() as [number];
  } catch (e) {
    throw new Error(`migrate to agent stores: ${errorMessage(e)}`);
  }
  if (n === 0) return;

  // Q11: keep the original file as <path>.pre-agents.bak before touching rows.
  const regPath = reg.path();
  if (regPath !== "") {
    try {
      const raw = await readFile(regPath);
      try {
        await writeFile(regPath + ".pre-agents.bak", raw, { mode: 0o600 });
      } catch {
        // Go ignores the write error (_ = os.WriteFile …)
      }
    } catch {
      // Go: if os.ReadFile fails, nothing is written
    }
  }

  // Shared, key-less tables move once, into the default agent's db.
  const defStore = await m.agentStore(DefaultAgentID);
  for (const t of sharedTables) {
    try {
      copyTable(reg, defStore, t, "1=1");
    } catch (e) {
      throw new Error(`migrate ${t}: ${errorMessage(e)}`);
    }
    try {
      reg.db.exec(`DELETE FROM ` + t);
    } catch (e) {
      throw new Error(`clear registry ${t}: ${errorMessage(e)}`);
    }
  }

  // One agent per legacy conversation (Q29).
  const rows = reg.db.query(`SELECT id FROM conversations ORDER BY created_at, id`);
  const ids: string[] = [];
  while (rows.next()) {
    const [id] = rows.scan() as [string];
    ids.push(id);
  }
  const rerr = rows.err();
  rows.close();
  if (rerr) throw rerr;

  for (const convID of ids) {
    const role = legacyRole(reg, convID);
    let agent;
    try {
      agent = reg.agentCreateWithStatus("legacy-" + convID, role, "[]", "", "", "", AgentActive);
    } catch (e) {
      throw new Error(`migrate conversation ${convID}: ${errorMessage(e)}`);
    }
    const dst = await m.agentStore(agent.id);
    for (const kt of keyedTables) {
      try {
        copyTable(reg, dst, kt.table, kt.col + " = ?", convID);
      } catch (e) {
        throw new Error(`migrate ${kt.table} for ${convID}: ${errorMessage(e)}`);
      }
      try {
        reg.db.exec(`DELETE FROM ` + kt.table + ` WHERE ` + kt.col + ` = ?`, convID);
      } catch (e) {
        throw new Error(`clear registry ${kt.table} for ${convID}: ${errorMessage(e)}`);
      }
    }
    reg.sessionIndexSet(convID, agent.id, "active");
  }
}

// legacyRole recovers the role a legacy conversation ran as from its
// session_created journal event; "" when none is recorded.
export function legacyRole(reg: Store, convID: string): string {
  let payload = "";
  try {
    [payload] = reg.db
      .queryRow(
        `SELECT payload FROM session_events WHERE agent_id = ? AND type = 'session_created' ORDER BY seq DESC LIMIT 1`,
        convID,
      )
      .scan() as [string];
  } catch (e) {
    if (e !== ErrNoRows) {
      // Go: any read error also yields ""
    }
    return "";
  }
  if (payload === "") return "";
  try {
    const p = JSON.parse(payload) as { role?: string };
    return p.role ?? "";
  } catch {
    return "";
  }
}

// copyTable copies rows matching `where` from src to dst, then the caller
// deletes them from src.
export function copyTable(src: Store, dst: Store, table: string, where: string, ...args: unknown[]): void {
  // (Go checks err == sql.ErrNoRows on Query here; a database/sql Query never
  // returns that, and prepare errors throw at query() in TS.)
  const rows = src.db.query(`SELECT * FROM ` + table + ` WHERE ` + where, ...args);
  const cols = rows.columns();
  while (rows.next()) {
    insertRow(dst, table, cols, rows.scan());
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
}

// insertRow inserts one row (cols/vals) into table in dst, ignoring conflicts.
export function insertRow(dst: Store, table: string, cols: string[], vals: unknown[]): void {
  const placeholders = cols.map(() => "?").join(",");
  const colList = cols.join(",");
  dst.db.exec(`INSERT OR IGNORE INTO ` + table + ` (` + colList + `) VALUES (` + placeholders + `)`, ...vals);
}
