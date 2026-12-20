// Ported from internal/memory/workspace_index.go.
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern). better-sqlite3 is
// synchronous, so these are synchronous and throw on error where Go returns
// error.
import { ErrNoRows, Store, errorMessage } from "./db.js";
import { patchClass } from "../util/patch.js";
import { nowText, parseStoredTime, writeTime } from "./time.js";
import { ftsQuery } from "./fts.js";
import "./kv.js"; // installs get/set, called by workspaceScanTime/setWorkspaceScanTime

// The workspace index makes files searchable that Nine did not write: a bind
// mount that arrived full, a `git pull`, a file an operator dropped in. It is
// derived state — delete it and the next scan rebuilds it — which is why it may
// live outside the "single database gateway" reasoning that governs primary
// state (invariant I3): the workspace is already primary state on disk, and
// this is a cache over it.
//
// The FTS table is **contentless**. `files_fts` is external-content over
// `files`, which is right there because the store *is* the text's home. Doing
// that here would put a second copy of every indexed file inside nine.db,
// doubling the disk a repository costs. Postings only; snippets are read back
// from the file itself, so they also reflect the file as it is now rather than
// as it was indexed.
//
// Deleting postings without the original text needs contentless_delete=1
// (SQLite 3.43+); the bundled SQLite is 3.53.

// WorkspaceFile is one indexed path. Wire type: the json tag names; reason is
// omitted when empty (omitempty).
export interface WorkspaceFile {
  path: string;
  size: number;
  indexed: boolean;
  reason?: string; // why it is not indexed
  first_seen: string;
  last_changed: string;
}

// WorkspaceHit is one search result. Wire type: the json tag names. Snippet is
// always "" from WorkspaceSearch (a contentless table has no text to snippet
// from); the caller reads the region out of the file.
export interface WorkspaceHit {
  path: string;
  snippet: string;
}

declare module "./db.js" {
  interface Store {
    // WorkspaceIndexUpsert records a file's metadata and, when content is
    // non-null, its searchable text. A null content means "known but not
    // indexed" — an oversized file, a binary, an unreadable one.
    workspaceIndexUpsert(path: string, size: number, mtimeMS: number, content: string | null, reason: string): void;
    // WorkspaceIndexDelete drops a path that no longer exists on disk.
    workspaceIndexDelete(path: string): void;
    // WorkspaceIndexState returns the size and mtime recorded for a path, so a
    // scan can skip a file that has not changed. found=false means the path is new.
    workspaceIndexState(path: string): [size: number, mtimeMS: number, found: boolean];
    // WorkspaceIndexPaths lists every indexed path under a prefix, for a scan
    // to find the rows whose files have disappeared (null when none).
    workspaceIndexPaths(prefix: string): string[] | null;
    // WorkspaceList lists indexed files, optionally under a path prefix,
    // matching a glob, or changed since a timestamp (null when none).
    workspaceList(prefix: string, pattern: string, changedSince: string, limit: number): WorkspaceFile[] | null;
    // WorkspaceSearch runs a full-text search over the indexed workspace,
    // ranked by bm25 and confined to pathPrefix when one is given. Returns
    // null when the query has nothing searchable in it.
    workspaceSearch(query: string, pathPrefix: string, limit: number): WorkspaceHit[] | null;
    // WorkspaceSkipped counts files under a prefix that are known but not indexed.
    workspaceSkipped(prefix: string): number;
    // WorkspaceIndexedCount reports how many files carry postings.
    workspaceIndexedCount(): number;
    // WorkspaceListJSON is WorkspaceList ready to hand to a tool boundary.
    workspaceListJSON(prefix: string, pattern: string, changedSince: string, limit: number): string;
    // WorkspaceScanTime records when a full scan last completed. The second
    // return is false when no scan has completed (or the stored value does not
    // parse); the Date is then the zero time (an Invalid Date).
    workspaceScanTime(): [t: Date, found: boolean];
    // SetWorkspaceScanTime stamps the completion of a full scan.
    setWorkspaceScanTime(t: Date): void;
    // WorkspaceIndexReset drops the whole index.
    workspaceIndexReset(): void;
  }
}

// WorkspaceIndexUpsert records a file's metadata and, when content is non-null,
// its searchable text. A null content means "known but not indexed" — an
// oversized file, a binary, an unreadable one — which still lists, with the
// reason, because a file missing from a listing reads as a file that is not
// there.
patchClass(() => Store, "workspaceIndexUpsert", function (
  this: Store,
  path: string,
  size: number,
  mtimeMS: number,
  content: string | null,
  reason: string,
): void {
  const tx = this.db.beginWrite();
  try {
    let rowid = 0;
    let isNew = false;
    try {
      [rowid] = tx.queryRow(`SELECT rowid FROM workspace_files WHERE path = ?`, path).scan() as [number];
    } catch (e) {
      if (e !== ErrNoRows) throw e;
      isNew = true; // sql.ErrNoRows
    }
    if (isNew) {
      const res = tx.exec(
        `INSERT INTO workspace_files(path, size, mtime_ms, indexed, reason, first_seen, last_changed)
			 VALUES(?,?,?,?,?,?,?)`,
        path,
        size,
        mtimeMS,
        content !== null, // bool binds as 0/1
        reason,
        nowText(),
        nowText(),
      );
      rowid = res.lastInsertId();
    } else {
      tx.exec(
        `UPDATE workspace_files SET size=?, mtime_ms=?, indexed=?, reason=?, last_changed=? WHERE rowid=?`,
        size,
        mtimeMS,
        content !== null,
        reason,
        nowText(),
        rowid,
      );
      // Retract the old postings before writing new ones; a contentless table
      // cannot reconstruct them from the text it never kept.
      tx.exec(`DELETE FROM workspace_fts WHERE rowid = ?`, rowid);
    }

    if (content !== null) {
      tx.exec(`INSERT INTO workspace_fts(rowid, content) VALUES(?,?)`, rowid, content);
    }
    tx.commit();
  } catch (e) {
    tx.rollback(); // no-op once Commit succeeded (Go's deferred tx.Rollback())
    throw e;
  }
})

// WorkspaceIndexDelete drops a path that no longer exists on disk.
patchClass(() => Store, "workspaceIndexDelete", function (this: Store, path: string): void {
  const tx = this.db.beginWrite();
  try {
    let rowid: number | null = null;
    try {
      [rowid] = tx.queryRow(`SELECT rowid FROM workspace_files WHERE path = ?`, path).scan() as [number];
    } catch (e) {
      if (e !== ErrNoRows) throw e;
      // sql.ErrNoRows: nothing to drop; the transaction commits empty, which
      // is observably the same as Go's early return nil + deferred Rollback.
    }
    if (rowid !== null) {
      tx.exec(`DELETE FROM workspace_fts WHERE rowid = ?`, rowid);
      tx.exec(`DELETE FROM workspace_files WHERE rowid = ?`, rowid);
    }
    tx.commit();
  } catch (e) {
    tx.rollback(); // no-op once Commit succeeded
    throw e;
  }
})

// WorkspaceIndexState returns the size and mtime recorded for a path, so a scan
// can skip a file that has not changed. found=false means the path is new.
patchClass(() => Store, "workspaceIndexState", function (this: Store, path: string): [number, number, boolean] {
  try {
    const [size, mtimeMS] = this.db.queryRow(`SELECT size, mtime_ms FROM workspace_files WHERE path = ?`, path).scan() as [
      number,
      number,
    ];
    return [size, mtimeMS, true];
  } catch (e) {
    if (e === ErrNoRows) return [0, 0, false];
    throw e;
  }
})

// WorkspaceIndexPaths lists every indexed path under a prefix, for a scan to
// find the rows whose files have disappeared.
patchClass(() => Store, "workspaceIndexPaths", function (this: Store, prefix: string): string[] | null {
  const rows = this.db.query(
    `SELECT path FROM workspace_files WHERE ? = '' OR path LIKE ? || '%' ORDER BY path`,
    prefix,
    prefix,
  );
  let out: string[] | null = null;
  while (rows.next()) {
    const [p] = rows.scan() as [string];
    (out ??= []).push(p);
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return out;
})

// WorkspaceList lists indexed files, optionally under a path prefix, matching a
// glob, or changed since a timestamp.
//
// The glob is matched in SQL with LIKE after translating `*` and `?`, so a
// pattern never pulls the whole index into memory to filter it.
patchClass(() => Store, "workspaceList", function (
  this: Store,
  prefix: string,
  pattern: string,
  changedSince: string,
  limit: number,
): WorkspaceFile[] | null {
  if (limit <= 0) {
    limit = 200;
  }
  let q = `SELECT path, size, indexed, reason, first_seen, last_changed FROM workspace_files WHERE 1=1`;
  const args: unknown[] = [];
  if (prefix !== "") {
    q += ` AND path LIKE ? || '%'`;
    args.push(prefix);
  }
  if (pattern !== "") {
    // ESCAPE makes a literal % or _ in a filename safe to match. String.raw
    // keeps the single backslash byte-identical to the Go raw string.
    q += String.raw` AND path LIKE ? ESCAPE '\'`;
    args.push(globToLike(pattern));
  }
  if (changedSince !== "") {
    q += ` AND last_changed >= ?`;
    args.push(changedSince);
  }
  q += ` ORDER BY path LIMIT ?`;
  args.push(limit);

  const rows = this.db.query(q, ...args);
  let out: WorkspaceFile[] | null = null;
  while (rows.next()) {
    const [path, size, indexed, reason, firstSeen, lastChanged] = rows.scan() as [string, number, number, string, string, string];
    // Property order and the omitempty on reason mirror the Go struct's json
    // marshaling: path, size, indexed, reason, first_seen, last_changed.
    const f: WorkspaceFile = {
      path,
      size,
      indexed: indexed !== 0, // INTEGER 0/1 → bool, as database/sql scans it
      ...(reason !== "" ? { reason } : {}),
      first_seen: firstSeen,
      last_changed: lastChanged,
    };
    (out ??= []).push(f);
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return out;
})

// globToLike translates a shell-style glob into a LIKE pattern. `*` matches any
// run of characters including `/`, so `*_test.go` finds a test file at any
// depth — which is what someone asking for "the test files" means.
function globToLike(pattern: string): string {
  let b = "";
  for (const r of pattern) {
    switch (r) {
      case "*":
        b += "%";
        break;
      case "?":
        b += "_";
        break;
      case "%":
      case "_":
      case "\\":
        b += "\\" + r;
        break;
      default:
        b += r;
    }
  }
  return b;
}

// WorkspaceSearch runs a full-text search over the indexed workspace, ranked by
// bm25 and confined to pathPrefix when one is given.
//
// Snippets are not produced by FTS5 here: a contentless table has no text to
// snippet from. The caller reads the region out of the file, which is also what
// keeps a snippet honest when the file changed after it was indexed.
patchClass(() => Store, "workspaceSearch", function (this: Store, query: string, pathPrefix: string, limit: number): WorkspaceHit[] | null {
  if (limit <= 0) {
    limit = 10;
  }
  const match = ftsQuery(query);
  if (match === "") {
    return null;
  }
  const rows = this.db.query(
    `SELECT w.path
		 FROM workspace_fts
		 JOIN workspace_files w ON w.rowid = workspace_fts.rowid
		 WHERE workspace_fts MATCH ?
		   AND (? = '' OR w.path LIKE ? || '%')
		 ORDER BY bm25(workspace_fts)
		 LIMIT ?`,
    match,
    pathPrefix,
    pathPrefix,
    limit,
  );
  let out: WorkspaceHit[] | null = null;
  while (rows.next()) {
    const [path] = rows.scan() as [string];
    (out ??= []).push({ path, snippet: "" });
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return out;
})

// WorkspaceSkipped counts files under a prefix that are known but not indexed,
// so a search can say how much it could not look at. A search that reports
// "no matches" when it never read half the tree teaches the agent the text is
// not there.
patchClass(() => Store, "workspaceSkipped", function (this: Store, prefix: string): number {
  const [n] = this.db
    .queryRow(
      `SELECT COUNT(*) FROM workspace_files WHERE indexed = 0 AND (? = '' OR path LIKE ? || '%')`,
      prefix,
      prefix,
    )
    .scan() as [number | bigint];
  return Number(n);
})

// WorkspaceIndexedCount reports how many files carry postings, for the scan's
// own logging and for `nine` diagnostics.
patchClass(() => Store, "workspaceIndexedCount", function (this: Store): number {
  const [n] = this.db.queryRow(`SELECT COUNT(*) FROM workspace_files WHERE indexed = 1`).scan() as [number | bigint];
  return Number(n);
})

// WorkspaceListJSON is WorkspaceList ready to hand to a tool boundary.
patchClass(() => Store, "workspaceListJSON", function (
  this: Store,
  prefix: string,
  pattern: string,
  changedSince: string,
  limit: number,
): string {
  const files = this.workspaceList(prefix, pattern, changedSince, limit);
  if (files === null || files.length === 0) {
    return `{"files":[]}`;
  }
  return JSON.stringify({ files });
})

// WorkspaceScanTime records when a full scan last completed, so a search issued
// before the first one can say so rather than reporting an empty index as an
// empty workspace.
patchClass(() => Store, "workspaceScanTime", function (this: Store): [Date, boolean] {
  // get throws on a database error, where Go returns it as err.
  const [v, found] = this.get(workspaceScanKey);
  if (!found) {
    return [new Date(NaN), false]; // Go's time.Time{} zero value
  }
  // time.Parse(timeLayout, v); a parse failure means a hand-edited row, and
  // parseStoredTime reports that as an Invalid Date — Go returns zero, false, nil.
  const t = parseStoredTime(v);
  if (Number.isNaN(t.getTime())) {
    return [new Date(NaN), false];
  }
  return [t, true];
})

// SetWorkspaceScanTime stamps the completion of a full scan.
patchClass(() => Store, "setWorkspaceScanTime", function (this: Store, t: Date): void {
  this.set(workspaceScanKey, writeTime(t));
})

// workspaceScanKey is daemon-private bookkeeping in the KV table. It shares the
// `self/` protection prefix so memory_delete cannot remove it.
const workspaceScanKey = "self/workspace/last_scan";

// WorkspaceIndexReset drops the whole index. Used when the workspace root
// changes underneath the daemon, where every recorded path describes a
// directory that is no longer the workspace.
patchClass(() => Store, "workspaceIndexReset", function (this: Store): void {
  try {
    this.db.exec(`DELETE FROM workspace_fts`);
  } catch (e) {
    throw new Error(`clear workspace fts: ${errorMessage(e)}`);
  }
  try {
    this.db.exec(`DELETE FROM workspace_files`);
  } catch (e) {
    throw new Error(`clear workspace index: ${errorMessage(e)}`);
  }
})
