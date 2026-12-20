// Ported from internal/memory/tools.go.
//
// A generated tool is store state, exactly like a goal, a workflow, or an agent
// skill: listable, readable, exportable, deletable, and journalled
// (the removed sandboxed tier (adr/modular_nine.md 9.10)§2). It does not drift the binary — the property that
// docs/ and the binary match its version is untouched — which is precisely why
// runtime tool *generation* is permitted where runtime plugin generation is not.
//
// The row holds the code and the tool's *declaration*. It deliberately does not
// hold a grant: capabilities come from `[tools.agent.capabilities]` in nine.toml
// at load time, written by the operator. The agent writes this table; it never
// writes the grant. Those are never the same actor.
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern).
import { ErrNoRows, Store } from "./db.js";
import { nowText } from "./time.js";
import { patchClass } from "../util/patch.js";

// GeneratedTool is one row of the tools table. Wire type: the json tag names
// are kept (snake_case), omitempty → optional. The json.RawMessage fields are
// unknown here, holding the parsed JSON value (JSON.stringify re-embeds it raw,
// same as Go).
export interface GeneratedTool {
  name: string;
  description: string;
  input_schema?: unknown; // omitempty
  source?: string; // omitempty
  // Capabilities is the tool's declaration, stored as the JSON the agent
  // supplied. Checked against the operator's ceiling at load, and re-checked
  // on every reload — so narrowing the ceiling retroactively disables a tool
  // that no longer fits under it rather than leaving it running.
  capabilities?: unknown; // omitempty
  // Lockfile is the exact external npm code the bundled Source carries: name,
  // version, integrity, and requester per package (the removed sandboxed tier (adr/modular_nine.md 9.10)§4.4).
  // "{}" for a tool with no external dependencies, which is the common case.
  lockfile?: unknown; // omitempty
  // Resumable asks for the long-running lifecycle: the tool may end a call with
  // a `continue` envelope and be run as a job. Refused at load unless the
  // operator set [tools.agent] allow_long_running.
  resumable?: boolean; // omitempty
  // Live marks a process program (adr/process-sessions.md §9): Nine starts
  // it and it runs until stopped, never called as a tool.
  live?: boolean; // omitempty
  created_at?: string; // omitempty
  updated_at?: string; // omitempty
  // LastCalledAt drives LRU eviction (the removed sandboxed tier (adr/modular_nine.md 9.10)§9.2). Empty
  // until the tool is first called.
  last_called_at?: string; // omitempty
  call_count: number;
  // Version counts the writes: 1 for the first, one more for each rewrite.
  version: number;
  // Probation is set when a process's program was rewritten and has not yet
  // run: failing now rolls it back (adr/process-sessions.md §9).
  probation?: boolean; // omitempty
  // WrittenBy is the session whose turn wrote this version.
  written_by?: string; // omitempty
}

// zeroTool is the Go GeneratedTool{} zero value returned on a miss.
function zeroTool(): GeneratedTool {
  return { name: "", description: "", call_count: 0, version: 0 };
}

// scanToolRow turns one scanned tools row into a GeneratedTool. The optional
// fields are assigned only when non-empty so a JSON.stringify of the result
// reproduces Go's omitempty exactly (a "" source is omitted, not "source":"").
// SQLite INTEGER booleans scan as numbers here; Go's sql.Scan converts 0/1.
function scanToolRow(vals: unknown[]): GeneratedTool {
  const [
    name,
    description,
    schema,
    source,
    caps,
    lock,
    resumable,
    live,
    createdAt,
    updatedAt,
    last,
    callCount,
    version,
    probation,
    writtenBy,
  ] = vals as [
    string,
    string,
    string,
    string,
    string,
    string,
    number,
    number,
    string,
    string,
    string | null, // sql.NullString
    number,
    number,
    number,
    string,
  ];
  const t: GeneratedTool = {
    name,
    description,
    input_schema: JSON.parse(schema), // json.RawMessage → parsed value
    capabilities: JSON.parse(caps),
    lockfile: JSON.parse(lock),
    call_count: callCount,
    version,
  };
  if (source !== "") t.source = source;
  if (resumable !== 0) t.resumable = true;
  if (live !== 0) t.live = true;
  if (createdAt !== "") t.created_at = createdAt;
  if (updatedAt !== "") t.updated_at = updatedAt;
  const lastCalled = last ?? ""; // sql.NullString.String
  if (lastCalled !== "") t.last_called_at = lastCalled;
  if (probation !== 0) t.probation = true;
  if (writtenBy !== "") t.written_by = writtenBy;
  return t;
}

declare module "./db.js" {
  interface Store {
    // GeneratedToolUpsert inserts or replaces a tool by name, keeping the version
    // it replaces (GeneratedToolWrite).
    generatedToolUpsert(t: GeneratedTool): void;
    // GeneratedToolGet returns (tool, true) if found, or (zero, false).
    generatedToolGet(name: string): [GeneratedTool, boolean];
    // GeneratedToolList returns every generated tool, source included, oldest use
    // first — the order eviction walks.
    generatedToolList(): GeneratedTool[];
    // GeneratedToolTouch records a call, for LRU eviction and for `nine tools show`.
    generatedToolTouch(name: string): void;
    // GeneratedToolDelete removes a tool by name.
    generatedToolDelete(name: string): void;
    // GeneratedToolCount returns how many generated tools exist.
    generatedToolCount(): number;
    // GeneratedToolEvictOldest deletes tools beyond max, least-recently-called
    // first, and returns the names it removed (null when none).
    generatedToolEvictOldest(max: number): string[] | null;
  }
}

// Replacing rather than duplicating is what keeps the catalog from filling with
// near-identical variants as the agent iterates (§9.2). The usage counters are
// deliberately preserved across a rewrite: a tool the agent improved is the same
// tool as far as eviction is concerned, and resetting its history would make the
// most actively maintained tools the most likely to be evicted.
patchClass(() => Store, "generatedToolUpsert", function (this: Store, t: GeneratedTool): void {
  this.generatedToolWrite(t, "");
});

// GeneratedToolGet returns (tool, true) if found, or (zero, false).
patchClass(() => Store, "generatedToolGet", function (this: Store, name: string): [GeneratedTool, boolean] {
  let row: unknown[];
  try {
    row = this.db
      .queryRow(
        `SELECT name, description, input_schema, source, capabilities, lockfile,
		        resumable, live, created_at, updated_at, last_called_at, call_count,
		        version, probation, written_by
		   FROM tools WHERE name = ?`,
        name,
      )
      .scan();
  } catch (e) {
    if (e === ErrNoRows) return [zeroTool(), false];
    throw e;
  }
  return [scanToolRow(row), true];
});

// GeneratedToolList returns every generated tool, source included, oldest use
// first — the order eviction walks.
patchClass(() => Store, "generatedToolList", function (this: Store,): GeneratedTool[] {
  const rows = this.db.query(
    `SELECT name, description, input_schema, source, capabilities, lockfile,
		        resumable, live, created_at, updated_at, last_called_at, call_count,
		        version, probation, written_by
		   FROM tools
		  ORDER BY COALESCE(NULLIF(last_called_at, ''), created_at) ASC, name ASC`,
  );
  const out: GeneratedTool[] = []; // Go: out := []GeneratedTool{} — never nil
  try {
    while (rows.next()) {
      out.push(scanToolRow(rows.scan()));
    }
    const err = rows.err();
    if (err) throw err;
  } finally {
    rows.close();
  }
  return out;
});

// GeneratedToolTouch records a call, for LRU eviction and for `nine tools show`.
// Best-effort by design: a bookkeeping failure must not fail the tool call the
// model is waiting on.
patchClass(() => Store, "generatedToolTouch", function (this: Store, name: string): void {
  this.db.exec(`UPDATE tools SET last_called_at = ?, call_count = call_count + 1 WHERE name = ?`, nowText(), name);
});

// GeneratedToolDelete removes a tool by name.
patchClass(() => Store, "generatedToolDelete", function (this: Store, name: string): void {
  this.db.exec(`DELETE FROM tool_versions WHERE name = ?`, name);
  this.db.exec(`DELETE FROM tools WHERE name = ?`, name);
});

// GeneratedToolCount returns how many generated tools exist.
patchClass(() => Store, "generatedToolCount", function (this: Store,): number {
  const [n] = this.db.queryRow(`SELECT COUNT(*) FROM tools`).scan() as [number];
  return n;
});

// GeneratedToolEvictOldest deletes tools beyond max, least-recently-called
// first, and returns the names it removed.
//
// The cap exists because an agent that can write tools will write tools, and
// every one competes for the context budget in selectTools. A catalog of 200
// half-redundant generated tools degrades the ranking for the *built-in* tools
// too — the agent poisons its own tool selection and gets worse at everything
// (the removed sandboxed tier (adr/modular_nine.md 9.10)§9.2). Eviction is on last-called-at, so a tool that
// earns its place keeps it. A tool a process runs is never evicted: a process
// is never called as a tool, so its last call says nothing, and evicting its
// program would leave the process failing on every trigger.
patchClass(() => Store, "generatedToolEvictOldest", function (this: Store, max: number): string[] | null {
  if (max <= 0) {
    return null;
  }
  const rows = this.db.query(
    `SELECT name FROM tools
		  WHERE name NOT IN (SELECT tool FROM processes)
		  ORDER BY COALESCE(NULLIF(last_called_at, ''), created_at) ASC, name ASC
		  LIMIT MAX(0, (SELECT COUNT(*) FROM tools) - ?)`,
    max,
  );
  let evict: string[] | null = null; // Go: var evict []string — nil when none
  try {
    while (rows.next()) {
      const [n] = rows.scan() as [string];
      (evict ??= []).push(n);
    }
    const err = rows.err();
    if (err) throw err;
  } finally {
    rows.close();
  }

  for (const n of evict ?? []) {
    this.generatedToolDelete(n);
  }
  return evict;
});
