// Ported from internal/memory/capabilities.go.
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern).
import { ErrNoRows, Store, type Tx } from "./db.js";
import { EvCapabilityDecided, EvCapabilityRequested, EvCapabilityRevoked } from "./journal_state.js";
import { patchClass } from "../util/patch.js";

// Grant sources. The distinction is what lets nine.toml stay authoritative for
// what it declares while an operator's approval outlives a boot.
export const GrantSourceDefault = "default";
// GrantSourceConfig is read from [tools.agent.capabilities].
export const GrantSourceConfig = "config";
// GrantSourceApproved was conferred by an operator answering a request.
export const GrantSourceApproved = "approved";

// Capability request statuses.
export const CapabilityRequestPending = "pending";
export const CapabilityRequestApproved = "approved";
export const CapabilityRequestDenied = "denied";

// rfc3339Now renders the current instant the way Go's
// time.Now().UTC().Format(time.RFC3339) does — second precision, no fractional
// part. The capability tables use this, not nowText: their created_at/decided_at
// are RFC3339, and the ORDER BY created_at DESC in CapabilityRequestList relies
// on that fixed width.
function rfc3339Now(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

// CapabilityRequest is one row of capability_requests: the agent asking an
// operator to widen the generated tier's ceiling. It is a record of the asking,
// never a grant — approval writes a CapabilityGrant, and that is what confers.
// Wire type: json tag names kept (snake_case), omitempty → optional.
export interface CapabilityRequest {
  id: string;
  agent_id: string;
  tool_name?: string; // omitempty
  capability: string;
  params?: string; // omitempty; JSON, capability-specific
  reason?: string; // omitempty
  status: string; // pending | approved | denied
  created_at: string;
  decided_at?: string; // omitempty
}

// CapabilityGrant is one row of capability_grants: a capability that is in force
// for the generated tier, and where it came from. Wire type as above.
export interface CapabilityGrant {
  id: string;
  source: string; // default | config | approved
  capability: string;
  params?: string; // omitempty
  request_id?: string; // omitempty
  // agent_id keys the grant to one roster agent (adr/agent-db-consolidation.md
  // §7a); '' is the pre-keying daemon-wide tier.
  agent_id?: string; // omitempty
  created_at: string;
}

// zeroCapabilityRequest is the Go CapabilityRequest{} zero value on a miss.
function zeroCapabilityRequest(): CapabilityRequest {
  return { id: "", agent_id: "", capability: "", status: "", created_at: "" };
}

declare module "./db.js" {
  interface Store {
    // CapabilityRequestCreate records a pending request. This is the only write
    // on either table the agent can reach, and it cannot set a status.
    capabilityRequestCreate(
      id: string,
      agentID: string,
      toolName: string,
      capability: string,
      params: string,
      reason: string,
    ): void;
    // CapabilityRequestList returns requests newest first (null when none).
    // pendingOnly narrows to those still awaiting a decision.
    capabilityRequestList(pendingOnly: boolean): CapabilityRequest[] | null;
    // CapabilityRequestGet returns one request, or ok=false when no such id exists.
    capabilityRequestGet(id: string): [CapabilityRequest, boolean];
    // CapabilityRequestDecide settles a request and, when approving, writes the
    // grant it confers. ok=false means the request was already decided, or never
    // existed.
    capabilityRequestDecide(id: string, status: string, grantID: string): boolean;
    // CapabilityGrantList returns every grant in force, approved ones first
    // (null when none).
    capabilityGrantList(): CapabilityGrant[] | null;
    // CapabilityGrantRevoke removes one approved grant. ok=false means no such id.
    capabilityGrantRevoke(id: string): boolean;
    // CapabilityGrantsReconcile replaces every derived grant with the ones
    // passed, in one transaction, and leaves `approved` rows untouched.
    capabilityGrantsReconcile(derived: CapabilityGrant[]): void;
  }
}

// CapabilityRequestCreate records a pending request. This is the only write on
// either table the agent can reach, and it cannot set a status: a request arrives
// pending or not at all.
patchClass(() => Store, "capabilityRequestCreate", function (this: Store,
  id: string,
  agentID: string,
  toolName: string,
  capability: string,
  params: string,
  reason: string,
): void {
  this.db.exec(
    `INSERT INTO capability_requests(id, agent_id, tool_name, capability, params, reason, status, created_at)
		 VALUES(?,?,?,?,?,?,'pending',?)`,
    id,
    agentID,
    toolName,
    capability,
    nullIfEmpty(params), // sql.NullString: NULL when ""
    reason,
    rfc3339Now(),
  );
  this.journalState(agentID, EvCapabilityRequested, {
    id: id,
    tool: toolName,
    capability: capability,
    reason: reason,
  });
});

// CapabilityRequestList returns requests newest first. pendingOnly narrows to
// those still awaiting a decision.
patchClass(() => Store, "capabilityRequestList", function (this: Store, pendingOnly: boolean): CapabilityRequest[] | null {
  let q = `SELECT id, agent_id, tool_name, capability, params, reason, status, created_at, decided_at
	      FROM capability_requests`;
  if (pendingOnly) {
    q += ` WHERE status = 'pending'`;
  }
  q += ` ORDER BY created_at DESC, id DESC`;

  const rows = this.db.query(q);
  let out: CapabilityRequest[] | null = null; // Go: var out []CapabilityRequest — nil when none
  try {
    while (rows.next()) {
      (out ??= []).push(scanCapabilityRequest(rows));
    }
    const err = rows.err();
    if (err) throw err;
  } finally {
    rows.close();
  }
  return out;
});

// CapabilityRequestGet returns one request, or ok=false when no such id exists.
patchClass(() => Store, "capabilityRequestGet", function (this: Store, id: string): [CapabilityRequest, boolean] {
  const rows = this.db.query(
    `SELECT id, agent_id, tool_name, capability, params, reason, status, created_at, decided_at
		 FROM capability_requests WHERE id = ?`,
    id,
  );
  try {
    if (!rows.next()) {
      const err = rows.err();
      if (err) throw err;
      return [zeroCapabilityRequest(), false];
    }
    return [scanCapabilityRequest(rows), true];
  } finally {
    rows.close();
  }
});

// CapabilityRequestDecide settles a request and, when approving, writes the grant
// it confers — both in one transaction, so a decision never leaves a request
// marked approved with no grant behind it.
//
// The guard on status is what makes a second approval a no-op rather than a second
// grant: ok=false means the request was already decided, or never existed.
patchClass(() => Store, "capabilityRequestDecide", function (this: Store, id: string, status: string, grantID: string): boolean {
  if (status !== CapabilityRequestApproved && status !== CapabilityRequestDenied) {
    // Go %q → JSON.stringify (double-quoted)
    throw new Error(
      `capability request status ${JSON.stringify(status)} must be ${JSON.stringify(CapabilityRequestApproved)} or ${JSON.stringify(CapabilityRequestDenied)}`,
    );
  }

  const tx = this.db.beginWrite();
  try {
    const now = rfc3339Now();
    let agentID = "";
    let decided = true;
    try {
      [agentID] = tx
        .queryRow(
          `UPDATE capability_requests SET status = ?, decided_at = ?
		 WHERE id = ? AND status = 'pending'
		 RETURNING agent_id`,
          status,
          now,
          id,
        )
        .scan() as [string];
    } catch (e) {
      if (e === ErrNoRows) {
        decided = false;
      } else {
        throw e;
      }
    }
    if (!decided) {
      tx.rollback();
      return false;
    }

    if (status === CapabilityRequestApproved) {
      const [capability, paramsRaw] = tx
        .queryRow(`SELECT capability, params FROM capability_requests WHERE id = ?`, id)
        .scan() as [string, string | null]; // sql.NullString
      const params = paramsRaw ?? "";
      tx.exec(
        `INSERT INTO capability_grants(id, source, capability, params, request_id, agent_id, created_at)
			 VALUES(?,?,?,?,?,?,?)`,
        grantID,
        GrantSourceApproved,
        capability,
        nullIfEmpty(params),
        id,
        agentID,
        now,
      );
    }

    tx.commit();
    const ev: Record<string, unknown> = { id: id, status: status };
    if (status === CapabilityRequestApproved) {
      ev["grant_id"] = grantID;
    }
    this.journalState(agentID, EvCapabilityDecided, ev);
    return true;
  } catch (e) {
    tx.rollback(); // no-op once Commit succeeds
    throw e;
  }
});

// CapabilityGrantList returns every grant in force, approved ones first so an
// operator reading it sees what they conferred before what the file did.
patchClass(() => Store, "capabilityGrantList", function (this: Store,): CapabilityGrant[] | null {
  const rows = this.db.query(
    `SELECT id, source, capability, params, request_id, agent_id, created_at
		 FROM capability_grants
		 ORDER BY CASE source WHEN 'approved' THEN 0 WHEN 'config' THEN 1 ELSE 2 END,
		          capability, id`,
  );
  let out: CapabilityGrant[] | null = null;
  try {
    while (rows.next()) {
      const [id, source, capability, params, reqID, agentID, createdAt] = rows.scan() as [
        string,
        string,
        string,
        string | null, // sql.NullString
        string | null,
        string,
        string,
      ];
      const g: CapabilityGrant = { id, source, capability, created_at: createdAt };
      const p = params ?? ""; // sql.NullString.String
      if (p !== "") g.params = p; // omitempty
      const r = reqID ?? "";
      if (r !== "") g.request_id = r; // omitempty
      if (agentID !== "") g.agent_id = agentID; // omitempty
      (out ??= []).push(g);
    }
    const err = rows.err();
    if (err) throw err;
  } finally {
    rows.close();
  }
  return out;
});

// CapabilityGrantRevoke removes one grant. ok=false means no such id.
//
// Only an `approved` grant is revocable here. A `config` or `default` row is
// derived — it would reappear at the next boot — so revoking one is an edit to
// nine.toml, not a command.
patchClass(() => Store, "capabilityGrantRevoke", function (this: Store, id: string): boolean {
  const res = this.db.exec(`DELETE FROM capability_grants WHERE id = ? AND source = 'approved'`, id);
  const n = res.rowsAffected();
  if (n === 0) {
    return false;
  }
  this.journalState("", EvCapabilityRevoked, { grant_id: id });
  return true;
});

// CapabilityGrantsReconcile replaces every derived grant with the ones passed,
// in one transaction, and leaves `approved` rows untouched.
//
// Delete-and-reinsert rather than a diff is what makes nine.toml behave as both a
// first-boot seed and a change feed without a sentinel or a stored snapshot: a
// grant the file adds appears, one it edits changes, one it stops declaring goes
// away, and one it never mentioned is not its business. The alternative — seeding
// once behind a sentinel — cannot express the removal, and for a capability
// ceiling removal is the case that has to work.
patchClass(() => Store, "capabilityGrantsReconcile", function (this: Store, derived: CapabilityGrant[]): void {
  const tx: Tx = this.db.beginWrite();
  try {
    tx.exec(`DELETE FROM capability_grants WHERE source IN ('config', 'default')`);
    const now = rfc3339Now();
    for (const g of derived) {
      tx.exec(
        `INSERT INTO capability_grants(id, source, capability, params, created_at)
			 VALUES(?,?,?,?,?)`,
        g.id,
        g.source,
        g.capability,
        nullIfEmpty(g.params ?? ""),
        now,
      );
    }
    tx.commit();
  } catch (e) {
    tx.rollback(); // no-op once Commit succeeds
    throw e;
  }
});

// scannable is Go's `interface{ Scan(...any) error }` satisfied by *sql.Rows
// after Next.
interface scannable {
  scan(): unknown[];
}

function scanCapabilityRequest(row: scannable): CapabilityRequest {
  const [id, agentID, toolName, capability, params, reason, status, createdAt, decided] = row.scan() as [
    string,
    string,
    string,
    string,
    string | null, // sql.NullString
    string,
    string,
    string,
    string | null,
  ];
  const r: CapabilityRequest = { id, agent_id: agentID, capability, status, created_at: createdAt };
  // omitempty: assign only when non-empty so a re-marshal matches Go's.
  if (toolName !== "") r.tool_name = toolName;
  const p = params ?? ""; // sql.NullString.String
  if (p !== "") r.params = p;
  if (reason !== "") r.reason = reason;
  const d = decided ?? "";
  if (d !== "") r.decided_at = d;
  return r;
}

// nullIfEmpty is Go's sql.NullString{String: s, Valid: s != ""}: an empty string
// binds as NULL, anything else as the string. better-sqlite3 binds null as NULL.
function nullIfEmpty(s: string): string | null {
  return s === "" ? null : s;
}

// --- agent-scoped grants (adr/agent-db-consolidation.md §7a) ---
//
// Grants are operator decisions about this daemon, keyed by roster agent ID in
// the registry — never in the agent database, so they never travel with an
// export. The workspace capability (§4) is the first enforced one: row sources
// follow the existing doctrine — a `default` row is the daemon's baseline
// (rewritten only where absent), an `approved` row is the operator's durable
// word and overrides it.

declare module "./db.js" {
  interface Store {
    // capabilityGrantUpsertAgent writes or replaces one agent's grant of a
    // capability (source decided by the caller).
    capabilityGrantUpsertAgent(id: string, agentID: string, source: string, capability: string, params: string): void;
    // capabilityGrantDeleteAgent removes one agent's grant rows of a
    // capability (optionally one source); true when anything was removed.
    capabilityGrantDeleteAgent(agentID: string, capability: string, source: string): boolean;
    // capabilityGrantGetAgent returns one agent's effective grant of a
    // capability: the approved row when one exists, else any other row.
    capabilityGrantGetAgent(agentID: string, capability: string): [CapabilityGrant, boolean];
    // capabilityGrantExistsAgent reports whether the agent holds any row for
    // the capability.
    capabilityGrantExistsAgent(agentID: string, capability: string): boolean;
  }
}

// CapabilityGrantUpsertAgent writes or replaces one agent's grant row.
patchClass(() => Store, "capabilityGrantUpsertAgent", function (this: Store,
  id: string,
  agentID: string,
  source: string,
  capability: string,
  params: string,
): void {
  this.db.exec(
    `INSERT INTO capability_grants(id, source, capability, params, agent_id, created_at)
     VALUES(?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET
       source=excluded.source, params=excluded.params, agent_id=excluded.agent_id`,
    id,
    source,
    capability,
    nullIfEmpty(params),
    agentID,
    rfc3339Now(),
  );
});

// CapabilityGrantDeleteAgent removes one agent's rows for a capability;
// source '' means every source. ok=false when there was nothing to remove.
patchClass(() => Store, "capabilityGrantDeleteAgent", function (this: Store,
  agentID: string,
  capability: string,
  source: string,
): boolean {
  let q = `DELETE FROM capability_grants WHERE agent_id = ? AND capability = ?`;
  const args: unknown[] = [agentID, capability];
  if (source !== "") {
    q += ` AND source = ?`;
    args.push(source);
  }
  const res = this.db.exec(q, ...args);
  return res.rowsAffected() > 0;
});

// CapabilityGrantGetAgent returns the effective grant: the operator's approved
// row wins over the daemon's baseline rows.
patchClass(() => Store, "capabilityGrantGetAgent", function (this: Store,
  agentID: string,
  capability: string,
): [CapabilityGrant, boolean] {
  const grants = this.capabilityGrantList() ?? [];
  let baseline: CapabilityGrant | null = null;
  for (const g of grants) {
    if ((g.agent_id ?? "") !== agentID || g.capability !== capability) {
      continue;
    }
    if (g.source === GrantSourceApproved) {
      return [g, true];
    }
    if (baseline === null) {
      baseline = g;
    }
  }
  return baseline !== null ? [baseline, true] : [zeroGrant(), false];
});

// CapabilityGrantExistsAgent reports whether any row exists for the pair.
patchClass(() => Store, "capabilityGrantExistsAgent", function (this: Store,
  agentID: string,
  capability: string,
): boolean {
  const grants = this.capabilityGrantList() ?? [];
  return grants.some((g) => (g.agent_id ?? "") === agentID && g.capability === capability);
});

// zeroGrant is the zero CapabilityGrant returned on a miss.
function zeroGrant(): CapabilityGrant {
  return { id: "", source: "", capability: "", created_at: "" };
}
