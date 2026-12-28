import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openAgentStores } from "../memory/agent_stores.js";
import { AgentActive, AgentStaged } from "../memory/agents.js";
import { GrantSourceApproved, GrantSourceDefault } from "../memory/capabilities.js";
import { newAgentStoreRouter } from "./agent_stores.js";
import { reconcileAgentIdentities } from "./agent_identity.js";
import {
  CapabilityWorkspace,
  WorkspaceAccessDenied,
  WorkspaceAccessGranted,
  WorkspaceBaselinesMigrationFlag,
  applyWorkspaceAction,
  migrateWorkspaceBaselines,
  workspaceAccessFor,
  writeWorkspaceBaseline,
} from "./agent_workspace.js";
import "../memory/capabilities.js";
import "../memory/kv.js";
import "../memory/agent_identity.js";
import "../memory/agents.js";
import "../memory/agent_stores.js";

function tmpDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "nine-workspace-"));
}

// Workspace access is a per-agent capability (adr/agent-db-consolidation.md
// §4, §7a): grants are registry state keyed by agent ID — shared by default
// for native agents, nothing for imports until the operator grants — and an
// agent cannot regain reach by rewriting its own file.
describe("workspace capability", () => {
  it("grants native agents the baseline, denies imports until granted", async () => {
    const dir = tmpDir();
    const m = await openAgentStores(path.join(dir, "nine.db"), 32);
    try {
      const reg = m.registry();
      const router = newAgentStoreRouter(m);

      // Native creation: baseline written, a session under it has access.
      const a = router.agentCreate("native", "", "[]", "", "", "");
      expect(a.status).toBe(AgentActive);
      expect(workspaceAccessFor(m, "conv_native")).toBe(true); // unmapped → default agent
      reg.sessionIndexSet("conv_a", a.id, "active");
      expect(workspaceAccessFor(m, "conv_a")).toBe(true);
      const [g, found] = reg.capabilityGrantGetAgent(a.id, CapabilityWorkspace);
      expect(found && g.source).toBe(GrantSourceDefault);

      // Staged import: no baseline — nothing until the operator grants (§8).
      const b = router.agentCreateWithStatus("imported", "", "[]", "", "", "", AgentStaged);
      reg.sessionIndexSet("conv_b", b.id, "active");
      expect(workspaceAccessFor(m, "conv_b")).toBe(false);
      expect(reg.capabilityGrantExistsAgent(b.id, CapabilityWorkspace)).toBe(false);

      // The operator grants; the approved row is durable and effective.
      applyWorkspaceAction(reg, b.id, "grant");
      expect(workspaceAccessFor(m, "conv_b")).toBe(true);
      const [bg, bfound] = reg.capabilityGrantGetAgent(b.id, CapabilityWorkspace);
      expect(bfound && bg.source).toBe(GrantSourceApproved);
    } finally {
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deny overrides the baseline; revoke restores it", async () => {
    const dir = tmpDir();
    const m = await openAgentStores(path.join(dir, "nine.db"), 32);
    try {
      const reg = m.registry();
      const router = newAgentStoreRouter(m);
      const a = router.agentCreate("native", "", "[]", "", "", "");
      reg.sessionIndexSet("conv_a", a.id, "active");
      expect(workspaceAccessFor(m, "conv_a")).toBe(true);

      // Deny: the operator's approved row overrides the baseline.
      applyWorkspaceAction(reg, a.id, "deny");
      expect(workspaceAccessFor(m, "conv_a")).toBe(false);
      const [g, found] = reg.capabilityGrantGetAgent(a.id, CapabilityWorkspace);
      expect(found && g.params).toBe(WorkspaceAccessDenied);

      // Revoke: the approved row goes, the baseline applies again.
      applyWorkspaceAction(reg, a.id, "revoke");
      expect(workspaceAccessFor(m, "conv_a")).toBe(true);

      // Revoke of nothing reports it; grant after revoke works.
      expect(applyWorkspaceAction(reg, a.id, "revoke")).toMatch(/holds no operator workspace grant/);
      applyWorkspaceAction(reg, a.id, "grant");
      const [g2] = reg.capabilityGrantGetAgent(a.id, CapabilityWorkspace);
      expect(g2.params).toBe(WorkspaceAccessGranted);
    } finally {
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed on an unrecognized agent database (§7a)", async () => {
    const dir = tmpDir();
    const m = await openAgentStores(path.join(dir, "nine.db"), 32);
    try {
      const reg = m.registry();
      const router = newAgentStoreRouter(m);
      const a = router.agentCreate("hijacked", "", "[]", "", "", "");
      reg.sessionIndexSet("conv_a", a.id, "active");

      // The database stops being the roster row's own — as if the file were
      // swapped. It loses its grants, never the boundary.
      const st = await m.agentStore(a.id);
      st.writeAgentIdentity("agent_from_another_daemon");
      expect(workspaceAccessFor(m, "conv_a")).toBe(false);

      // Recognition restored, access restored.
      st.writeAgentIdentity(a.id);
      expect(workspaceAccessFor(m, "conv_a")).toBe(true);
    } finally {
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates baselines for pre-existing recognized agents once", async () => {
    const dir = tmpDir();
    const m = await openAgentStores(path.join(dir, "nine.db"), 32);
    try {
      const reg = m.registry();
      // Pre-capability agents: one recognized native, one unrecognized import.
      const a = reg.agentCreate("old-native", "", "[]", "", "", "");
      const b = reg.agentCreateWithStatus("old-import", "", "[]", "", "", "", AgentStaged);
      const stB = await m.agentStore(b.id);
      stB.writeAgentIdentity("agent_from_another_daemon");

      // Boot order: identities reconcile first (the pre-identity native db is
      // adopted), then baselines — the import keeps its foreign ID and gets
      // nothing.
      await reconcileAgentIdentities(m);
      await migrateWorkspaceBaselines(m);
      expect(reg.capabilityGrantExistsAgent(a.id, CapabilityWorkspace)).toBe(true);
      expect(reg.capabilityGrantExistsAgent(b.id, CapabilityWorkspace)).toBe(false);
      const [, done] = reg.get(WorkspaceBaselinesMigrationFlag);
      expect(done).toBe(true);

      // Once: a baseline removed by the operator is not re-added at boot.
      reg.capabilityGrantDeleteAgent(a.id, CapabilityWorkspace, "");
      await migrateWorkspaceBaselines(m);
      expect(reg.capabilityGrantExistsAgent(a.id, CapabilityWorkspace)).toBe(false);
    } finally {
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes the baseline directly when asked (creation path helper)", async () => {
    const dir = tmpDir();
    const m = await openAgentStores(path.join(dir, "nine.db"), 32);
    try {
      const reg = m.registry();
      writeWorkspaceBaseline(reg, "agent_direct");
      const [g, found] = reg.capabilityGrantGetAgent("agent_direct", CapabilityWorkspace);
      expect(found && g.source).toBe(GrantSourceDefault);
      expect(workspaceAccessFor(m, "session_of_agent_direct_direct_check")).toBe(true); // unmapped
    } finally {
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
