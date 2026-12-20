// Ported from internal/memory/taint.go.
//
// Taint marks data written from an untrusted source — by a turn a piped report
// or an event's content started, or one that read such data — so a later turn
// that reads it is held to the same restriction (internal/runtime/taint.go).
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern).
import { Store } from "./db.js";
import { nowText } from "./time.js";
import { patchClass } from "../util/patch.js";

// Taint kinds.
export const TaintFile = "file";
export const TaintMemory = "memory";

declare module "./db.js" {
  interface Store {
    // TaintSet marks key, of kind, as written from an untrusted source.
    taintSet(kind: string, key: string, source: string): void;
    // TaintClear unmarks key: it was rewritten whole by a clean turn, or deleted.
    taintClear(kind: string, key: string): void;
    // Tainted reports whether key, of kind, is marked.
    tainted(kind: string, key: string): boolean;
    // TaintedKeys lists the marked keys of kind (null when none, as a Go nil slice).
    taintedKeys(kind: string): string[] | null;
  }
}

// TaintSet marks key, of kind, as written from an untrusted source.
patchClass(() => Store, "taintSet", function (this: Store, kind: string, key: string, source: string): void {
  this.db.exec(
    `INSERT INTO tainted(kind, key, source, at) VALUES(?,?,?,?)
		ON CONFLICT(kind, key) DO UPDATE SET source=excluded.source, at=excluded.at`,
    kind,
    key,
    source,
    nowText(),
  );
});

// TaintClear unmarks key: it was rewritten whole by a clean turn, or deleted.
patchClass(() => Store, "taintClear", function (this: Store, kind: string, key: string): void {
  this.db.exec(`DELETE FROM tainted WHERE kind = ? AND key = ?`, kind, key);
});

// Tainted reports whether key, of kind, is marked.
patchClass(() => Store, "tainted", function (this: Store, kind: string, key: string): boolean {
  const [n] = this.db.queryRow(`SELECT COUNT(*) FROM tainted WHERE kind = ? AND key = ?`, kind, key).scan() as [
    number,
  ];
  return n > 0;
});

// TaintedKeys lists the marked keys of kind.
patchClass(() => Store, "taintedKeys", function (this: Store, kind: string): string[] | null {
  const rows = this.db.query(`SELECT key FROM tainted WHERE kind = ? ORDER BY key`, kind);
  let out: string[] | null = null;
  while (rows.next()) {
    const [k] = rows.scan() as [string];
    (out ??= []).push(k);
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return out;
});

export const taintedSchema = `CREATE TABLE IF NOT EXISTS tainted (
	kind   TEXT NOT NULL,
	key    TEXT NOT NULL,
	source TEXT NOT NULL DEFAULT '',
	at     TEXT NOT NULL,
	PRIMARY KEY (kind, key)
)`;
