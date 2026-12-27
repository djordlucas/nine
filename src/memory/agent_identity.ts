// Agent identity (adr/agent-db-consolidation.md §7a): the daemon writes its
// agent ID into the agent's own database, and that recorded ID is the
// recognition key for everything the registry keys by agent — grants first of
// all. The rule is fail closed: a database whose recorded ID is missing or does
// not match the roster row is unrecognized and gets nothing operator-granted.
import { Store } from "./db.js";
import { patchClass } from "../util/patch.js";

// AgentIdentityKey is the kv row that holds the agent's ID inside its own
// database. Empty means the database has not been recognized by any daemon.
export const AgentIdentityKey = "agent/identity";

declare module "./db.js" {
  interface Store {
    // writeAgentIdentity records the daemon's agent ID in the agent database.
    writeAgentIdentity(agentID: string): void;
    // agentIdentity returns the ID recorded in this database ("" when none).
    agentIdentity(): string;
    // agentRecognized reports whether this database is the roster row's own.
    agentRecognized(agentID: string): boolean;
  }
}

// WriteAgentIdentity records the daemon's agent ID in the agent database.
patchClass(() => Store, "writeAgentIdentity", function (this: Store, agentID: string): void {
  this.set(AgentIdentityKey, agentID);
});

// AgentIdentity returns the ID recorded in this database ("" when none).
patchClass(() => Store, "agentIdentity", function (this: Store,): string {
  const [v, ok] = this.get(AgentIdentityKey);
  return ok ? v : "";
});

// AgentRecognized reports whether this database is the roster row's own: the
// recorded ID matches. A database with no recorded ID (a pre-identity file) or
// another daemon's ID (an import awaiting approval) is not recognized.
patchClass(() => Store, "agentRecognized", function (this: Store, agentID: string): boolean {
  return this.agentIdentity() === agentID;
});
