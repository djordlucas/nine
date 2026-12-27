import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openAgentStores } from "../memory/agent_stores.js";
import { agentBundleTarWithDB, parseAgentBundleTarWithDB } from "../memory/agent_bundle.js";
import { AgentStaged } from "../memory/agents.js";
import { SkillSourceAgent, type Skill } from "../memory/skills.js";
import {
  AgentVersionsMigrationFlag,
  adoptImportedAgentDatabase,
  migrateAgentVersionsToAgentStores,
  provisionNewAgentDatabase,
  reconcileAgentIdentities,
} from "./agent_identity.js";
import "../memory/agents.js";
import "../memory/backup.js";
import "../memory/agent_identity.js";
import "../memory/conversations.js";
import "../memory/kv.js";
import "../memory/skills.js";

function tmpDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "nine-agent-db-unit-"));
}

function agentSkill(name: string): Skill {
  return { name, description: "d", tags: null, content: "body of " + name, source: SkillSourceAgent };
}

// The agent database is the unit (adr/agent-db-consolidation.md §1): a snapshot
// of it is the export, loading it is the import, the daemon's ID inside it is
// the recognition key (§7a), and its hash is validated at import (§8).
describe("agent database unit: export, import, identity", () => {
  it("round-trips a whole agent: snapshot, hash-validated bundle, import, adopt", async () => {
    const dir = tmpDir();
    const m = await openAgentStores(path.join(dir, "nine.db"), 0);
    try {
      // An agent with state in its own database: a version row (from the
      // registry's create), a skill, a conversation.
      const reg = m.registry();
      const a = reg.agentCreate("porter", "", "[]", "", "", "");
      const st = await m.agentStore(a.id);
      st.skillUpsert(agentSkill("packing"));
      st.conversationCreate("conv_porter_1");
      st.conversationSetAgent("conv_porter_1", a.id);
      provisionNewAgentDatabase(m, a.id, a.version);
      await new Promise((r) => setTimeout(r, 20)); // fire-and-forget provision lands

      // Export: the online backup snapshot is the bundle's agent.db, and the
      // manifest records its hash and size.
      const tmp = path.join(dir, "snapshot.db");
      await st.backupTo(tmp);
      const dbBytes = new Uint8Array(await readFile(tmp));
      const tar = agentBundleTarWithDB(a, dbBytes);
      const { manifest, db } = parseAgentBundleTarWithDB(tar);
      expect(db).not.toBeNull();
      expect(manifest.db_sha256).toBeTruthy();
      expect(manifest.db_size).toBe(db!.length);
      expect(manifest.source_agent_id).toBe(a.id);

      // Import: a staged roster row is created, the snapshot becomes its file.
      const b = reg.agentCreateWithStatus("porter", "", "[]", "", "", "", AgentStaged);
      await m.writeAgentDB(b.id, db!);
      // The file keeps its source daemon's ID until approve (§7a): it is not
      // recognized yet.
      const staged = await m.agentStore(b.id);
      expect(staged.agentRecognized(b.id)).toBe(false);
      expect(staged.agentIdentity()).toBe(a.id);

      // Approve adopts the database: identity, version history and session
      // index all re-keyed to the roster row.
      reg.agentApprove(b.id);
      await adoptImportedAgentDatabase(m, b.id);
      const adopted = await m.agentStore(b.id);
      expect(adopted.agentRecognized(b.id)).toBe(true);
      expect(adopted.agentIdentity()).toBe(b.id);
      const [sk, found] = adopted.skillGet("packing");
      expect(found && sk.content).toBe("body of packing");
      expect(adopted.agentVersions(b.id)!.length).toBeGreaterThanOrEqual(1);
      expect(adopted.agentVersions(b.id)![0]!.agent_id).toBe(b.id);
      const [agentID, ok] = reg.sessionIndexGet("conv_porter_1");
      expect(ok && agentID).toBe(b.id);
      expect(existsSync(m.agentDBPath(a.id))).toBe(true);
    } finally {
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses an agent.db whose bytes do not match the recorded hash (§8)", async () => {
    const dir = tmpDir();
    const m = await openAgentStores(path.join(dir, "nine.db"), 0);
    try {
      const reg = m.registry();
      const a = reg.agentCreate("tamper", "", "[]", "", "", "");
      const st = await m.agentStore(a.id);
      const tmp = path.join(dir, "snapshot.db");
      await st.backupTo(tmp);
      const dbBytes = new Uint8Array(await readFile(tmp));
      const tar = agentBundleTarWithDB(a, dbBytes);
      // Tamper the agent.db content inside the tar (headers and their
      // checksums are untouched; only the payload changes), so the recorded
      // hash no longer describes what the bundle carries.
      const manifestSize = parseInt(Buffer.from(tar.slice(124, 136)).toString("latin1").trim(), 8);
      const dbContentOff = 512 + (manifestSize + (-manifestSize & 511)) + 512;
      expect(Buffer.from(tar.slice(dbContentOff - 512, dbContentOff - 512 + 8)).toString("latin1")).toBe("agent.db");
      const tampered = tar.slice();
      tampered[dbContentOff + 100] = tampered[dbContentOff + 100]! ^ 0x01;
      expect(() => parseAgentBundleTarWithDB(tampered)).toThrow(/hash mismatch/);
    } finally {
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reconciles identities at boot and leaves imports unrecognized", async () => {
    const dir = tmpDir();
    const m = await openAgentStores(path.join(dir, "nine.db"), 0);
    try {
      const reg = m.registry();
      // A pre-identity agent: the boot reconcile writes the daemon's ID.
      const a = reg.agentCreate("legacy", "", "[]", "", "", "");
      const st = await m.agentStore(a.id);
      expect(st.agentIdentity()).toBe("");
      await reconcileAgentIdentities(m);
      expect((await m.agentStore(a.id)).agentRecognized(a.id)).toBe(true);

      // A foreign database (an import awaiting approve) keeps its old ID.
      const b = reg.agentCreateWithStatus("foreign", "", "[]", "", "", "", AgentStaged);
      const bst = await m.agentStore(b.id);
      bst.writeAgentIdentity("agent_from_another_daemon");
      await reconcileAgentIdentities(m);
      expect((await m.agentStore(b.id)).agentRecognized(b.id)).toBe(false);
      expect((await m.agentStore(b.id)).agentIdentity()).toBe("agent_from_another_daemon");
    } finally {
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates version history into agent databases once", async () => {
    const dir = tmpDir();
    const m = await openAgentStores(path.join(dir, "nine.db"), 0);
    try {
      const reg = m.registry();
      const a = reg.agentCreate("versioned", "", "[]", "", "", "");
      reg.agentUpdate(a.id, { role: "researcher" });
      await migrateAgentVersionsToAgentStores(m);
      const st = await m.agentStore(a.id);
      const vs = st.agentVersions(a.id)!;
      expect(vs.length).toBe(2);
      const [, done] = reg.get(AgentVersionsMigrationFlag);
      expect(done).toBe(true);

      // The copy runs once: a row removed from the agent's history stays gone.
      st.db.exec(`DELETE FROM agent_versions WHERE version = 2`);
      await migrateAgentVersionsToAgentStores(m);
      expect((await m.agentStore(a.id)).agentVersions(a.id)!.length).toBe(1);
    } finally {
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deleting an agent deletes its file (§1); a live session keeps it", async () => {
    const dir = tmpDir();
    const m = await openAgentStores(path.join(dir, "nine.db"), 0);
    try {
      const reg = m.registry();
      const a = reg.agentCreate("gone", "", "[]", "", "", "");
      provisionNewAgentDatabase(m, a.id, a.version);
      await new Promise((r) => setTimeout(r, 20));
      await m.removeAgentDB(a.id);
      expect(existsSync(m.agentDBPath(a.id))).toBe(false);
      expect(await m.agentStore(a.id)).toBeTruthy(); // reopened fresh on demand

      // writeAgentDB replaces the file and evicts any stale handle.
      const bytes = new Uint8Array(await readFile(m.agentDBPath(a.id)));
      await m.writeAgentDB(a.id, bytes);
      expect(existsSync(m.agentDBPath(a.id))).toBe(true);
    } finally {
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
