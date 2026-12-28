// Package memory provides a SQLite-backed store for all persistent nine data:
// key-value pairs, files, vectors, conversations, goals, notifications,
// workflows, the plugin registry, and the session event journal.
//
// The database is a single file — nine ships with no database server, so the
// daemon has nothing to wait for and nothing to provision.
//
// Ported from internal/memory/db.go. database/sql's two pools map to two
// better-sqlite3 handles on the same file: the writer handle is read-write
// with the writeDSN pragmas (and _txlock=immediate becomes BEGIN IMMEDIATE in
// beginWrite), the reader handle is opened readonly with the readDSN pragmas.
// better-sqlite3 is synchronous, so exec/query/queryRow here are synchronous
// and throw on error where Go returns error.
//
// Import-cycle note: this file is the base of the package — every sibling
// file imports Store from here to hang its methods on it (see sqldb/browse.ts
// for the pattern), so this file must not statically import those siblings
// back. The two schema constants and the workflow repo class that Open and
// initSchema need from sibling files are therefore pulled in with dynamic
// import() inside open(), which runs after this module has fully evaluated.
import Database from "better-sqlite3";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import { Mutex } from "../util/mutex.js";
import { newService, type Service } from "../workflow/workflow.js";
import { migrate, schemaVersion, schemaExtras, setSchemaExtras, setUserVersion, userVersion } from "./migrate.js";
import type { sqlExec } from "./migrate.js";
import { nowExpr } from "./time.js";
import type { journalHook } from "./journal_state.js";

// ErrNoRows is database/sql's sql.ErrNoRows: queryRow().scan() throws it when
// the query returned no row. Compare with ===, as Go compares with ==.
export const ErrNoRows = new Error("sql: no rows in result set");

// errorMessage renders an unknown thrown value the way %w / %v renders an error.
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

// bindArgs converts statement parameters to what better-sqlite3 accepts: Go's
// database/sql binds a nil as NULL and a bool as 0/1.
function bindArgs(args: unknown[]): (null | number | bigint | string | Uint8Array)[] {
  return args.map((a) => {
    if (a === undefined || a === null) return null;
    if (typeof a === "boolean") return a ? 1 : 0;
    return a as null | number | bigint | string | Uint8Array;
  });
}

// Result is database/sql's sql.Result for the one driver this package uses.
export class Result {
  constructor(
    readonly changes: number,
    readonly lastInsertRowid: number,
  ) {}
  rowsAffected(): number {
    return this.changes;
  }
  lastInsertId(): number {
    return this.lastInsertRowid;
  }
}

// Rows is database/sql's *sql.Rows over a better-sqlite3 statement: next()
// advances, scan() returns the current row's column values in column order
// (Go: rows.Scan(&dest...) — destructure and cast per column), close() and
// err() mirror rows.Close()/rows.Err(). Rows is also iterable over rows.
export class Rows implements Iterable<unknown[]> {
  private readonly cols: string[];
  private it: Iterator<unknown[]> | undefined;
  private cur: unknown[] | null = null;
  private failure: Error | null = null;
  private closed = false;

  constructor(conn: Database.Database, query: string, args: unknown[]) {
    const stmt = conn.prepare(query);
    this.cols = stmt.columns().map((c) => c.name);
    stmt.raw(true);
    this.it = stmt.iterate(...bindArgs(args)) as Iterator<unknown[]>;
  }

  columns(): string[] {
    return this.cols;
  }

  next(): boolean {
    if (this.closed || this.it === undefined) return false;
    try {
      const r = this.it.next();
      if (r.done) {
        this.cur = null;
        return false;
      }
      this.cur = r.value as unknown[];
      return true;
    } catch (e) {
      this.failure = asError(e);
      this.cur = null;
      return false;
    }
  }

  scan(): unknown[] {
    if (this.cur === null) throw new Error("sql: Scan called without calling Next");
    return this.cur;
  }

  close(): void {
    this.closed = true;
    try {
      this.it?.return?.();
    } catch {
      // best-effort: the statement is dropped either way
    }
    this.it = undefined;
  }

  err(): Error | null {
    return this.failure;
  }

  *[Symbol.iterator](): Iterator<unknown[]> {
    while (this.next()) yield this.scan();
  }
}

// Row is database/sql's *sql.Row: scan() returns the single row's column
// values, or throws ErrNoRows when the query matched nothing.
export class Row {
  private readonly vals: unknown[] | null;

  constructor(conn: Database.Database, query: string, args: unknown[]) {
    const stmt = conn.prepare(query);
    stmt.raw(true);
    this.vals = (stmt.get(...bindArgs(args)) as unknown[] | undefined) ?? null;
  }

  scan(): unknown[] {
    if (this.vals === null) throw ErrNoRows;
    return this.vals;
  }
}

// Tx is database/sql's *sql.Tx on the writer connection. Note it does not run
// checkArgs: in Go the guard lives on the db wrapper's methods, not on *sql.Tx.
export class Tx implements sqlExec {
  private done = false;

  constructor(private readonly conn: Database.Database) {}

  exec(query: string, ...args: unknown[]): Result {
    const info = this.conn.prepare(query).run(...bindArgs(args));
    return new Result(Number(info.changes), Number(info.lastInsertRowid));
  }

  query(query: string, ...args: unknown[]): Rows {
    return new Rows(this.conn, query, args);
  }

  queryRow(query: string, ...args: unknown[]): Row {
    return new Row(this.conn, query, args);
  }

  commit(): void {
    this.conn.exec("COMMIT");
    this.done = true;
  }

  // rollback is a no-op once Commit succeeded (Go's deferred tx.Rollback()).
  rollback(): void {
    if (!this.done) {
      this.conn.exec("ROLLBACK");
      this.done = true;
    }
  }
}

// The writeDSN pragmas, each earning its place (Go db.go):
//
//	busy_timeout(5000)   a lock wait rather than an error. In-process
//	                     contention is already zero (the writer pool holds a
//	                     single connection), so this exists for the second
//	                     process: `nine trace` and `nine replay` open the same
//	                     file while the daemon runs, and would far rather wait.
//	journal_mode(WAL)    readers and the writer stop blocking each other.
//	                     Without it the second-process CLI would stall the
//	                     daemon. Persisted in the file header, so it is a no-op
//	                     after the first Open.
//	synchronous(NORMAL)  the correct pairing with WAL: durable across a process
//	                     crash, with only the last commits at risk on power
//	                     loss. FULL fsyncs every commit, and the event sink
//	                     flushes every 100ms — a sustained 10 fsync/s for an
//	                     observability journal is not a trade worth making.
//	foreign_keys(ON)     per-connection, and off by default in SQLite. No
//	                     foreign keys exist yet; this means the first one added
//	                     is actually enforced.
//
// _txlock=immediate makes any future transaction take the write lock up
// front. A deferred transaction that reads and then writes can fail with
// SQLITE_BUSY_SNAPSHOT, which busy_timeout does not retry — it is an
// unrecoverable snapshot conflict, not a lock wait. Taking the lock
// immediately turns that into a plain, retriable wait. better-sqlite3 has no
// DSN txlock, so beginWrite() issues BEGIN IMMEDIATE explicitly.
//
// The readDSN opens the read-only pool. It deliberately omits journal_mode:
// setting it writes the file header, which a read-only connection cannot do.
// The writer has already persisted WAL mode.

// db routes each statement to the handle that can serve it. SQLite serializes
// writes, so every write goes through the single writer handle — the wait
// becomes a fair queue in database/sql rather than a busy_timeout spin inside
// the driver — while readers get the read-only handle and run against the WAL
// snapshot.
//
// The routing key is the statement text, not the Go method: `UPDATE … RETURNING`
// arrives through Query but is a write. Anything that is not a plain SELECT is
// treated as a write, so a statement form nobody anticipated routes
// conservatively rather than failing against a read-only connection.
//
// (This replaces the placeholder-rewriting wrapper the Postgres version needed.
// `?` is SQLite's native placeholder, so every query string in the package —
// all of which were already written with `?` — passes through untouched.)
export class db implements sqlExec {
  w: Database.Database; // writer: one connection, read-write
  r: Database.Database | undefined; // reader: readonly

  constructor(w: Database.Database, r?: Database.Database) {
    this.w = w;
    this.r = r;
  }

  pool(query: string): Database.Database {
    if (isRead(query)) {
      if (!this.r) throw new Error("memory: reader pool is not open yet");
      return this.r;
    }
    return this.w;
  }

  exec(query: string, ...args: unknown[]): Result {
    checkArgs(args);
    const info = this.pool(query).prepare(query).run(...bindArgs(args));
    return new Result(Number(info.changes), Number(info.lastInsertRowid));
  }

  query(query: string, ...args: unknown[]): Rows {
    checkArgs(args);
    return new Rows(this.pool(query), query, args);
  }

  queryRow(query: string, ...args: unknown[]): Row {
    checkArgs(args);
    return new Row(this.pool(query), query, args);
  }

  // beginWrite starts a transaction on the writer handle, so a caller gets the
  // writer (a transaction on the read-only handle would fail confusingly) and
  // _txlock=immediate's safe locking semantics for free. The schema migration
  // runner uses it to apply each step and its user_version bump atomically.
  beginWrite(): Tx {
    this.w.exec("BEGIN IMMEDIATE"); // _txlock=immediate
    return new Tx(this.w);
  }
}

// isRead reports whether query can be served by a read-only connection.
export function isRead(query: string): boolean {
  const q = query.replace(/^[ \t\r\n(]+/, "");
  return q.length >= 6 && q.slice(0, 6).toLowerCase() === "select";
}

// checkArgs throws if any argument is a Date.
//
// Timestamps are stored as fixed-width RFC3339 UTC microseconds (see
// timeLayout). The SQLite driver binds a time.Time using time.Time.String() by
// default — "2026-08-04 12:34:56.789 +0000 UTC" — whose 11th byte is a space
// where every stored value has a 'T'. Since SQLite compares TEXT bytewise, such
// a value is *less than every stored timestamp*: a predicate like
// `stored_at < ?` becomes permanently false and a retention sweep silently
// deletes nothing, forever, with no error anywhere.
//
// A panic is the right severity. It can only fire on a code path someone just
// wrote, it fires on that path's first test run, and the alternative is a bug
// that is invisible in production. Callers pass writeTime(t).
export function checkArgs(args: unknown[]): void {
  for (let i = 0; i < args.length; i++) {
    if (args[i] instanceof Date) {
      throw new Error(
        `memory: argument ${i} is a time.Time; pass writeTime(t) ` +
          "so it compares correctly against stored timestamps",
      );
    }
  }
}

// Store wraps the database and exposes typed methods for every domain.
//
// The Go struct's methods are spread over the package's files; each sibling
// file augments this class via `declare module "./db.js" { interface Store … }`
// and installs its methods on Store.prototype.
export class Store {
  readonly db: db;
  // dbPath is the Go field `path` ("" for in-memory), renamed because the
  // accessor Path() ports to a path() method, which cannot share the name.
  // It is the file the store was opened from, used by the backup/export copy
  // paths (adr/agents-concept.md Q33).
  readonly dbPath: string;
  readonly workflows: Service;
  // queueMu serializes read-modify-write operations on the queued-messages
  // array. Each QueueMessage/MarkConsumed/MarkAllConsumed call reads the
  // queue, modifies it in memory, and writes it back; without a lock,
  // concurrent calls (one per connection — a client sends each queued
  // message on its own connection) race and the last writer wins,
  // silently dropping earlier messages.
  readonly queueMu = new Mutex();
  // journalHook is called after each journal write (OnJournal).
  journalHook: journalHook | null = null;

  constructor(d: db, dbPath: string, workflows: Service) {
    this.db = d;
    this.dbPath = dbPath;
    this.workflows = workflows;
  }

  // close closes both handles. PRAGMA optimize runs first: SQLite recommends it
  // before closing a long-lived connection so the query planner's statistics
  // survive the restart. It is best-effort — a failure there must not mask a
  // shutdown.
  close(): void {
    try {
      this.db.w.exec("PRAGMA optimize"); // best-effort
    } catch {
      //nolint:errcheck
    }
    let rerr: Error | null = null;
    try {
      this.db.r?.close();
    } catch (e) {
      rerr = asError(e);
    }
    let werr: Error | null = null;
    try {
      this.db.w.close();
    } catch (e) {
      werr = asError(e);
    }
    if (werr) throw werr;
    if (rerr) throw rerr;
  }
}

// open opens the SQLite database at path, creating the file and its parent
// directory if absent, applies the schema, and returns a ready-to-use Store.
// An unusable database is a startup error rather than a degraded mode — it
// holds primary state.
export async function open(p: string): Promise<Store> {
  const dir = dirname(p);
  if (dir !== "") {
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
    } catch (e) {
      throw new Error(`create database directory: ${errorMessage(e)}`);
    }
  }

  let w: Database.Database;
  try {
    w = new Database(p);
    // The writeDSN pragma list, in the same order. One connection, held for
    // the process lifetime: a better-sqlite3 handle is exactly one connection,
    // which is what SetMaxOpenConns(1) pinned in Go. Pragmas are
    // per-connection, so churning connections would re-run them for nothing,
    // and a second write connection could only ever contend with the first.
    w.pragma("busy_timeout = 5000");
    w.pragma("journal_mode = WAL");
    w.pragma("synchronous = NORMAL");
    w.pragma("foreign_keys = ON");
    w.prepare("SELECT 1").get(); // Ping
  } catch (e) {
    throw new Error(`open ${p}: ${errorMessage(e)}`);
  }

  const d = new db(w); // the reader handle opens only after initSchema
  // toolVersionsSchema (tool_versions.ts), taintedSchema (taint.ts) and
  // sqlWorkflowRepo (workflows.ts) live in sibling files that import Store
  // from this one, so they are loaded dynamically here rather than
  // statically (a static import would be a cycle that reaches Store before
  // this module's class is initialized).
  const [{ toolVersionsSchema }, { taintedSchema }] = await Promise.all([
    import("./tool_versions.js"),
    import("./taint.js"),
  ]);
  setSchemaExtras({ toolVersionsSchema, taintedSchema });
  try {
    initSchema(d);
  } catch (e) {
    try {
      w.close();
    } catch {
      //nolint:errcheck
    }
    throw new Error(`init schema: ${errorMessage(e)}`);
  }

  // Readers open only after the writer has created the file and the schema:
  // mode=ro cannot create anything.
  let r: Database.Database;
  try {
    r = new Database(p, { readonly: true });
    // The readDSN pragma list: busy_timeout and foreign_keys only — no
    // journal_mode (it writes the file header, which a readonly connection
    // cannot do).
    r.pragma("busy_timeout = 5000");
    r.pragma("foreign_keys = ON");
  } catch (e) {
    try {
      w.close();
    } catch {
      //nolint:errcheck
    }
    throw asError(e);
  }
  d.r = r;

  const { sqlWorkflowRepo } = await import("./workflows.js");
  return new Store(d, p, newService(new sqlWorkflowRepo(d)));
}

// openDB is an alias for open (the Go name is memory.Open).
export const openDB = open;

// openReadOnly opens an existing database for reading only. It is what
// `nine trace` and `nine replay` use: those run in a second process while the
// daemon holds the same file, and under WAL a read-only connection takes a
// snapshot without ever blocking — or being blocked by — the daemon's writer.
//
// It skips initSchema entirely, so a stale CLI binary can never run DDL against
// a running daemon's database. Both handles point at the same read-only one,
// so a write routed here fails with "attempt to write a readonly database",
// which is the correct answer.
export async function openReadOnly(p: string): Promise<Store> {
  let r: Database.Database;
  try {
    r = new Database(p, { readonly: true });
    r.pragma("busy_timeout = 5000");
    r.pragma("foreign_keys = ON");
    r.prepare("SELECT 1").get(); // Ping
  } catch (e) {
    throw new Error(`open ${p} for reading: ${errorMessage(e)} (has the daemon run at least once?)`);
  }
  const d = new db(r, r);
  const { sqlWorkflowRepo } = await import("./workflows.js");
  return new Store(d, "", newService(new sqlWorkflowRepo(d)));
}

// openReadOnlyDB is an alias for openReadOnly.
export const openReadOnlyDB = openReadOnly;

// initSchema creates the current shape and runs the numbered migration steps
// for a database in the field (migrate.ts).
export function initSchema(d: db): void {
  // Read the version before any DDL runs, so a database SQLite just created
  // (user_version 0, no tables) is distinguishable from one in the field.
  const before = userVersion(d);
  const fresh = before === 0 && !hasTable(d, "conversations");

  const extras = schemaExtras();
  const stmts: string[] = [
    `CREATE TABLE IF NOT EXISTS kv (
			key        TEXT PRIMARY KEY,
			value      TEXT NOT NULL,
			updated_at TEXT NOT NULL DEFAULT ${nowExpr}
		)`,
    `CREATE TABLE IF NOT EXISTS files (
			path       TEXT PRIMARY KEY,
			content    TEXT NOT NULL,
			size       INTEGER NOT NULL,
			stored_at  TEXT NOT NULL DEFAULT ${nowExpr}
		)`,
    // files_fts indexes `files` in place: content='files' means the index
    // holds only postings, never a second copy of the text, which matters
    // because a spilled tool output can be megabytes. snippet() reads the
    // text back out of `files` by rowid, so a contentless index is not an
    // option either.
    //
    // `porter` is the parity choice for the Postgres 'english' configuration
    // this replaces: without a stemmer, a search for "databases" would stop
    // matching a file that says "database".
    `CREATE VIRTUAL TABLE IF NOT EXISTS files_fts USING fts5(
			content,
			content='files',
			content_rowid='rowid',
			tokenize='porter unicode61 remove_diacritics 2'
		)`,
    // These three triggers are the entire index-sync mechanism. Keeping them
    // in SQL rather than in FileStore/FileDeleteOlderThan means the bulk
    // retention DELETE — which never goes near any FTS-aware Go code — stays
    // consistent for free.
    //
    // The 'delete' command row is how an external-content FTS5 table is told
    // to retract postings: it must be handed the *old* text, because the
    // index cannot reconstruct it.
    `CREATE TRIGGER IF NOT EXISTS files_fts_ai AFTER INSERT ON files BEGIN
			INSERT INTO files_fts(rowid, content) VALUES (new.rowid, new.content);
		END`,
    `CREATE TRIGGER IF NOT EXISTS files_fts_ad AFTER DELETE ON files BEGIN
			INSERT INTO files_fts(files_fts, rowid, content) VALUES('delete', old.rowid, old.content);
		END`,
    `CREATE TRIGGER IF NOT EXISTS files_fts_au AFTER UPDATE ON files BEGIN
			INSERT INTO files_fts(files_fts, rowid, content) VALUES('delete', old.rowid, old.content);
			INSERT INTO files_fts(rowid, content)            VALUES (new.rowid, new.content);
		END`,
    // The workspace index (workspace_index.go). Derived state over the
    // operator's directory: a file Nine never wrote — a bind mount that
    // arrived full, a git pull, a dropped file — is searchable because the
    // scan found it, not because a tool recorded it.
    `CREATE TABLE IF NOT EXISTS workspace_files (
			path         TEXT PRIMARY KEY,
			size         INTEGER NOT NULL,
			mtime_ms     INTEGER NOT NULL,
			indexed      INTEGER NOT NULL DEFAULT 0,
			reason       TEXT NOT NULL DEFAULT '',
			first_seen   TEXT NOT NULL,
			last_changed TEXT NOT NULL
		)`,
    `CREATE INDEX IF NOT EXISTS workspace_files_changed ON workspace_files(last_changed)`,
    // Contentless, unlike files_fts: the text's home is the operator's disk,
    // and an external-content table here would put a second copy of every
    // indexed file in this database. contentless_delete lets a changed file
    // retract its postings without the old text, which nothing keeps.
    `CREATE VIRTUAL TABLE IF NOT EXISTS workspace_fts USING fts5(
			content,
			content='',
			contentless_delete=1,
			tokenize='porter unicode61 remove_diacritics 2'
		)`,
    // vectors.embedding holds packed little-endian float32 (see encodeVector).
    // Similarity is computed in Go: the Postgres version's index on
    // (namespace, dim) was a plain btree, never an ANN index, so ranking was
    // already a filtered sequential scan — that index is what makes the scan
    // selective, and it carries over unchanged.
    `CREATE TABLE IF NOT EXISTS vectors (
			id         TEXT PRIMARY KEY,
			namespace  TEXT NOT NULL,
			key        TEXT NOT NULL,
			embedding  BLOB NOT NULL,
			dim        INTEGER NOT NULL,
			stored_at  TEXT NOT NULL DEFAULT ${nowExpr}
		)`,
    `CREATE INDEX IF NOT EXISTS vectors_ns_dim_idx ON vectors (namespace, dim)`,
    `CREATE TABLE IF NOT EXISTS conversations (
			id           TEXT PRIMARY KEY,
			history      TEXT NOT NULL DEFAULT '[]',
			scratchpad   TEXT NOT NULL DEFAULT '[]',
			queued_messages TEXT NOT NULL DEFAULT '[]',
			status       TEXT NOT NULL DEFAULT 'active',
			agent_id     TEXT NOT NULL DEFAULT '',
			created_at  TEXT NOT NULL DEFAULT ${nowExpr},
			updated_at  TEXT NOT NULL DEFAULT ${nowExpr}
		)`,
    `CREATE TABLE IF NOT EXISTS goals (
			id          TEXT PRIMARY KEY,
			description TEXT NOT NULL,
			status      TEXT NOT NULL DEFAULT 'active',
			parent_id   TEXT,
			parent_type TEXT,
			created_at  TEXT NOT NULL DEFAULT ${nowExpr},
			updated_at  TEXT NOT NULL DEFAULT ${nowExpr}
		)`,
    `CREATE TABLE IF NOT EXISTS notifications (
			id                TEXT PRIMARY KEY,
			conversation_id   TEXT,
			message           TEXT NOT NULL,
			requires_approval INTEGER NOT NULL DEFAULT 0,
			delivered         INTEGER NOT NULL DEFAULT 0,
			created_at        TEXT NOT NULL DEFAULT ${nowExpr}
		)`,
    `CREATE TABLE IF NOT EXISTS user_notifications (
			id         TEXT PRIMARY KEY,
			agent_id   TEXT NOT NULL DEFAULT '',
			message    TEXT NOT NULL,
			seen       INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL DEFAULT ${nowExpr}
		)`,
    `CREATE TABLE IF NOT EXISTS skills (
			name        TEXT PRIMARY KEY,
			description TEXT NOT NULL DEFAULT '',
			tags        TEXT NOT NULL DEFAULT '[]',
			content     TEXT NOT NULL DEFAULT '',
			source      TEXT NOT NULL DEFAULT 'agent',
			updated_at  TEXT NOT NULL DEFAULT ${nowExpr}
		)`,
    // Generated sandboxed tools (the removed toolvm (adr/modular_nine.md 9.10)): code the
    // agent wrote, as store state. `capabilities` is the tool's DECLARATION,
    // never a grant — grants live in nine.toml and are the operator's.
    // `source` is the BUNDLED js (external npm deps inlined at write time,
    // §4.4); `lockfile` is the exact third-party code that bundle carries.
    `CREATE TABLE IF NOT EXISTS tools (
			name           TEXT PRIMARY KEY,
			description    TEXT NOT NULL DEFAULT '',
			input_schema   TEXT NOT NULL DEFAULT '{}',
			source         TEXT NOT NULL DEFAULT '',
			capabilities   TEXT NOT NULL DEFAULT '{}',
			lockfile       TEXT NOT NULL DEFAULT '{}',
			resumable      INTEGER NOT NULL DEFAULT 0,
			live           INTEGER NOT NULL DEFAULT 0,
			created_at     TEXT NOT NULL DEFAULT ${nowExpr},
			updated_at     TEXT NOT NULL DEFAULT ${nowExpr},
			last_called_at TEXT NOT NULL DEFAULT '',
			call_count     INTEGER NOT NULL DEFAULT 0,
			version        INTEGER NOT NULL DEFAULT 1,
			probation      INTEGER NOT NULL DEFAULT 0,
			written_by     TEXT NOT NULL DEFAULT ''
		)`,
    extras.toolVersionsSchema,
    extras.taintedSchema,
    // tool_state is a sandboxed tool's durable state — dormant since the toolvm
    // removal (adr/modular_nine.md 9.10): the host-owned store that let a tool remember across calls
    // without anything surviving the wasm instance. Deliberately NOT the `kv`
    // table — that one is Nine's own namespace, and admitting tool writes to it
    // would make every prefix Nine reads its bookkeeping from agent-writable.
    //
    // scope_key is '' for a tool-scoped grant and the owning conversation id for
    // a conversation-scoped one, so one table serves both without the caller
    // having to know which it got. size is the value's byte length, kept so the
    // per-scope total can be summed without reading every value back.
    `CREATE TABLE IF NOT EXISTS tool_state (
			tool       TEXT NOT NULL,
			scope_key  TEXT NOT NULL DEFAULT '',
			key        TEXT NOT NULL,
			value      TEXT NOT NULL DEFAULT '',
			size       INTEGER NOT NULL DEFAULT 0,
			updated_at TEXT NOT NULL DEFAULT ${nowExpr},
			expires_at TEXT NOT NULL DEFAULT '',
			PRIMARY KEY (tool, scope_key, key)
		)`,
    // The sweeper asks for expired rows across every tool at once, so the index
    // is on expires_at alone. '' (never expires) is the common value and sorts
    // below every timestamp, so the range scan skips it.
    `CREATE INDEX IF NOT EXISTS tool_state_expiry ON tool_state (expires_at)`,
    `CREATE TABLE IF NOT EXISTS workflows (
			id         TEXT PRIMARY KEY,
			name       TEXT NOT NULL,
			status     TEXT NOT NULL DEFAULT 'active',
			agent_id   TEXT NOT NULL DEFAULT '',
			steps      TEXT NOT NULL DEFAULT '[]',
			created_at TEXT NOT NULL DEFAULT ${nowExpr},
			updated_at TEXT NOT NULL DEFAULT ${nowExpr}
		)`,
    `CREATE TABLE IF NOT EXISTS human_requests (
			id          TEXT PRIMARY KEY,
			agent_id    TEXT NOT NULL,
			question    TEXT NOT NULL,
			options     TEXT,
			status      TEXT NOT NULL DEFAULT 'pending',
			answer      TEXT,
			created_at  TEXT NOT NULL,
			answered_at TEXT,
			expires_at  TEXT NOT NULL
		)`,
    `CREATE TABLE IF NOT EXISTS interactive_sessions (
			id TEXT PRIMARY KEY
		)`,
    // capability_requests: the agent asking an operator to widen the generated
    // tier's ceiling (the removed toolvm (adr/modular_nine.md 9.10)). A request is a
    // conversation with an outcome and is never itself a grant — approving one
    // writes a capability_grants row, which is the state that confers.
    //
    // Daemon-private. The agent reaches this table only through
    // capability_request, which inserts a pending row and can do nothing else.
    `CREATE TABLE IF NOT EXISTS capability_requests (
			id         TEXT PRIMARY KEY,
			agent_id   TEXT NOT NULL,
			tool_name  TEXT NOT NULL DEFAULT '',
			capability TEXT NOT NULL,
			params     TEXT,
			reason     TEXT NOT NULL DEFAULT '',
			status     TEXT NOT NULL DEFAULT 'pending',
			created_at TEXT NOT NULL DEFAULT ${nowExpr},
			decided_at TEXT
		)`,
    `CREATE INDEX IF NOT EXISTS capability_requests_status ON capability_requests(status, created_at)`,
    // capability_grants: what the generated tier's ceiling actually is.
    //
    // `source` is the whole design. `config` and `default` rows are derived —
    // deleted and rewritten from nine.toml and from the workspace on every boot,
    // so the file stays authoritative for what it declares and a grant it stops
    // declaring stops applying. `approved` rows are durable and survive that
    // reconciliation, because an operator conferred them through a decision
    // rather than a file. The effective ceiling is the union.
    //
    // This is the doctrine standing_tools states for its own split:
    // configuration owns the definition, the runtime owns the state.
    `CREATE TABLE IF NOT EXISTS capability_grants (
			id         TEXT PRIMARY KEY,
			source     TEXT NOT NULL,
			capability TEXT NOT NULL,
			params     TEXT,
			request_id TEXT,
			agent_id   TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL DEFAULT ${nowExpr}
		)`,
    `CREATE INDEX IF NOT EXISTS capability_grants_source ON capability_grants(source)`,
    // session_events: append-only execution journal (adr/event-log.md §6).
    //
    // AUTOINCREMENT is required, not stylistic. A plain INTEGER PRIMARY KEY
    // is a rowid alias, and SQLite assigns max(rowid)+1 — so it *reuses*
    // values after a delete. SessionEventsScrub deletes aggressively and can
    // remove the row holding the maximum seq. Meanwhile event_cursors stores
    // absolute seq values durably and SessionEventsAfter filters `seq > ?`.
    // Without AUTOINCREMENT: scrub removes seq 1000, a subscriber's persisted
    // cursor is 1000, the next append is assigned 1000 again, `seq > 1000` is
    // false, and that event is never delivered to that subscriber — silently,
    // forever. AUTOINCREMENT keeps a high-water mark in sqlite_sequence and
    // guarantees strictly increasing, never-reused values, which is the
    // contract the cursor protocol was written against.
    `CREATE TABLE IF NOT EXISTS session_events (
			seq            INTEGER PRIMARY KEY AUTOINCREMENT,
			agent_id       TEXT NOT NULL,
			turn           INTEGER NOT NULL,
			span_id        TEXT NOT NULL,
			parent_span_id TEXT,
			type           TEXT NOT NULL,
			ts             TEXT NOT NULL DEFAULT ${nowExpr},
			payload        TEXT NOT NULL DEFAULT '{}'
		)`,
    `CREATE INDEX IF NOT EXISTS session_events_agent ON session_events (agent_id, seq)`,
    `CREATE INDEX IF NOT EXISTS session_events_type ON session_events (type)`,
    // event_cursors: each journal subscriber's durable position, so a
    // subscriber resumes from where it left off after a restart
    // (adr/reactive-events.md §3).
    `CREATE TABLE IF NOT EXISTS event_cursors (
			subscriber_id TEXT PRIMARY KEY,
			seq           INTEGER NOT NULL DEFAULT 0
		)`,
    // related_sessions: a derived index maintained by the related-session
    // subscriber (adr/reactive-events.md §4) — a link from a session to a
    // topically-similar prior session, surfaced on later turns (pull, not push).
    `CREATE TABLE IF NOT EXISTS related_sessions (
			agent_id         TEXT NOT NULL,
			related_agent_id TEXT NOT NULL,
			score            REAL NOT NULL,
			updated_at       TEXT NOT NULL DEFAULT ${nowExpr},
			PRIMARY KEY (agent_id, related_agent_id)
		)`,
    // jobs: the daemon-side registry of long-running work, across both
    // backends (docs/plugin-capabilities.md §5, adr/durable-and-long-running-tools.md).
    // The model sees `handle` and never the backend's own id.
    //
    // `backend` decides what the sweeper does with a row, and the two are not
    // symmetrical: for a plugin it POLLS work the plugin is already doing, at
    // (plugin, backend_ref); for a tool it IS the executor, making the next
    // call itself and handing back the cursor the tool last returned. That is
    // why `cursor` and `calls` live here — a tool job's entire live state is
    // this row, which is what lets it resume after a restart where a plugin
    // job can only be marked lost.
    //
    // A large result goes to the file store (spill_path), not the row.
    `CREATE TABLE IF NOT EXISTS jobs (
			handle        TEXT PRIMARY KEY,
			backend       TEXT NOT NULL DEFAULT 'plugin',
			plugin        TEXT NOT NULL DEFAULT '',
			tool          TEXT NOT NULL,
			backend_ref   TEXT NOT NULL DEFAULT '',
			owner_id      TEXT NOT NULL DEFAULT '',
			state         TEXT NOT NULL DEFAULT 'running',
			ack           TEXT NOT NULL DEFAULT '',
			args          TEXT NOT NULL DEFAULT '',
			progress      TEXT NOT NULL DEFAULT '',
			output        TEXT NOT NULL DEFAULT '',
			spill_path    TEXT NOT NULL DEFAULT '',
			error         TEXT NOT NULL DEFAULT '',
			cursor        TEXT NOT NULL DEFAULT '',
			calls         INTEGER NOT NULL DEFAULT 0,
			next_at       TEXT NOT NULL DEFAULT '',
			created_at    TEXT NOT NULL DEFAULT ${nowExpr},
			updated_at    TEXT NOT NULL DEFAULT ${nowExpr},
			finished_at   TEXT
		)`,
    // standing_tools: resumable tools the daemon runs indefinitely on their own
    // cadence (adr/standing-tools.md). A second *run mode* for the same tool a
    // job runs, not a second kind of tool — same sandbox, same envelope, same
    // driver.
    //
    // Deliberately not a row in `jobs`. A job is owned by a conversation,
    // terminates, and its states are done/failed/cancelled; a standing run is
    // owned by the operator, never terminates, and is reconciled from config by
    // a stable id rather than allocated a handle. Sharing the table would mean
    // an `is_standing` flag contradicting half the columns around it.
    //
    // A CYCLE is one pass: calls run until the tool returns a result instead of
    // asking to continue, at which point `cursor` resets and the trigger decides
    // when the next cycle starts. So there are two cadences — the trigger between
    // cycles, and after_ms within one.
    `CREATE TABLE IF NOT EXISTS processes (
			id            TEXT PRIMARY KEY,
			tool          TEXT NOT NULL,
			args          TEXT NOT NULL DEFAULT '{}',
			interval_secs INTEGER NOT NULL DEFAULT 0,
			schedule      TEXT NOT NULL DEFAULT '',
			state         TEXT NOT NULL DEFAULT 'running',
			cursor        TEXT NOT NULL DEFAULT '',
			calls         INTEGER NOT NULL DEFAULT 0,
			cycles        INTEGER NOT NULL DEFAULT 0,
			failures      INTEGER NOT NULL DEFAULT 0,
			last_error    TEXT NOT NULL DEFAULT '',
			last_call_at  TEXT NOT NULL DEFAULT '',
			next_at       TEXT NOT NULL DEFAULT '',
			generated     INTEGER NOT NULL DEFAULT 0,
			report_to     TEXT NOT NULL DEFAULT '',
			mode          TEXT NOT NULL DEFAULT 'slice',
			session_id    TEXT NOT NULL DEFAULT '',
			owner         INTEGER NOT NULL DEFAULT 1,
			role          TEXT NOT NULL DEFAULT '',
			delegates     INTEGER NOT NULL DEFAULT 0,
			goal_id       TEXT NOT NULL DEFAULT '',
			stopped_by    TEXT NOT NULL DEFAULT '',
			stopped_at    TEXT NOT NULL DEFAULT '',
			budget_turns  INTEGER NOT NULL DEFAULT 0,
			budget_tokens INTEGER NOT NULL DEFAULT 0,
			usage_turns   INTEGER NOT NULL DEFAULT 0,
			usage_tokens  INTEGER NOT NULL DEFAULT 0,
			usage_since   TEXT NOT NULL DEFAULT '',
			declared      INTEGER NOT NULL DEFAULT 0,
			on_events     TEXT NOT NULL DEFAULT '',
			event_filter  TEXT NOT NULL DEFAULT '',
			event_content INTEGER NOT NULL DEFAULT 0,
			created_at    TEXT NOT NULL DEFAULT ${nowExpr},
			updated_at    TEXT NOT NULL DEFAULT ${nowExpr}
		)`,
    `CREATE INDEX IF NOT EXISTS processes_state ON processes (state)`,
    `CREATE INDEX IF NOT EXISTS jobs_owner ON jobs (owner_id)`,
    `CREATE INDEX IF NOT EXISTS jobs_state ON jobs (state)`,
    `CREATE TABLE IF NOT EXISTS board_tasks (
			id          TEXT PRIMARY KEY,
			title       TEXT NOT NULL,
			spec        TEXT NOT NULL DEFAULT '',
			posted_by   TEXT NOT NULL DEFAULT '',
			claimed_by  TEXT NOT NULL DEFAULT '',
			status      TEXT NOT NULL DEFAULT 'queued',
			result      TEXT NOT NULL DEFAULT '',
			source      TEXT NOT NULL DEFAULT 'post',
			role        TEXT NOT NULL DEFAULT '',
			priority    INTEGER NOT NULL DEFAULT 0,
			depth       INTEGER NOT NULL DEFAULT 0,
			created_at  TEXT NOT NULL DEFAULT ${nowExpr},
			claimed_at  TEXT NOT NULL DEFAULT '',
			finished_at TEXT NOT NULL DEFAULT '',
			updated_at  TEXT NOT NULL DEFAULT ${nowExpr}
		)`,
    `CREATE INDEX IF NOT EXISTS board_tasks_status ON board_tasks (status)`,
    `CREATE INDEX IF NOT EXISTS board_tasks_poster ON board_tasks (posted_by)`,
    `CREATE INDEX IF NOT EXISTS board_tasks_prio ON board_tasks (status, priority DESC)`,
    `CREATE TABLE IF NOT EXISTS agents (
			id         TEXT PRIMARY KEY,
			name       TEXT NOT NULL,
			role       TEXT NOT NULL DEFAULT '',
			skills     TEXT NOT NULL DEFAULT '',
			self_model TEXT NOT NULL DEFAULT '',
			reflection TEXT NOT NULL DEFAULT '',
			context    TEXT NOT NULL DEFAULT '',
			version    INTEGER NOT NULL DEFAULT 1,
			status     TEXT NOT NULL DEFAULT 'active',
			created_at TEXT NOT NULL DEFAULT ${nowExpr},
			updated_at TEXT NOT NULL DEFAULT ${nowExpr}
		)`,
    `CREATE INDEX IF NOT EXISTS agents_name ON agents (name)`,
    `CREATE TABLE IF NOT EXISTS agent_versions (
			agent_id   TEXT NOT NULL,
			version    INTEGER NOT NULL,
			definition TEXT NOT NULL,
			created_at TEXT NOT NULL DEFAULT ${nowExpr},
			PRIMARY KEY (agent_id, version)
		)`,
    // session_index is the registry-side map from a session (conversation)
    // to the agent whose database holds its rows (adr/agents-concept.md
    // A4/Q31): the roster and fan-out reads resolve through it.
    // loop_blobs are this agent's loop runtimes (adr/agent-db-consolidation.md
    // §2): content-addressed wasm modules with their provenance, capability
    // declarations and the host ABI they were built against. The blob travels
    // with the database, so it travels with an export.
    `CREATE TABLE IF NOT EXISTS loop_blobs (
			sha256      TEXT PRIMARY KEY,
			size        INTEGER NOT NULL,
			format      TEXT NOT NULL DEFAULT 'wasip1',
			host_abi    INTEGER NOT NULL DEFAULT 1,
			capabilities TEXT NOT NULL DEFAULT '[]',
			source      TEXT NOT NULL DEFAULT 'operator',
			author      TEXT NOT NULL DEFAULT '',
			origin_hash TEXT NOT NULL DEFAULT '',
			toolchain   TEXT NOT NULL DEFAULT '',
			created_at  TEXT NOT NULL DEFAULT ${nowExpr},
			blob        BLOB NOT NULL
		)`,
    // loop_sources are the JS sources a loop was authored from
    // (adr/agent-db-consolidation.md §2): the loop language is JavaScript
    // against a host-interface SDK, compiled with the one Javy toolchain —
    // never client-side code execution, never an agent-run compiler. The
    // source is agent state: the Builder edits it the way it edits a skill.
    `CREATE TABLE IF NOT EXISTS loop_sources (
			sha256      TEXT PRIMARY KEY,
			source      TEXT NOT NULL,
			capabilities TEXT NOT NULL DEFAULT '[]',
			toolchain   TEXT NOT NULL DEFAULT '',
			created_at  TEXT NOT NULL DEFAULT ${nowExpr}
		)`,
    // loop_current points at the agent's active loop and its adoption state
    // (§2): a new or adopted loop runs under probation first, and a failed
    // probation rolls the agent back to rollback_to.
    `CREATE TABLE IF NOT EXISTS loop_current (
			id          INTEGER PRIMARY KEY CHECK (id = 1),
			sha256      TEXT NOT NULL,
			status      TEXT NOT NULL DEFAULT 'probation',
			rollback_to TEXT NOT NULL DEFAULT '',
			updated_at  TEXT NOT NULL DEFAULT ${nowExpr}
		)`,
    `CREATE TABLE IF NOT EXISTS session_index (
			id         TEXT PRIMARY KEY,
			agent_id   TEXT NOT NULL DEFAULT '',
			status     TEXT NOT NULL DEFAULT 'active',
			created_at TEXT NOT NULL DEFAULT ${nowExpr},
			updated_at TEXT NOT NULL DEFAULT ${nowExpr}
		)`,
    `CREATE INDEX IF NOT EXISTS session_index_agent ON session_index (agent_id)`,
    // worker_tokens backs scoped, short-lived bearer tokens for API access
    // (adr/agent-processes.md Q5): only the sha256 of the token is stored.
    `CREATE TABLE IF NOT EXISTS worker_tokens (
			token_hash TEXT PRIMARY KEY,
			agent_id   TEXT NOT NULL DEFAULT '',
			role       TEXT NOT NULL DEFAULT '',
			expires_at INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL DEFAULT ${nowExpr}
		)`,
    `CREATE INDEX IF NOT EXISTS worker_tokens_agent ON worker_tokens (agent_id)`,
  ];
  for (const s of stmts) {
    try {
      d.exec(s);
    } catch (e) {
      throw new Error(`create schema: ${errorMessage(e)}`);
    }
  }

  // CREATE TABLE IF NOT EXISTS above handles new tables and indexes and nothing
  // else. Everything it cannot express — a column added to an existing table, a
  // backfill, an FTS rebuild after a tokenizer change — is a numbered step in
  // migrate.ts, applied here.
  //
  // A fresh database is stamped at the current version without running any
  // step: the statements above already built the current shape, and a step that
  // renames or rewrites a column would fail against it.
  if (fresh) {
    setUserVersion(d, schemaVersion());
    return;
  }
  migrate(d, before);
}

// hasTable reports whether a user table of this name exists. Used only to tell a
// database SQLite has just created from one that predates version stamping;
// both report user_version 0.
//
// It goes to d.w directly rather than through d.queryRow. This runs inside
// initSchema, which open calls *before* it opens the reader handle — so d.r is
// still unset, and the pool router would refuse to send anything starting with
// SELECT there.
export function hasTable(d: db, name: string): boolean {
  const row = d.w.prepare(`SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) as
    | { "count(*)": number | bigint }
    | undefined;
  return row !== undefined && Number(row["count(*)"]) > 0;
}
