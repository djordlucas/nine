// Ported from internal/memory/tool_versions.go.
//
// Versions of the tools Nine writes (adr/process-sessions.md §9). Every write
// of an existing tool keeps the one it replaces, with the process definition it
// ran under, so a version can be restored by hand, and a process's new version
// that fails is rolled back to the previous one. A restore is itself a write:
// the history only moves forward.
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern). toolVersionsSchema is
// exported because db.ts pulls it in with a dynamic import() (it cannot be a
// static import — this file imports Store from db.ts).
import { ErrNoRows, Store } from "./db.js";
import { nowExpr, nowText } from "./time.js";
import type { GeneratedTool } from "./tools.js";
import { patchClass } from "../util/patch.js";

// MaxToolVersions is how many previous versions a tool keeps.
export const MaxToolVersions = 10;

// ToolVersion is one previous version of a generated tool. Wire type: json tag
// names kept (snake_case), omitempty → optional; the json.RawMessage fields are
// unknown holding the parsed JSON value.
export interface ToolVersion {
  name: string;
  version: number;
  description: string;
  input_schema?: unknown; // omitempty
  source?: string; // omitempty
  capabilities?: unknown; // omitempty
  lockfile?: unknown; // omitempty
  resumable?: boolean; // omitempty
  live?: boolean; // omitempty
  // Process is the process definition the version ran under, as JSON, or
  // empty for a tool that was not a process.
  process?: string; // omitempty
  written_by?: string; // omitempty
  written_at: string;
  // Unproven says the version was replaced while still on probation: it
  // never ran, so a rollback does not restore it.
  unproven?: boolean; // omitempty
}

// zeroToolVersion is the Go ToolVersion{} zero value returned on a miss.
function zeroToolVersion(): ToolVersion {
  return { name: "", version: 0, description: "", written_at: "" };
}

declare module "./db.js" {
  interface Store {
    // GeneratedToolWrite writes t, keeping the version it replaces with
    // prevProcess, that version's process definition. It returns t's version
    // number. t's Probation and WrittenBy are stored with it.
    generatedToolWrite(t: GeneratedTool, prevProcess: string): number;
    // GeneratedToolVersions returns a tool's previous versions, newest first.
    generatedToolVersions(name: string): ToolVersion[];
    // GeneratedToolVersion returns one previous version of a tool.
    generatedToolVersion(name: string, version: number): [ToolVersion, boolean];
    // GeneratedToolProve ends a tool's probation: version has run. 0 matches any
    // version.
    generatedToolProve(name: string, version: number): void;
  }
}

// GeneratedToolWrite writes t, keeping the version it replaces with prevProcess,
// that version's process definition. It returns t's version number. t's
// Probation and WrittenBy are stored with it.
patchClass(() => Store, "generatedToolWrite", function (this: Store,
  t: GeneratedTool,
  prevProcess: string,
): number {
  const schema = orObject(t.input_schema, `{"type":"object","properties":{}}`);
  const caps = orObject(t.capabilities, "{}");
  const lock = orObject(t.lockfile, "{}");
  const tx = this.db.beginWrite();
  try {
    let version = 0;
    let exists = true;
    try {
      [version] = tx.queryRow(`SELECT version FROM tools WHERE name = ?`, t.name).scan() as [number];
    } catch (e) {
      if (e === ErrNoRows) {
        exists = false;
      } else {
        throw e;
      }
    }
    if (!exists) {
      version = 1;
      tx.exec(
        `INSERT INTO tools(name, description, input_schema, source, capabilities, lockfile,
		                   resumable, live, version, probation, written_by, created_at, updated_at)
			 VALUES(?,?,?,?,?,?,?,?,1,?,?,?,?)`,
        t.name,
        t.description,
        schema,
        t.source ?? "", // Go binds the zero string, not NULL
        caps,
        lock,
        t.resumable ?? false, // bindArgs maps bool → 0/1, as the Go driver does
        t.live ?? false,
        t.probation ?? false,
        t.written_by ?? "",
        nowText(),
        nowText(),
      );
    } else {
      tx.exec(
        `INSERT OR REPLACE INTO tool_versions(name, version, description, input_schema, source, capabilities,
		                                      lockfile, resumable, live, process, written_by, written_at, unproven)
			 SELECT name, version, description, input_schema, source, capabilities,
			        lockfile, resumable, live, ?, written_by, updated_at, probation
			   FROM tools WHERE name = ?`,
        prevProcess,
        t.name,
      );
      version++;
      // Usage counters are kept across a rewrite: an improved tool is the
      // same tool as far as eviction is concerned.
      tx.exec(
        `UPDATE tools SET description=?, input_schema=?, source=?, capabilities=?, lockfile=?,
		                  resumable=?, live=?, version=?, probation=?, written_by=?, updated_at=?
		  WHERE name = ?`,
        t.description,
        schema,
        t.source ?? "",
        caps,
        lock,
        t.resumable ?? false,
        t.live ?? false,
        version,
        t.probation ?? false,
        t.written_by ?? "",
        nowText(),
        t.name,
      );
      tx.exec(`DELETE FROM tool_versions WHERE name = ? AND version <= ?`, t.name, version - 1 - MaxToolVersions);
    }
    tx.commit();
    return version;
  } catch (e) {
    tx.rollback(); // a no-op after Commit (Go's deferred tx.Rollback)
    throw e;
  }
});

// GeneratedToolVersions returns a tool's previous versions, newest first.
patchClass(() => Store, "generatedToolVersions", function (this: Store, name: string): ToolVersion[] {
  const rows = this.db.query(
    `SELECT ` + toolVersionColumns + ` FROM tool_versions WHERE name = ? ORDER BY version DESC`,
    name,
  );
  const out: ToolVersion[] = []; // Go: out := []ToolVersion{} — never nil
  try {
    while (rows.next()) {
      out.push(scanToolVersion(rows));
    }
    const err = rows.err();
    if (err) throw err;
  } finally {
    rows.close();
  }
  return out;
});

// GeneratedToolVersion returns one previous version of a tool.
patchClass(() => Store, "generatedToolVersion", function (this: Store, name: string, version: number): [ToolVersion, boolean] {
  try {
    const v = scanToolVersion(
      this.db.queryRow(
        `SELECT ` + toolVersionColumns + ` FROM tool_versions WHERE name = ? AND version = ?`,
        name,
        version,
      ),
    );
    return [v, true];
  } catch (e) {
    if (e === ErrNoRows) return [zeroToolVersion(), false];
    throw e;
  }
});

// GeneratedToolProve ends a tool's probation: version has run. An instance
// still running an older version proves nothing about the current one, so
// version must be current; 0 matches any version.
patchClass(() => Store, "generatedToolProve", function (this: Store, name: string, version: number): void {
  this.db.exec(
    `UPDATE tools SET probation = 0
	                      WHERE name = ? AND probation != 0 AND (? = 0 OR version = ?)`,
    name,
    version,
    version,
  );
});

const toolVersionColumns = `name, version, description, input_schema, source, capabilities,
	lockfile, resumable, live, process, written_by, written_at, unproven`;

// scannable is Go's `interface{ Scan(...any) error }`: both *sql.Row and
// *sql.Rows (after Next) satisfy it.
interface scannable {
  scan(): unknown[];
}

function scanToolVersion(row: scannable): ToolVersion {
  const [name, version, description, schema, source, caps, lock, resumable, live, process, writtenBy, writtenAt, unproven] =
    row.scan() as [
      string,
      number,
      string,
      string,
      string,
      string,
      string,
      number,
      number,
      string,
      string,
      string,
      number,
    ];
  const v: ToolVersion = {
    name,
    version,
    description,
    input_schema: JSON.parse(schema), // json.RawMessage → parsed value
    capabilities: JSON.parse(caps),
    lockfile: JSON.parse(lock),
    written_at: writtenAt,
  };
  // omitempty: assign only when non-empty so a re-marshal matches Go's.
  if (source !== "") v.source = source;
  if (resumable !== 0) v.resumable = true;
  if (live !== 0) v.live = true;
  if (process !== "") v.process = process;
  if (writtenBy !== "") v.written_by = writtenBy;
  if (unproven !== 0) v.unproven = true;
  return v;
}

// orObject is Go's orObject over the parsed-value representation: a nil/empty
// json.RawMessage (undefined here) yields def, anything else is its JSON text.
function orObject(raw: unknown, def: string): string {
  if (raw === undefined || raw === null) return def;
  const s = JSON.stringify(raw);
  return s === "" ? def : s;
}

// toolVersionsSchema is the versions table, for initSchema and its migration.
// Exported (not a const in db.ts) because db.ts loads it with a dynamic import.
export const toolVersionsSchema = `CREATE TABLE IF NOT EXISTS tool_versions (
	name         TEXT NOT NULL,
	version      INTEGER NOT NULL,
	description  TEXT NOT NULL DEFAULT '',
	input_schema TEXT NOT NULL DEFAULT '{}',
	source       TEXT NOT NULL DEFAULT '',
	capabilities TEXT NOT NULL DEFAULT '{}',
	lockfile     TEXT NOT NULL DEFAULT '{}',
	resumable    INTEGER NOT NULL DEFAULT 0,
	live         INTEGER NOT NULL DEFAULT 0,
	process      TEXT NOT NULL DEFAULT '',
	written_by   TEXT NOT NULL DEFAULT '',
	written_at   TEXT NOT NULL DEFAULT ${nowExpr},
	unproven     INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (name, version)
)`;
