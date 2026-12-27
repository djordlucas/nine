import { log } from "../util/logger.js";
import { nowText } from "../memory/time.js";
import { newID } from "../memory/workflows.js";
import { DefaultAgentID, type AgentStores } from "../memory/agent_stores.js";
import { GrantSourceApproved, GrantSourceDefault } from "../memory/capabilities.js";
import type { Store } from "../memory/db.js";
import "../memory/capabilities.js";
import "../memory/agent_identity.js";
import "../memory/kv.js";

// Workspace access as a per-agent capability (adr/agent-db-consolidation.md
// §4, §7a): the operator's workspace is daemon-owned and shared by default,
// and an agent's reach into it is the operator's decision — held in the
// registry, keyed by agent ID, never in the agent's own database, so it does
// not travel with an export and an agent cannot regain reach by rewriting its
// file.

// CapabilityWorkspace is the capability name; its params carry
// {"access": "granted" | "denied"}.
export const CapabilityWorkspace = "workspace";
export const WorkspaceAccessGranted = '{"access":"granted"}';
export const WorkspaceAccessDenied = '{"access":"denied"}';

// WorkspaceBaselinesMigrationFlag marks a registry whose pre-existing agents
// have received their workspace baseline.
export const WorkspaceBaselinesMigrationFlag = "migrated/workspace_baselines";

// accessOf reads a grant row's params: anything but an explicit "denied" is
// access granted.
function accessOf(params: string | undefined): boolean {
  return (params ?? "") !== WorkspaceAccessDenied;
}

// writeWorkspaceBaseline writes the daemon's baseline grant — workspace
// shared — for one agent (§4: shared by default). Called at native agent
// creation and by the one-time migration; an imported agent gets no baseline
// (§8: it starts with no grants, and the operator grants what they choose).
export function writeWorkspaceBaseline(reg: Store, agentID: string): void {
  reg.capabilityGrantUpsertAgent(newID(), agentID, GrantSourceDefault, CapabilityWorkspace, WorkspaceAccessGranted);
}

// migrateWorkspaceBaselines carries the baseline to every recognized active
// agent that predates the capability, once per registry. Unrecognized agents —
// imports awaiting approval — are skipped: they keep nothing until the
// operator grants it.
export async function migrateWorkspaceBaselines(mgr: AgentStores): Promise<void> {
  const reg = mgr.registry();
  const [, done] = reg.get(WorkspaceBaselinesMigrationFlag);
  if (done) {
    return;
  }
  let n = 0;
  for (const a of reg.agentList() ?? []) {
    if (reg.capabilityGrantExistsAgent(a.id, CapabilityWorkspace)) {
      continue;
    }
    let recognized = false;
    try {
      const st = await mgr.agentStore(a.id);
      recognized = st.agentRecognized(a.id);
    } catch {
      continue;
    }
    if (!recognized) {
      continue;
    }
    writeWorkspaceBaseline(reg, a.id);
    n++;
  }
  reg.set(WorkspaceBaselinesMigrationFlag, nowText());
  if (n > 0) {
    log.info("wrote workspace baselines", "agents", n);
  }
}

// workspaceAccessFor reports whether the agent a session runs from may reach
// the operator's workspace (§4). The effective grant is the operator's
// approved row when one exists, else the baseline; no row at all is the
// imported agent's starting state — denied. Recognition is fail closed
// (§7a): a database whose recorded ID is not the roster row's holds no
// grants.
export function workspaceAccessFor(mgr: AgentStores, sessionID: string): boolean {
  const reg = mgr.registry();
  const [agentID, ok] = reg.sessionIndexGet(sessionID);
  const id = ok && agentID !== "" ? agentID : DefaultAgentID;
  const [g, found] = reg.capabilityGrantGetAgent(id, CapabilityWorkspace);
  if (!found) {
    // The default agent always holds its baseline; a roster agent without
    // any row is an import the operator has not granted yet.
    return id === DefaultAgentID;
  }
  const st = mgr.openStoreMap().get(id);
  if (st !== undefined && !(st as Store).agentRecognized(id)) {
    return false;
  }
  return accessOf(g.params);
}

// applyWorkspaceAction settles an operator's workspace decision on one agent
// (§4): grant and deny write the durable approved row that overrides the
// baseline; revoke removes it, so the baseline (shared by default) applies
// again — and an import without a baseline falls back to denied.
export function applyWorkspaceAction(reg: Store, agentID: string, action: string): string {
  switch (action) {
    case "grant": {
      reg.capabilityGrantDeleteAgent(agentID, CapabilityWorkspace, GrantSourceApproved);
      reg.capabilityGrantUpsertAgent(newID(), agentID, GrantSourceApproved, CapabilityWorkspace, WorkspaceAccessGranted);
      return `granted workspace to ${agentID}`;
    }
    case "deny": {
      reg.capabilityGrantDeleteAgent(agentID, CapabilityWorkspace, GrantSourceApproved);
      reg.capabilityGrantUpsertAgent(newID(), agentID, GrantSourceApproved, CapabilityWorkspace, WorkspaceAccessDenied);
      return `denied workspace to ${agentID}`;
    }
    case "revoke": {
      const ok = reg.capabilityGrantDeleteAgent(agentID, CapabilityWorkspace, GrantSourceApproved);
      return ok ? `revoked the workspace grant of ${agentID}` : `${agentID} holds no operator workspace grant`;
    }
    default:
      throw new Error(`workspace action ${JSON.stringify(action)} is not "grant", "deny" or "revoke"`);
  }
}
