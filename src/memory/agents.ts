// Ported from internal/memory/agents.go.
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern).
import { ErrNoRows, Store, errorMessage } from "./db.js";
import { nowText } from "./time.js";
import { newID } from "../util/ids.js";
import { ContextModeTrim, ContextModeCompact } from "../protocol/index.js";
import { patchClass } from "../util/patch.js";

// Stored agent definitions (adr/agents-concept.md A5, phase 1): an agent is a
// composable bundle — name, role, skills, self-model, reflection — persisted in
// the daemon's store so the API and CLI can compose and run it. Per-agent
// scoping of the bundle's parts lands in phase 2 (A3); here the definition is
// one row plus a version history (Q14: every change writes a version row).

// Agent statuses: active agents run; a staged agent was imported and awaits
// operator approval (adr/agents-concept.md Q30) — agent_run refuses it.
export const AgentActive = "active";
export const AgentStaged = "staged";

// Agent is one row of the agents table. Skills, SelfModel and Reflection are
// JSON text, '' when unset.
//
// Wire type: property names are the json tag names.
export interface Agent {
  id: string;
  name: string;
  role: string;
  skills: string;
  self_model: string;
  reflection: string;
  context: string; // "" | "trim" | "compact" (adr/context-compaction.md)
  version: number;
  status: string;
  created_at: string;
  updated_at: string;
}

// AgentPatch is an update to an agent definition; nil fields are left unchanged.
// (Internal struct — the API handler maps wire keys onto it by hand — so the
// fields are camelCase and a null/undefined field means "leave unchanged",
// the Go nil pointer.)
export interface AgentPatch {
  name?: string | null;
  role?: string | null;
  skills?: string | null; // JSON array text; set to "[]" to clear
  selfModel?: string | null; // JSON text; set to "" to clear
  reflection?: string | null; // JSON text; set to "" to clear
  context?: string | null; // context mode; "" clears to the daemon default
}

// AgentVersion is one row of agent_versions: the agent's full definition as of
// that version.
//
// Wire type: property names are the json tag names.
export interface AgentVersion {
  agent_id: string;
  version: number;
  definition: string;
  created_at: string;
}

// scanAgent scans one agents row (Go: scanAgent(s interface{ Scan(...any) error }) —
// both Row and Rows have scan()). The object is built in the Go struct's field
// order so JSON.stringify (agentRecordVersion) emits the same key order as
// encoding/json's struct marshaling.
function scanAgent(s: { scan(): unknown[] }): Agent {
  const [id, name, role, skills, selfModel, reflection, context, version, status, createdAt, updatedAt] =
    s.scan() as [string, string, string, string, string, string, string, number, string, string, string];
  return {
    id,
    name,
    role,
    skills,
    self_model: selfModel,
    reflection,
    context,
    version,
    status,
    created_at: createdAt,
    updated_at: updatedAt,
  };
}

const agentCols = `id, name, role, skills, self_model, reflection, context, version, status, created_at, updated_at`;

// goMarshal renders v the way encoding/json.Marshal does: JSON.stringify plus
// the HTML escaping (<, >, & → \u003c etc.) Go applies by default. Those
// characters only occur inside string values in JSON output, so the global
// replace is exact.
function goMarshal(v: unknown): string {
  return JSON.stringify(v)
    .replace(/&/g, "\\u0026")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
}

// validSkillsJSON reports whether s is a JSON array of strings ('' is valid).
// Go unmarshals into []string, which also accepts a top-level null and null
// elements (they decode to the zero string without error), so those are valid
// here too.
function validSkillsJSON(s: string): boolean {
  if (s === "") return true;
  let v: unknown;
  try {
    v = JSON.parse(s);
  } catch {
    return false;
  }
  if (v === null) return true;
  if (!Array.isArray(v)) return false;
  return v.every((x) => x === null || typeof x === "string");
}

// validContext reports whether s is an accepted context mode: empty
// (inherit the daemon default) or one of the protocol constants.
function validContext(s: string): boolean {
  return s === "" || s === ContextModeTrim || s === ContextModeCompact;
}

declare module "./db.js" {
  interface Store {
    // AgentCreate inserts a new active agent at version 1 and records that version.
    agentCreate(name: string, role: string, skills: string, selfModel: string, reflection: string, context: string): Agent;
    // AgentCreateWithStatus is AgentCreate with an explicit status — an imported
    // bundle lands staged (adr/agents-concept.md Q30), operator-created active.
    agentCreateWithStatus(name: string, role: string, skills: string, selfModel: string, reflection: string, context: string, status: string): Agent;
    // AgentGet returns one agent by id.
    agentGet(id: string): [Agent | null, boolean];
    // AgentList returns every agent, oldest first.
    agentList(): Agent[] | null;
    // AgentUpdate applies a patch, bumps the version and records the new version.
    agentUpdate(id: string, p: AgentPatch): [Agent | null, boolean];
    // AgentApprove moves a staged agent to active (Q30 review gate).
    agentApprove(id: string): [Agent | null, boolean];
    // AgentDelete removes an agent and its version history.
    agentDelete(id: string): boolean;
    // AgentVersions returns an agent's version history, oldest first.
    agentVersions(id: string): AgentVersion[] | null;
    // agentRecordVersion appends the agent's current row to agent_versions.
    agentRecordVersion(a: Agent): void;
  }
}

// AgentCreate inserts a new active agent at version 1 and records that version.
patchClass(() => Store, "agentCreate", function (this: Store,
  name: string,
  role: string,
  skills: string,
  selfModel: string,
  reflection: string,
  context: string,
): Agent {
  return this.agentCreateWithStatus(name, role, skills, selfModel, reflection, context, AgentActive);
});

// AgentCreateWithStatus is AgentCreate with an explicit status — an imported
// bundle lands staged (adr/agents-concept.md Q30), operator-created active.
patchClass(() => Store, "agentCreateWithStatus", function (this: Store,
  name: string,
  role: string,
  skills: string,
  selfModel: string,
  reflection: string,
  context: string,
  status: string,
): Agent {
  name = name.trim();
  if (name === "") {
    throw new Error("agent: name is required");
  }
  if (!validSkillsJSON(skills)) {
    throw new Error("agent: skills must be a JSON array of strings");
  }
  if (status !== AgentActive && status !== AgentStaged) {
    throw new Error(`agent: unknown status ${JSON.stringify(status)}`);
  }
  if (!validContext(context)) {
    throw new Error(`agent: unknown context mode ${JSON.stringify(context)}`);
  }
  const id = "agent_" + newID();
  this.db.exec(
    `INSERT INTO agents (id, name, role, skills, self_model, reflection, context, version, status)
		 VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    id,
    name,
    role,
    skills,
    selfModel,
    reflection,
    context,
    status,
  );
  const [a] = this.agentGet(id);
  if (a === null) {
    // Go: fmt.Errorf("agent: read back %s: %w", id, err) with err nil here.
    throw new Error(`agent: read back ${id}: %!w(<nil>)`);
  }
  this.agentRecordVersion(a);
  return a;
});

// AgentGet returns one agent by id.
patchClass(() => Store, "agentGet", function (this: Store, id: string): [Agent | null, boolean] {
  try {
    return [scanAgent(this.db.queryRow(`SELECT ` + agentCols + ` FROM agents WHERE id = ?`, id)), true];
  } catch (e) {
    if (e === ErrNoRows) return [null, false];
    throw e;
  }
});

// AgentList returns every agent, oldest first.
patchClass(() => Store, "agentList", function (this: Store,): Agent[] | null {
  const rows = this.db.query(`SELECT ` + agentCols + ` FROM agents ORDER BY created_at, id`);
  let out: Agent[] | null = null;
  while (rows.next()) {
    (out ??= []).push(scanAgent(rows));
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return out;
});

// AgentUpdate applies a patch, bumps the version and records the new version.
patchClass(() => Store, "agentUpdate", function (this: Store, id: string, p: AgentPatch): [Agent | null, boolean] {
  const sets = ["updated_at = ?"];
  const args: unknown[] = [nowText()];
  if (p.name != null) {
    const name = p.name.trim();
    if (name === "") {
      throw new Error("agent: name is required");
    }
    sets.push("name = ?");
    args.push(name);
  }
  if (p.role != null) {
    sets.push("role = ?");
    args.push(p.role);
  }
  if (p.skills != null) {
    if (!validSkillsJSON(p.skills)) {
      throw new Error("agent: skills must be a JSON array of strings");
    }
    sets.push("skills = ?");
    args.push(p.skills);
  }
  if (p.selfModel != null) {
    sets.push("self_model = ?");
    args.push(p.selfModel);
  }
  if (p.reflection != null) {
    sets.push("reflection = ?");
    args.push(p.reflection);
  }
  if (p.context != null) {
    if (!validContext(p.context)) {
      throw new Error(`agent: unknown context mode ${JSON.stringify(p.context)}`);
    }
    sets.push("context = ?");
    args.push(p.context);
  }
  args.push(id);
  const res = this.db.exec(
    `UPDATE agents SET ` + sets.join(", ") + `, version = version + 1 WHERE id = ?`,
    ...args,
  );
  if (res.rowsAffected() === 0) {
    return [null, false];
  }
  const [a] = this.agentGet(id);
  if (a === null) {
    throw new Error(`agent: read back ${id}: %!w(<nil>)`);
  }
  this.agentRecordVersion(a);
  return [a, true];
});

// AgentApprove moves a staged agent to active (Q30 review gate). It is a no-op
// for an already-active agent and reports false for an unknown id.
patchClass(() => Store, "agentApprove", function (this: Store, id: string): [Agent | null, boolean] {
  const res = this.db.exec(
    `UPDATE agents SET status = ?, updated_at = ? WHERE id = ? AND status = ?`,
    AgentActive,
    nowText(),
    id,
    AgentStaged,
  );
  if (res.rowsAffected() === 0) {
    // Either unknown or already active; report which via the read below.
    const [a] = this.agentGet(id);
    if (a === null) {
      return [null, false];
    }
    if (a.status !== AgentActive) {
      throw new Error(`agent ${JSON.stringify(id)} has status ${JSON.stringify(a.status)}`);
    }
    return [a, true];
  }
  return this.agentGet(id);
});

// AgentDelete removes an agent and its version history.
patchClass(() => Store, "agentDelete", function (this: Store, id: string): boolean {
  this.db.exec(`DELETE FROM agent_versions WHERE agent_id = ?`, id);
  const res = this.db.exec(`DELETE FROM agents WHERE id = ?`, id);
  return res.rowsAffected() > 0;
});

// AgentVersions returns an agent's version history, oldest first.
patchClass(() => Store, "agentVersions", function (this: Store, id: string): AgentVersion[] | null {
  const rows = this.db.query(
    `SELECT agent_id, version, definition, created_at FROM agent_versions WHERE agent_id = ? ORDER BY version`,
    id,
  );
  let out: AgentVersion[] | null = null;
  while (rows.next()) {
    const [agentID, version, definition, createdAt] = rows.scan() as [string, number, string, string];
    (out ??= []).push({ agent_id: agentID, version, definition, created_at: createdAt });
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return out;
});

// agentRecordVersion appends the agent's current row to agent_versions.
patchClass(() => Store, "agentRecordVersion", function (this: Store, a: Agent): void {
  const blob = goMarshal(a);
  this.db.exec(
    `INSERT OR REPLACE INTO agent_versions (agent_id, version, definition) VALUES (?, ?, ?)`,
    a.id,
    a.version,
    blob,
  );
});
