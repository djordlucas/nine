// Ported from internal/memory/files.go.
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern).
import { ErrNoRows, Store, errorMessage } from "./db.js";
import { nowText, writeTime } from "./time.js";
import { ftsQuery } from "./fts.js"; // ported from fts.go by another file in this package
import { patchClass } from "../util/patch.js";

// byteLen is the byte length of s in UTF-8 — Go's len(s) on a string, used
// wherever Go counts bytes (the size column).
function byteLen(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

// runeCount is Go's utf8.RuneCountInString: code points, so a surrogate pair
// counts once.
function runeCount(s: string): number {
  return [...s].length;
}

// formatDurationMs renders a millisecond duration the way Go's
// time.Duration.String() does (30000 -> "30s", 90000 -> "1m30s", 200 -> "200ms"),
// for the error text that prints a Go time.Duration with %s.
function formatDurationMs(ms: number): string {
  let d = ms;
  let out = "";
  if (d < 0) {
    out = "-";
    d = -d;
  }
  if (d === 0) return "0s";
  if (d >= 3_600_000) {
    const h = Math.floor(d / 3_600_000);
    const m = Math.floor((d % 3_600_000) / 60_000);
    return `${out}${h}h${m}m${trimSecs((d % 60_000) / 1000)}s`;
  }
  if (d >= 60_000) {
    const m = Math.floor(d / 60_000);
    return `${out}${m}m${trimSecs((d % 60_000) / 1000)}s`;
  }
  if (d >= 1000) return `${out}${trimSecs(d / 1000)}s`;
  return `${out}${d}ms`;
}

// trimSecs formats a fractional second count without trailing zeros, like Go.
function trimSecs(s: number): string {
  if (Number.isInteger(s)) return String(s);
  return s.toFixed(9).replace(/\.?0+$/, "");
}

declare module "./db.js" {
  interface Store {
    // FileStore saves or replaces the file at path with content.
    fileStore(path: string, content: string): void;
    // FileFetch returns (content, true) if found, or ("", false) if not.
    fileFetch(path: string): [string, boolean];
    // FileFetchRange returns a window of the file at path: limit characters
    // starting at character offset. found=false if the path does not exist.
    fileFetchRange(path: string, offset: number, limit: number): [FileSlice, boolean];
    // FileDeleteOlderThan removes files under pathPrefix last stored more than
    // olderThanMs ago, returning how many rows it deleted.
    fileDeleteOlderThan(pathPrefix: string, olderThanMs: number): number;
    // FileDelete removes one stored file.
    fileDelete(path: string): void;
    // FileList returns paths with the given prefix, sorted (null when none).
    // Pass "" for all.
    fileList(prefix: string): string[] | null;
    // FileSearchText runs a full-text search over every stored file and returns
    // up to limit results.
    fileSearchText(query: string, limit: number): FileSearchResult[] | null;
    // FileSearchTextScoped is FileSearchText confined to paths under pathPrefix.
    fileSearchTextScoped(query: string, pathPrefix: string, limit: number): FileSearchResult[] | null;
    // FileListString returns paths joined by newlines (for LLM tool output).
    fileListString(prefix: string): string;
    // FileSearchTextJSON returns FTS results as a JSON string (for LLM tool
    // output), optionally confined to paths under pathPrefix.
    fileSearchTextJSON(query: string, pathPrefix: string, limit: number): string;
  }
}

// FileStore saves or replaces the file at path with content.
//
// NUL bytes are replaced with U+FFFD. SQLite's length() and substr() treat a
// NUL as the end of a TEXT value, so storing one verbatim would silently
// truncate every windowed read past it — FileFetchRange would report a Total
// shorter than the file and a paging loop would terminate early, with no error
// anywhere.
patchClass(() => Store, "fileStore", function (this: Store, path: string, content: string): void {
  content = content.replaceAll("\0", "�");
  this.db.exec(
    `INSERT INTO files(path, content, size, stored_at) VALUES(?,?,?,?)
		 ON CONFLICT(path) DO UPDATE SET content=excluded.content, size=excluded.size, stored_at=excluded.stored_at`,
    path,
    content,
    byteLen(content), // Go: len(content) — bytes, counted after the NUL replacement
    nowText(),
  );
});

// FileFetch returns (content, true) if found, or ("", false) if not.
patchClass(() => Store, "fileFetch", function (this: Store, path: string): [string, boolean] {
  let row: unknown[];
  try {
    row = this.db.queryRow(`SELECT content FROM files WHERE path = ?`, path).scan();
  } catch (e) {
    if (e === ErrNoRows) return ["", false];
    throw e;
  }
  return [row[0] as string, true];
});

// FileSlice is a windowed read of a stored file (adr/tool-output-spill.md).
// Wire type: json tag names kept.
export interface FileSlice {
  content: string;
  offset: number; // character offset the window starts at
  chars: number; // characters actually returned
  total: number; // total characters in the file
}

// FileFetchRange returns a window of the file at path: limit characters
// starting at character offset. It is how an agent reads back a large stored
// file — a spilled tool output, typically — without pulling the whole thing
// into context.
//
// Offsets and lengths are in **characters**, not bytes, so a window can never
// split a multi-byte rune, and the slicing happens in the database so a huge
// file is never materialized in the daemon. A negative offset clamps to 0; a
// non-positive limit means "to the end of the file". An offset past the end
// returns an empty window rather than an error, so a paging loop terminates
// cleanly. Returns found=false if the path does not exist.
patchClass(() => Store, "fileFetchRange", function (this: Store,
  path: string,
  offset: number,
  limit: number,
): [FileSlice, boolean] {
  if (offset < 0) {
    offset = 0;
  }
  // substr(text, start, count) is 1-based and character-oriented; length()
  // on text likewise counts characters.
  let query = `SELECT substr(content, ?, ?), length(content) FROM files WHERE path = ?`;
  let args: unknown[] = [offset + 1, limit, path];
  if (limit <= 0) {
    query = `SELECT substr(content, ?), length(content) FROM files WHERE path = ?`;
    args = [offset + 1, path];
  }
  let row: unknown[];
  try {
    row = this.db.queryRow(query, ...args).scan();
  } catch (e) {
    if (e === ErrNoRows) return [{ content: "", offset: 0, chars: 0, total: 0 }, false];
    throw e;
  }
  const [content, total] = row as [string, number];
  return [
    {
      content,
      offset,
      chars: runeCount(content), // Go: utf8.RuneCountInString(content)
      total,
    },
    true,
  ];
});

// FileDeleteOlderThan removes files under pathPrefix last stored more than
// olderThanMs ago (a Go time.Duration, in milliseconds here), returning how
// many rows it deleted. It is the retention sweep for spilled tool output, which
// is per-session debris: without it the files table grows without bound
// (adr/tool-output-spill.md §5). An empty prefix is rejected — this must never
// be able to clear the whole store.
patchClass(() => Store, "fileDeleteOlderThan", function (this: Store, pathPrefix: string, olderThanMs: number): number {
  if (pathPrefix === "") {
    throw new Error("file delete: a path prefix is required");
  }
  if (olderThanMs <= 0) {
    throw new Error(`file delete: age must be positive, got ${formatDurationMs(olderThanMs)}`);
  }
  const res = this.db.exec(
    `DELETE FROM files WHERE path LIKE ? AND stored_at < ?`,
    pathPrefix + "%",
    writeTime(new Date(Date.now() - olderThanMs)),
  );
  return res.rowsAffected();
});

// FileDelete removes one stored file. Used by the one-time migration that moved
// agent-authored files into the workspace (adr/file-namespaces.md §12); the
// retention sweep uses FileDeleteOlderThan instead, which is bounded by prefix
// and age so it can never clear the table.
patchClass(() => Store, "fileDelete", function (this: Store, path: string): void {
  this.db.exec(`DELETE FROM files WHERE path = ?`, path);
});

// FileList returns paths with the given prefix, sorted. Pass "" for all.
patchClass(() => Store, "fileList", function (this: Store, prefix: string): string[] | null {
  const rows =
    prefix === ""
      ? this.db.query(`SELECT path FROM files ORDER BY path`)
      : this.db.query(`SELECT path FROM files WHERE path LIKE ? ORDER BY path`, prefix + "%");
  // Go returns a nil slice for zero rows, and its callers treat nil and empty
  // as the same "len(paths) == 0" case (e.g. noSearchHitsMessage's
  // path-namespace explanation). A null here would mean "the listing failed",
  // which those callers must not take, so a successful empty listing returns
  // an empty array and null stays reserved for the error path.
  const paths: string[] = [];
  try {
    while (rows.next()) {
      const [p] = rows.scan() as [string];
      paths.push(p);
    }
    const err = rows.err();
    if (err) throw err;
  } finally {
    rows.close();
  }
  return paths;
});

// FileSearchResult is one FTS5 hit. Wire type: json tag names kept.
export interface FileSearchResult {
  path: string;
  snippet: string;
}

// FileSearchText runs a full-text search over every stored file and returns up
// to limit results.
patchClass(() => Store, "fileSearchText", function (this: Store, query: string, limit: number): FileSearchResult[] | null {
  return this.fileSearchTextScoped(query, "", limit);
});

// FileSearchTextScoped is FileSearchText confined to paths under pathPrefix.
// Passing an exact path narrows the search to a single file, which is how an
// agent locates the relevant region of one large spilled output rather than
// searching the whole store (adr/tool-output-spill.md §3). An empty prefix
// searches everything.
patchClass(() => Store, "fileSearchTextScoped", function (this: Store,
  query: string,
  pathPrefix: string,
  limit: number,
): FileSearchResult[] | null {
  if (limit <= 0) {
    limit = 10;
  }
  // ftsQuery guarantees a syntactically valid MATCH expression, or "" when the
  // input has nothing searchable in it — an empty MATCH is itself an error, so
  // that case short-circuits to no results.
  const match = ftsQuery(query);
  if (match === "") {
    return null;
  }
  // The path filter is an optional conjunct rather than a second query so the
  // ranking and snippet extraction stay identical either way.
  //
  // bm25() returns the negation of the usual score, so best-first is plain
  // ascending order — a DESC here would rank the worst matches first.
  let rows;
  try {
    rows = this.db.query(
      `SELECT f.path, snippet(files_fts, 0, '[', ']', '…', 10) AS snippet
		 FROM files_fts
		 JOIN files f ON f.rowid = files_fts.rowid
		 WHERE files_fts MATCH ?
		   AND (? = '' OR f.path LIKE ? || '%')
		 ORDER BY bm25(files_fts)
		 LIMIT ?`,
      match,
      pathPrefix,
      pathPrefix,
      limit,
    );
  } catch (e) {
    throw new Error(`fts query: ${errorMessage(e)}`, { cause: e });
  }
  let results: FileSearchResult[] | null = null; // Go: var results []FileSearchResult — nil when none
  try {
    while (rows.next()) {
      const [path, snippet] = rows.scan() as [string, string];
      (results ??= []).push({ path, snippet });
    }
    const err = rows.err();
    if (err) throw err;
  } finally {
    rows.close();
  }
  return results;
});

// FileListString returns paths joined by newlines (for LLM tool output).
patchClass(() => Store, "fileListString", function (this: Store, prefix: string): string {
  const paths = this.fileList(prefix);
  return (paths ?? []).join("\n");
});

// FileSearchTextJSON returns FTS results as a JSON string (for LLM tool
// output), optionally confined to paths under pathPrefix. A nil result marshals
// to "null", as in Go.
patchClass(() => Store, "fileSearchTextJSON", function (this: Store, query: string, pathPrefix: string, limit: number): string {
  const results = this.fileSearchTextScoped(query, pathPrefix, limit);
  return JSON.stringify(results);
});
