import type { CapabilityRequester } from "../agent/register_subagents.js";
import { newID } from "../memory/workflows.js";
import {
  CapabilityRequestApproved,
  CapabilityRequestDenied,
} from "../memory/capabilities.js";
import type { Store } from "../memory/db.js";
import { applyWorkspaceAction } from "./agent_workspace.js";
import * as protocol from "../protocol/index.js";

// The capability surface (grants_list, the API's /capabilities, the web Inbox)
// at store level. The sandbox that grants conferred is gone (adr/modular_nine.md
// §9.10 — the toolvm is deleted), so the table stays for history and the API
// shape stays, but nothing derives grants any more and the capability_request
// tool refuses: there is no generated tier left to widen a ceiling on.

// CapabilityService answers and settles capability requests from the store.
export class CapabilityService {
  store: Store;
  constructor(store: Store) {
    this.store = store;
  }

  // State reports every grant in force and every request the agent has made.
  // (Synchronous: the store reads are synchronous; callers may still await it.)
  state(): protocol.CapabilityState {
    const grants = this.store.capabilityGrantList() ?? [];
    const requests = this.store.capabilityRequestList(false) ?? [];

    const out: protocol.CapabilityState = { grants: [], requests: [] };
    for (const g of grants) {
      out.grants.push({
        id: g.id,
        source: g.source,
        capability: g.capability,
        params: g.params,
        request_id: g.request_id,
        agent_id: g.agent_id,
        created_at: g.created_at,
      });
    }
    for (const r of requests) {
      out.requests.push({
        id: r.id,
        agent_id: r.agent_id,
        tool_name: r.tool_name,
        capability: r.capability,
        params: r.params,
        reason: r.reason,
        status: r.status,
        created_at: r.created_at,
        decided_at: r.decided_at,
      });
    }
    return out;
  }

  // workspace applies an operator's per-agent workspace decision (§4, §7a):
  // grant, deny or revoke one agent's access to the operator's workspace.
  workspace(agentID: string, action: string): string {
    return applyWorkspaceAction(this.store, agentID, action);
  }

  // Decide settles a request ("approve"/"deny") or revokes a grant ("revoke"). The
  // decision is recorded in the store; with no sandbox to confer on, that is the
  // whole effect.
  decide(_signal: AbortSignal | undefined, id: string, action: string): string {
    switch (action) {
      case "approve": {
        const ok = this.store.capabilityRequestDecide(id, CapabilityRequestApproved, newID());
        if (!ok) {
          throw new Error(`no pending capability request ${JSON.stringify(id)} — it may already be decided`);
        }
        return `approved ${id} (recorded; the sandbox that would confer it is gone)`;
      }
      case "deny": {
        const ok = this.store.capabilityRequestDecide(id, CapabilityRequestDenied, "");
        if (!ok) {
          throw new Error(`no pending capability request ${JSON.stringify(id)} — it may already be decided`);
        }
        return `denied ${id}; nothing was granted`;
      }
      case "revoke": {
        const ok = this.store.capabilityGrantRevoke(id);
        if (!ok) {
          throw new Error(`no revocable grant ${JSON.stringify(id)}`);
        }
        return `revoked ${id}`;
      }
      default:
        throw new Error(`capability action ${JSON.stringify(action)} is not "approve", "deny" or "revoke"`);
    }
  }

  // PendingCount is how many requests await a decision.
  pendingCount(): number {
    const pending = this.store.capabilityRequestList(true) ?? [];
    return pending.length;
  }
}

// NewCapabilityService wires the capability surface. A null store yields null.
export function newCapabilityService(store: Store | null): CapabilityService | null {
  if (store === null) {
    return null;
  }
  return new CapabilityService(store);
}

// NewCapabilityRequester returns the capability_request handler factory. The
// generated-tools tier the tool used to widen is gone (adr/modular_nine.md
// §9.10), so a request is recorded for the audit trail and then refused.
export function newCapabilityRequester(
  store: Store | null,
  notify: ((agentID: string, text: string) => void) | null,
): (agentID: string) => CapabilityRequester {
  return (agentID: string): CapabilityRequester => {
    return (_signal, capability, reason, toolName, params) => {
      const id = newID();
      if (store !== null) {
        store.capabilityRequestCreate(id, agentID, toolName, capability, JSON.stringify(params ?? null), reason);
        if (notify != null) {
          notify(
            agentID,
            `capability request ${id} (${capability}) recorded but refused: the generated-tools tier is gone (adr/modular_nine.md §9.10)`,
          );
        }
      }
      throw new Error(
        `capability_request: no sandbox tier exists to grant ${JSON.stringify(capability)} on any more (adr/modular_nine.md §9.10); the request was recorded as ${id} and denied`,
      );
    };
  };
}
