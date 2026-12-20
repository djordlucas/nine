// Package sqldb is the database: one SQLite file per instance, beside the store
// and never inside it, that Nine's processes write through `nine:sql` and its
// conversations read through `sql_query` (adr/process-sessions.md §8). Every
// statement runs under an authorizer policy (policy.ts); writes are summarized,
// kind and table, for the journal.
import Database from "better-sqlite3";

import { Mutex } from "../util/mutex.js";
import { AuthState, analyzeScript, authorize, splitStatements, type Action, type Authorizer } from "./authorizer.js";
import { SQLITE_DROP_TABLE, SQLITE_DROP_VTABLE, readPolicy, writePolicy, type Write } from "./policy.js";

// Defaults for [processes] database quotas.
export const DefaultMaxMB = 100;
// Go's DefaultTimeout = 5 * time.Second; durations are milliseconds here.
export const DefaultTimeoutMs = 5000;
// MaxRows bounds what one query returns.
export const MaxRows = 1000;
// pageSize is SQLite's default page size, which max_page_count counts in.
const pageSize = 4096;

// Options are the database's quotas. Absent or non-positive means the default,
// as a zero Go value did.
export interface Options {
  maxMB?: number;
  timeoutMs?: number;
}

// Result is a query's columns and rows.
export class Result {
  columns: string[] = [];
  rows: unknown[][] = [];
  truncated?: boolean;
}

// ExecResult is what a write did.
export class ExecResult {
  changes = 0;
  last_insert_rowid = 0;
  // Writes is json:"-" in Go: the journal summary never crosses the wire.
  writes: Write[] = [];

  toJSON(): { changes: number; last_insert_rowid: number } {
    return { changes: this.changes, last_insert_rowid: this.last_insert_rowid };
  }
}

// ReadOnlyError is a write refused by the read policy: the statement is
// allowed, only not as a read. browse's run() tells it from a real refusal by
// its type. (Unexported in Go; exported here only so browse.ts can test it.)
export class ReadOnlyError extends Error {}

// DB is the database.
export class DB {
  private readonly db: Database.Database;
  private readonly opts: { maxMB: number; timeoutMs: number };
  private readonly mu = new Mutex(); // one statement at a time: the authorizer is per connection
  private readonly maxRows: number;

  constructor(db: Database.Database, opts: { maxMB: number; timeoutMs: number }, maxRows: number) {
    this.db = db;
    this.opts = opts;
    this.maxRows = maxRows;
  }

  // close closes the database.
  async close(): Promise<void> {
    this.db.close();
  }

  // query runs a read-only statement: sql_query's policy.
  async query(signal: AbortSignal | undefined, q: string, ...args: unknown[]): Promise<Result> {
    return this.runStatement(signal, readPolicy, q, args, null, () => this.scanScript(q, args, this.maxRows));
  }

  // exec runs statements under a program's policy: reads, writes and DDL on
  // Nine's tables.
  async exec(signal: AbortSignal | undefined, q: string, ...args: unknown[]): Promise<ExecResult> {
    const writes: Write[] = [];
    const out = new ExecResult();
    try {
      await this.runStatement(signal, writePolicy, q, args, writes, () => {
        // A script runs every statement; the result is the last one's, as
        // modernc's exec loop leaves it.
        let changes = 0;
        let lastInsertRowid = 0;
        for (const stmt of splitStatements(q)) {
          const r = this.db.prepare(stmt).run(...bindArgs(args));
          changes = Number(r.changes);
          lastInsertRowid = Number(r.lastInsertRowid);
        }
        out.changes = changes;
        out.last_insert_rowid = lastInsertRowid;
        return new Result();
      });
    } catch (err) {
      // Go returns the ExecResult — with the writes the allowed actions made —
      // alongside the error; attach them to the thrown error so a caller can
      // still journal them.
      if (err instanceof Error) {
        (err as Error & { writes?: Write[] }).writes = writes;
      }
      throw err;
    }
    out.writes = writes;
    // SQLite leaves changes() and last_insert_rowid() as the previous
    // statement set them when this one wrote no rows: a CREATE TABLE after an
    // INSERT would report the INSERT's count as its own.
    if (!writes.some(isRowWrite)) {
      out.changes = 0;
      out.last_insert_rowid = 0;
    }
    return out;
  }

  // runStatement executes fn with the policy installed and the statement time
  // bounded, and turns SQLite's errors into reasons.
  private async runStatement(
    signal: AbortSignal | undefined,
    policy: Authorizer,
    q: string,
    args: unknown[],
    writes: Write[] | null,
    fn: () => Result,
  ): Promise<Result> {
    return this.mu.withLock(() => {
      const start = Date.now();
      const st = new AuthState(policy, writes === null);
      let res: Result | undefined;
      let caught: unknown;
      try {
        const actions = analyzeScript(q); // the prepare-time authorizer
        this.resolveVtableDrops(actions);
        authorize(st, actions);
        res = fn();
      } catch (err) {
        caught = err;
      }
      if (writes !== null) {
        writes.push(...st.writes);
      }
      // Go bounds the statement with context.WithTimeout and the driver's
      // interrupt-on-done, so a statement that overruns the limit is refused
      // even if it would have finished. better-sqlite3 is synchronous and
      // cannot be interrupted mid-run, so the deadline is checked when the
      // statement returns instead (and an "interrupted" error, which the
      // driver reports, is still recognized in reason()).
      const timedOut = Date.now() - start >= this.opts.timeoutMs;
      const err = signal?.aborted ? new Error("context canceled") : caught;
      if (err !== undefined || timedOut) {
        throw this.reason(timedOut, st, err ?? new Error("context deadline exceeded"));
      }
      return res as Result;
    });
  }

  // resolveVtableDrops fills in what only the database knows: a DROP TABLE of a
  // virtual table fires SQLITE_DROP_VTABLE with the table's module as a2, the
  // way SQLite reads it from the virtual table's stored definition, so the
  // policy sees the same arguments the C callback was given.
  private resolveVtableDrops(actions: Action[]): void {
    for (const a of actions) {
      if ((a.action === SQLITE_DROP_TABLE || a.action === SQLITE_DROP_VTABLE) && a.db === "main") {
        let sql = "";
        try {
          const row = this.db
            .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
            .get(a.a1) as { sql: string } | undefined;
          sql = row?.sql ?? "";
        } catch {
          sql = "";
        }
        if (/CREATE\s+VIRTUAL\s+TABLE/i.test(sql)) {
          a.action = SQLITE_DROP_VTABLE;
          const m = sql.match(/USING\s+([A-Za-z_][A-Za-z0-9_]*)/i);
          a.a2 = m != null ? m[1]! : "";
        }
      }
    }
  }

  // reason turns a statement's failure into one a model or program can act on.
  private reason(timedOut: boolean, st: AuthState, err: unknown): Error {
    const msg = errorMessage(err);
    if (st.writable) {
      return new ReadOnlyError(
        `denied: ${st.denied} — this is a read: query() and sql_query only read. ` +
          "Write with exec() from nine:sql, in a process's program",
      );
    }
    if (st.denied !== "") {
      return new Error(
        `denied: ${st.denied} is not allowed in the database (only reads, writes and schema changes ` +
          "on your own tables; no ATTACH, transactions, temp objects or pragmas beyond table introspection)",
      );
    }
    if (timedOut || msg.includes("interrupted")) {
      return new Error(`the statement ran longer than the database's limit of ${formatDuration(this.opts.timeoutMs)}`);
    }
    if (msg.includes("database or disk is full") || msg.includes("SQLITE_FULL")) {
      return new Error(
        `the database is at its size limit of ${this.opts.maxMB} MB; delete rows or drop tables to make room`,
      );
    }
    return new Error(`sql: ${msg.startsWith("SQL logic error: ") ? msg.slice("SQL logic error: ".length) : msg}`);
  }

  // scanScript runs a query script and reads up to max rows of the last
  // statement that returns rows: modernc's query loop runs every statement of
  // a script and returns the last rows.
  private scanScript(q: string, args: unknown[], max: number): Result {
    let res = new Result();
    for (const stmt of splitStatements(q)) {
      const s = this.db.prepare(stmt);
      if (s.reader) {
        res = this.scanStmt(s, args, max);
      } else {
        s.run(...bindArgs(args)); // drained, as a write passed to query drains
      }
    }
    return res;
  }

  // scan runs a query and reads up to max rows.
  private scanStmt(stmt: Database.Statement, args: unknown[], max: number): Result {
    const res = new Result();
    res.columns = stmt.columns().map((c) => c.name);
    stmt.raw(true);
    let count = 0;
    for (const row of stmt.iterate(...bindArgs(args))) {
      if (count === max) {
        res.truncated = true;
        break;
      }
      res.rows.push((row as unknown[]).map(sqliteValue));
      count++;
    }
    return res;
  }
}

// open opens or creates the database at path.
export async function open(path: string, o: Options = {}): Promise<DB> {
  const maxMB = o.maxMB !== undefined && o.maxMB > 0 ? o.maxMB : DefaultMaxMB;
  const timeoutMs = o.timeoutMs !== undefined && o.timeoutMs > 0 ? o.timeoutMs : DefaultTimeoutMs;
  const pages = Math.floor((maxMB * 1024 * 1024) / pageSize);
  let db: Database.Database;
  try {
    db = new Database(path);
    // The Go DSN's _pragma list, in the same order:
    // file:<path>?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=trusted_schema(OFF)&_pragma=max_page_count(N)
    db.pragma("busy_timeout = 5000");
    db.pragma("journal_mode = WAL");
    db.pragma("trusted_schema = OFF");
    db.pragma(`max_page_count = ${pages}`);
  } catch (err) {
    throw new Error(`sqldb: open ${path}: ${errorMessage(err)}`);
  }
  // The Go version also proves here, with a raw connection, that the
  // authorizer shim installs on this driver before anything relies on it. The
  // TS authorizer is plain TypeScript run before every statement
  // (authorizer.ts), so there is nothing to prove.
  return new DB(db, { maxMB, timeoutMs }, MaxRows);
}

function isRowWrite(w: Write): boolean {
  return w.kind === "insert into" || w.kind === "update" || w.kind === "delete from";
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

// sqliteValue maps a SQLite value to what database/sql scanned in Go: a blob
// that is valid UTF-8 becomes a string, any other a "<blob N bytes>" marker.
function sqliteValue(v: unknown): unknown {
  if (v instanceof Uint8Array) {
    try {
      return utf8.decode(v);
    } catch {
      return `<blob ${v.length} bytes>`;
    }
  }
  return v;
}

// bindArgs converts statement parameters to what the driver accepts: Go's
// database/sql binds a nil as NULL and a bool as 0/1.
function bindArgs(args: unknown[]): (null | number | bigint | string | Uint8Array)[] {
  return args.map((a) => {
    if (a === undefined || a === null) return null;
    if (typeof a === "boolean") return a ? 1 : 0;
    return a as null | number | bigint | string | Uint8Array;
  });
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// formatDuration renders milliseconds the way Go's %s rendered a
// time.Duration: "5s", "200ms", "1m30s", "1.5s".
function formatDuration(ms: number): string {
  if (ms === 0) return "0s";
  const neg = ms < 0;
  let rem = Math.abs(ms);
  let out: string;
  if (rem < 1000) {
    out = `${rem}ms`;
  } else {
    const h = Math.floor(rem / 3_600_000);
    rem %= 3_600_000;
    const m = Math.floor(rem / 60_000);
    rem %= 60_000;
    const s = Math.floor(rem / 1000);
    const frac = rem % 1000;
    out = "";
    if (h > 0) out += `${h}h`;
    if (h > 0 || m > 0) out += `${m}m`;
    out += frac > 0 ? `${s}.${String(frac).padStart(3, "0").replace(/0+$/, "")}s` : `${s}s`;
  }
  return (neg ? "-" : "") + out;
}
