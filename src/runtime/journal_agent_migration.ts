import { log } from "../util/logger.js";
import type { AgentStores } from "../memory/agent_stores.js";
import type { Store } from "../memory/db.js";
import { nowText } from "../memory/time.js";
import "../memory/events.js";
import "../memory/agent_stores.js";
import "../memory/processes.js";
import "../memory/goals.js";

// The journal is split by origin (adr/agent-db-consolidation.md §6a): agent
// events — session journals, process and board transitions, goal events —
// live in the agent's own database; daemon events stay in the registry.
// This module carries the registry's legacy session_events rows to their
// agents' databases, once, and clears the registry copies: a row left
// behind would be read twice by the merged journal reads. Seqs are copied
// verbatim — the merged journal's single order depends on them never being
// reassigned.

// JournalMigrationFlag marks a registry whose legacy session_events rows
// have been carried into the per-agent databases.
export const JournalMigrationFlag = "migrated/session_events_to_agent_stores";

// resolveOwner names the agent whose database one legacy journal row belongs
// to: the session it records (the session index), the process or goal its id
// names (wherever that row now lives, after the processes migration), or
// null for a daemon event — about the daemon or the operator, not about any
// agent, and so already home in the registry.
async function resolveOwner(mgr: AgentStores, reg: Store, agentID: string): Promise<string | null> {
  if (agentID !== "") {
    const [id, ok] = reg.sessionIndexGet(agentID);
    if (ok && id !== "") {
      return id;
    }
  }
  const ids = (await mgr.agentIDs()) ?? [];
  for (const id of ids) {
    const st = await mgr.agentStore(id);
    const [, proc] = st.processGet(agentID);
    if (proc) {
      return id;
    }
    if (st.goalGet(agentID) !== null) {
      return id;
    }
  }
  return null;
}

// migrateJournalToAgentStores copies the registry's legacy session_events
// rows into the owning agents' databases, once per registry, and primes the
// daemon-wide seq counter above the highest seq any row carries. It cannot
// be an R-MEM.10 migration step: those run per database file, and this move
// writes across files. It runs from assemble, after the per-agent boot and
// processes migrations, guarded by a registry kv flag so it is idempotent
// across boots.
export async function migrateJournalToAgentStores(mgr: AgentStores): Promise<void> {
  const reg = mgr.registry();
  const [, done] = reg.get(JournalMigrationFlag);
  if (done) {
    return;
  }

  const rows = reg.db.query(
    `SELECT seq, agent_id, turn, span_id, parent_span_id, type, payload, ts FROM session_events ORDER BY seq`,
  );
  const all: unknown[][] = [];
  try {
    while (rows.next()) {
      all.push(rows.scan());
    }
    const err = rows.err();
    if (err) throw err;
  } finally {
    rows.close();
  }

  const owners = new Map<string, string | null>();
  for (const r of all) {
    const agentID = r[1] as string;
    if (!owners.has(agentID)) {
      owners.set(agentID, await resolveOwner(mgr, reg, agentID));
    }
  }

  const byAgent = new Map<string, unknown[][]>();
  let daemonRows = 0;
  let moved = 0;
  let maxSeq = 0;
  for (const r of all) {
    const owner = owners.get(r[1] as string) ?? null;
    const seq = (r[0] as number) ?? 0;
    if (seq > maxSeq) {
      maxSeq = seq;
    }
    if (owner === null) {
      daemonRows++;
      continue;
    }
    moved++;
    let bucket = byAgent.get(owner);
    if (bucket === undefined) {
      bucket = [];
      byAgent.set(owner, bucket);
    }
    bucket.push(r);
  }

  for (const [agentID, bucket] of byAgent) {
    const st = await mgr.agentStore(agentID);
    const ids = new Set<string>();
    for (const r of bucket) {
      st.db.exec(
        `INSERT OR IGNORE INTO session_events (seq, agent_id, turn, span_id, parent_span_id, type, payload, ts)
	     VALUES (?,?,?,?,?,?,?,?)`,
        ...r,
      );
      ids.add(r[1] as string);
    }
    // The moved rows go; the daemon's own stay. The owner resolution is per
    // agent_id, so every registry row with one of these agent_ids is one this
    // pass classified as this agent's.
    for (const id of ids) {
      reg.db.exec(`DELETE FROM session_events WHERE agent_id = ?`, id);
    }
  }
  // The seq counter must never hand out a seq a legacy row already used, or
  // the merged order breaks.
  const [cur, ok] = reg.get("journal/seq");
  if (!ok || Number(cur) < maxSeq) {
    reg.set("journal/seq", String(maxSeq));
  }
  reg.set(JournalMigrationFlag, nowText());
  log.info("migrated journal rows into agent databases", "rows", moved, "daemon_rows_kept", daemonRows);
}
