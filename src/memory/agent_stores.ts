// Ported from internal/memory/agent_stores.go.
//
// AgentStores manages the registry database plus one database file per agent
// (adr/agents-concept.md A4, Q9): the registry lives at [memory].path and holds
// the cross-agent state — processes, board_tasks, agent definitions, the legacy
// skills catalog, and the session index; each agent's own state (conversations,
// kv, files, vectors, events, goals, skills, …) lives in
// <dir>/agents/<agentID>.db next to it. Agent stores open lazily and are
// LRU-closed beyond the open cap (Q35).
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { dirname, extname, join } from "node:path";

import { ErrNoRows, Store, errorMessage, open as openStore } from "./db.js";
import { Mutex } from "../util/mutex.js";
import { nowText } from "./time.js";
import { patchClass } from "../util/patch.js";

// DefaultMaxOpenAgents is the default LRU cap on concurrently open agent
// databases (Q35).
export const DefaultMaxOpenAgents = 32;
// DefaultAgentID is the agent whose database holds sessions that were not
// run from a stored agent (root conversations, daemon-spawned workers,
// Q28).
export const DefaultAgentID = "agent_default";

// AgentStores is the registry plus the set of lazily opened per-agent stores.
export class AgentStores {
  private readonly reg: Store;
  private readonly dir: string; // <dir of registry>/agents
  private readonly maxOpen: number;

  private readonly mu = new Mutex();
  private openStores = new Map<string, Store>();
  private lru: string[] = []; // agentIDs, least-recently-used first

  // onOpen, when set, runs on every freshly opened agent store (seeding
  // skills, wiring the journal hook).
  private onOpen: ((s: Store) => void) | null = null;

  constructor(reg: Store, dir: string, maxOpen: number) {
    this.reg = reg;
    this.dir = dir;
    this.maxOpen = maxOpen;
  }

  // SetOnOpen registers a callback run on every freshly opened agent store.
  setOnOpen(fn: (s: Store) => void): void {
    this.onOpen = fn;
  }

  // openStoreMap exposes the currently open agent stores (LRU-owned), so
  // the router's synchronous fan-out reads see stores opened through the
  // manager from any path — Go's eachAgentStore sees these too.
  openStoreMap(): ReadonlyMap<string, Store> {
    return this.openStores;
  }

  // Registry returns the registry store (cross-agent state).
  registry(): Store {
    return this.reg;
  }

  // AgentDBPath is the file an agent's database lives in (Q9).
  agentDBPath(agentID: string): string {
    return join(this.dir, agentID + ".db");
  }

  // AgentStore returns one agent's store, opening its file on first use. Beyond
  // the open cap the least-recently-used store is closed (its WAL is checkpointed
  // on Close, Q33) (Q35).
  agentStore(agentID: string): Promise<Store> {
    // The lock is held across the await on purpose: it mirrors Go's mutex held
    // across Open, so two concurrent first-opens of the same agent cannot
    // double-open the file.
    return this.mu.withLock(async () => {
      const hit = this.openStores.get(agentID);
      if (hit !== undefined) {
        this.touchLocked(agentID);
        return hit;
      }
      const st = await openStore(this.agentDBPath(agentID));
      if (this.onOpen !== null) {
        this.onOpen(st);
      }
      this.openStores.set(agentID, st);
      this.lru.push(agentID);
      while (this.openStores.size > this.maxOpen) {
        const victim = this.lru.shift()!;
        const v = this.openStores.get(victim)!;
        this.openStores.delete(victim);
        try {
          v.close();
        } catch (e) {
          throw new Error(`evict ${victim}: ${errorMessage(e)}`);
        }
      }
      return st;
    });
  }

  // OpenCount reports how many agent stores are currently open (for tests/metrics).
  openCount(): Promise<number> {
    return this.mu.withLock(() => this.openStores.size);
  }

  // evictLocked closes the agent's open store, if any, and drops it from the
  // pool. The caller must hold the mutex.
  private async evictLocked(agentID: string): Promise<void> {
    const st = this.openStores.get(agentID);
    if (st !== undefined) {
      this.openStores.delete(agentID);
      const i = this.lru.indexOf(agentID);
      if (i >= 0) {
        this.lru.splice(i, 1);
      }
      st.close();
    }
  }

  // RemoveAgentDB closes the agent's store if it is open and deletes its
  // database file with the WAL/journal sidecars: deleting an agent is deleting
  // its file (adr/agent-db-consolidation.md §1). A store closed here
  // checkpoints its WAL first, so the delete is of a quiescent file.
  async removeAgentDB(agentID: string): Promise<void> {
    await this.mu.withLock(() => this.evictLocked(agentID));
    const base = this.agentDBPath(agentID);
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      await rm(base + suffix, { force: true });
    }
  }

  // WriteAgentDB replaces an agent's database file with the given bytes — the
  // import path loading a whole agent (§1). Any open store for the agent is
  // evicted first, so no handle outlives the file it was opened from.
  async writeAgentDB(agentID: string, db: Uint8Array): Promise<void> {
    await this.mu.withLock(() => this.evictLocked(agentID));
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.agentDBPath(agentID), db);
  }

  private touchLocked(agentID: string): void {
    const i = this.lru.indexOf(agentID);
    if (i >= 0) {
      this.lru.splice(i, 1);
      this.lru.push(agentID);
    }
  }

  // AgentIDs lists every agent that has a database file on disk (open or closed).
  async agentIDs(): Promise<string[] | null> {
    let entries: Dirent[];
    try {
      entries = await readdir(this.dir, { withFileTypes: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        return null; // os.IsNotExist
      }
      throw e;
    }
    let out: string[] | null = null;
    for (const e of entries) {
      const name = e.name;
      if (e.isDirectory() || extname(name) !== ".db") {
        continue;
      }
      (out ??= []).push(name.slice(0, name.length - ".db".length));
    }
    if (out !== null) out.sort(); // sort.Strings
    return out;
  }

  // StoreForSession maps a session (conversation) id to the store holding its
  // rows: the agent it was run from, or the default agent for sessions with no
  // stored agent (Q28). The mapping lives in the registry's session_index.
  async storeForSession(sessionID: string): Promise<Store> {
    const [agentID, ok] = this.reg.sessionIndexGet(sessionID);
    return this.agentStore(!ok || agentID === "" ? DefaultAgentID : agentID);
  }

  // Close closes every open agent store and the registry.
  async close(): Promise<void> {
    let firstErr: Error | null = null;
    await this.mu.withLock(() => {
      for (const [id, st] of this.openStores) {
        try {
          st.close();
        } catch (e) {
          if (firstErr === null) firstErr = new Error(`close ${id}: ${errorMessage(e)}`);
        }
        this.openStores.delete(id);
      }
      this.lru = [];
    });
    try {
      this.reg.close();
    } catch (e) {
      if (firstErr === null) firstErr = e instanceof Error ? e : new Error(String(e));
    }
    if (firstErr !== null) throw firstErr;
  }
}

// OpenAgentStores opens the registry at registryPath and prepares the per-agent
// directory beside it. maxOpen <= 0 uses DefaultMaxOpenAgents.
export async function openAgentStores(registryPath: string, maxOpen: number): Promise<AgentStores> {
  const reg = await openStore(registryPath);
  const dir = join(dirname(registryPath), "agents");
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  } catch (e) {
    try {
      reg.close(); //nolint:errcheck
    } catch {
      //nolint:errcheck
    }
    throw new Error(`create agent store directory: ${errorMessage(e)}`);
  }
  if (maxOpen <= 0) {
    maxOpen = DefaultMaxOpenAgents;
  }
  return new AgentStores(reg, dir, maxOpen);
}

// --- the registry-side session index ---

declare module "./db.js" {
  interface Store {
    // SessionIndexSet records which agent's database holds a session's rows.
    sessionIndexSet(id: string, agentID: string, status: string): void;
    // SessionIndexGet returns the agent id a session is mapped to.
    sessionIndexGet(id: string): [string, boolean];
    // SessionIndexDelete drops a session's index row (session_delete).
    sessionIndexDelete(id: string): void;
    // SessionIndexList returns the whole index (the roster's backbone).
    sessionIndexList(): SessionIndexEntry[] | null;
    // CheckpointWAL checkpoints the store's write-ahead log so the db file is
    // self-contained (Q33 — called before a backup or bundle copies the file).
    checkpointWAL(): void;
  }
}

// SessionIndexSet records which agent's database holds a session's rows.
patchClass(() => Store, "sessionIndexSet", function (this: Store, id: string, agentID: string, status: string): void {
  this.db.exec(
    `INSERT INTO session_index (id, agent_id, status, updated_at) VALUES (?, ?, ?, ?)
		 ON CONFLICT (id) DO UPDATE SET agent_id = excluded.agent_id, status = excluded.status,
		 updated_at = excluded.updated_at`,
    id,
    agentID,
    status,
    nowText(),
  );
});

// SessionIndexGet returns the agent id a session is mapped to. Like the Go
// original it swallows read errors and reports (\"\", false) for them.
patchClass(() => Store, "sessionIndexGet", function (this: Store, id: string): [string, boolean] {
  try {
    const [agentID] = this.db.queryRow(`SELECT agent_id FROM session_index WHERE id = ?`, id).scan() as [string];
    return [agentID, true];
  } catch (e) {
    if (e === ErrNoRows) return ["", false];
    return ["", false]; // Go: return agentID, err == nil — any error is a miss
  }
});

// SessionIndexDelete drops a session's index row (session_delete).
patchClass(() => Store, "sessionIndexDelete", function (this: Store, id: string): void {
  this.db.exec(`DELETE FROM session_index WHERE id = ?`, id);
});

// SessionIndexEntry is one row of session_index. Internal struct (no json
// tags — consumers map it onto wire types by hand), so the fields are
// camelCase.
export interface SessionIndexEntry {
  id: string;
  agentID: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}

// SessionIndexList returns the whole index (the roster's backbone).
patchClass(() => Store, "sessionIndexList", function (this: Store,): SessionIndexEntry[] | null {
  const rows = this.db.query(
    `SELECT id, agent_id, status, created_at, updated_at FROM session_index ORDER BY updated_at DESC, id`,
  );
  let out: SessionIndexEntry[] | null = null;
  while (rows.next()) {
    const [id, agentID, status, createdAt, updatedAt] = rows.scan() as [string, string, string, string, string];
    (out ??= []).push({ id, agentID, status, createdAt, updatedAt });
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return out;
});

// CheckpointWAL checkpoints the store's write-ahead log so the db file is
// self-contained (Q33 — called before a backup or bundle copies the file).
patchClass(() => Store, "checkpointWAL", function (this: Store,): void {
  this.db.exec(`PRAGMA wal_checkpoint(TRUNCATE)`);
});
