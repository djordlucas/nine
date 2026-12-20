// Ported from internal/memory/backup.go.
import { stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { Store, errorMessage, openReadOnly } from "./db.js";
import { hasTableTx, schemaVersion as currentSchemaVersion, userVersion } from "./migrate.js";
import { patchClass } from "../util/patch.js";

declare module "./db.js" {
  interface Store {
    // BackupTo writes a consistent snapshot of the database to path and returns
    // the absolute path written. The destination must not exist.
    backupTo(path: string): Promise<string>;
  }
}

// BackupTo writes a consistent snapshot of the database to path.
//
// SQLite's `VACUUM INTO` does the work, and the choice matters. The store runs
// in WAL mode, so `nine.db` on its own is not the database: the `-wal` sidecar
// holds committed transactions the main file has not absorbed yet. Copying the
// three files with `cp` while the daemon writes gives a torn set — each file
// read at a different instant — and copying `nine.db` alone silently loses
// whatever is still in the WAL. `VACUUM INTO` instead reads one transaction and
// writes a single fully-formed file with no sidecars, so it is consistent by
// construction and needs no downtime.
//
// The destination must not exist. SQLite refuses to overwrite one; the check
// here only exists to say so in a sentence an operator can act on, and SQLite
// remains the real guard if the file appears in between.
//
// Async because the stat calls are fs I/O (fs/promises); the SQL itself stays
// synchronous on the better-sqlite3 handle.
patchClass(() => Store, "backupTo", async function (this: Store, path: string): Promise<string> {
  if (path === "") {
    throw new Error("a destination path is required");
  }
  let abs: string;
  try {
    abs = resolve(path); // filepath.Abs
  } catch (e) {
    throw new Error(`resolve ${path}: ${errorMessage(e)}`, { cause: e });
  }
  let exists = true;
  try {
    await stat(abs);
  } catch {
    exists = false; // Go: if _, err := os.Stat(abs); err == nil { … } — any error means "not there"
  }
  if (exists) {
    throw new Error(`${abs} already exists; write the snapshot to a new path rather than replacing one`);
  }
  const dir = dirname(abs); // filepath.Dir
  if (dir !== "") {
    try {
      await stat(dir);
    } catch {
      throw new Error(`directory ${dir} does not exist; create it first`);
    }
  }
  // Bound parameter, not string concatenation: the path comes from an
  // operator's command line and has no business being spliced into SQL.
  try {
    this.db.exec("VACUUM INTO ?", abs);
  } catch (e) {
    throw new Error(`snapshot to ${abs}: ${errorMessage(e)}`, { cause: e });
  }
  return abs;
});

// SchemaVersion reports the schema version this binary understands. A database
// recorded at a higher version was written by a newer Nine and is refused on
// open rather than migrated backwards.
export function schemaVersion(): number {
  return currentSchemaVersion();
}

// InspectSnapshot reads the schema version out of the database at path without
// migrating it, so a candidate file can be checked before it is put anywhere.
// Open() would migrate what it finds; this deliberately does not.
export async function inspectSnapshot(path: string): Promise<number> {
  const s = await openReadOnly(path);
  try {
    const v = userVersion(s.db);
    // A file SQLite can open but that carries no schema is not a Nine
    // database — an empty file opens cleanly and reports version 0.
    const ok = hasTableTx(s.db, "kv");
    if (!ok) {
      throw new Error(`${path} is not a nine database (no kv table)`);
    }
    return v;
  } finally {
    try {
      s.close(); // Go: defer s.Close() //nolint:errcheck
    } catch {
      //nolint:errcheck
    }
  }
}
