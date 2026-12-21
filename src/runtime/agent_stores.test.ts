import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import "../memory/index.js";
import { openAgentStores, DefaultAgentID } from "../memory/agent_stores.js";
import { newAgentStoreRouter } from "./agent_stores.js";
import { DBEntry } from "../backup/backup.js";

// Port of internal/runtime/agent_stores_test.go.

// The router over per-agent stores (A4/Q31): session-scoped writes land in the
// session's agent db, daemon-wide reads fan out and merge, cross-agent state
// stays in the registry, and backup snapshots every db (Q33).
describe("agentStoreRouter", () => {
  it("routes session writes and fans out reads", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nine-agentstores-"));
    const mgr = await openAgentStores(path.join(dir, "nine.db"), 0);
    const r = newAgentStoreRouter(mgr);

    const a1 = r.agentCreate("Alpha", "researcher", "[]", "", "", "");
    const a2 = r.agentCreate("Beta", "writer", "[]", "", "", "");
    r.sessionIndexSet("s1", a1.id);
    r.sessionIndexSet("s2", a2.id);

    // Session-scoped rows go to the mapped agent's db, not the registry.
    const st1 = await mgr.storeForSession("s1");
    st1.conversationCreate("s1");
    st1.set("k1", "v1");
    const st2 = await mgr.storeForSession("s2");
    st2.conversationCreate("s2");
    st2.set("k2", "v2");
    expect(mgr.registry().conversationGet("s1")).toBeNull();

    // An unmapped session lands in the default agent's db (Q28).
    r.conversationCreate("s0");
    const st0 = await mgr.storeForSession("s0");
    expect(st0.dbPath).toBe(mgr.agentDBPath(DefaultAgentID));
    expect(st0.conversationGet("s0")).not.toBeNull();

    // Daemon-wide reads fan out and merge across agent dbs.
    const sessions = r.sessionList() ?? [];
    expect(sessions.length).toBe(2);
    const kvs = r.kvEntries() ?? [];
    const seen = new Set(kvs.map((kv) => kv.key));
    expect(seen.has("k1")).toBe(true);
    expect(seen.has("k2")).toBe(true);
    const [v, ok] = r.get("k1");
    expect(ok).toBe(true);
    expect(v).toBe("v1");

    // Cross-agent state stays in the registry and round-trips through the
    // router.
    const bt = r.boardTaskCreate("title", "spec", "test", "test", "", 0, 0);
    const [, btOk] = r.boardTaskGet(bt.id);
    expect(btOk).toBe(true);
    const agents = r.agentList() ?? [];
    expect(agents.length).toBe(2);

    // Backup snapshots the registry plus every agent db (Q33).
    const files = await r.backupDBs(mkdtempSync(path.join(tmpdir(), "nine-backup-")));
    const names = new Set(files.map((f) => f.name));
    for (const want of [DBEntry, `agents/${a1.id}.db`, `agents/${a2.id}.db`, `agents/${DefaultAgentID}.db`]) {
      expect(names.has(want), `backup missing ${want}`).toBe(true);
    }
  });
});
