// The operator's view of the database (adr/web-ui.md §10): its tables, their
// rows a page at a time, a row inserted, changed or deleted, and one statement
// run as written. Every statement still runs under a policy: reads under the
// read policy, writes under a program's, so the operator reaches what a
// process's program reaches and nothing of SQLite's own.
//
// These are the methods browse.go hangs on *DB; TypeScript splits the class
// across files, so they are declared on DB here by interface merging and
// installed on its prototype below.
import { DB, ReadOnlyError, Result } from "./sqldb.js";
import { isOwn, type Write } from "./policy.js";
import { patchClass } from "../util/patch.js";

declare module "./sqldb.js" {
  interface DB {
    // tables lists the database's tables and views.
    tables(signal: AbortSignal | undefined): Promise<Table[]>;
    // rows returns up to limit rows of a table from offset.
    rows(signal: AbortSignal | undefined, table: string, offset: number, limit: number): Promise<Page>;
    // insertRow adds a row; values not given take the column's default.
    insertRow(signal: AbortSignal | undefined, table: string, values: Record<string, unknown>): Promise<RunResult>;
    // updateRow sets the given columns of the row with rowid.
    updateRow(
      signal: AbortSignal | undefined,
      table: string,
      rowid: number,
      values: Record<string, unknown>,
    ): Promise<RunResult>;
    // deleteRow deletes the row with rowid.
    deleteRow(signal: AbortSignal | undefined, table: string, rowid: number): Promise<RunResult>;
    // run runs one statement as written: a read returns its rows, anything
    // else runs under a program's policy and returns what it changed.
    run(signal: AbortSignal | undefined, q: string, ...args: unknown[]): Promise<RunResult>;
  }
}

// Column is one column of a table, as PRAGMA table_info reports it.
export interface Column {
  name: string;
  type: string;
  not_null: boolean;
  default?: string;
  // pk is the column's position in the primary key, from 1; 0 when it is not
  // part of it.
  pk: number;
}

// Table is one table or view of the database.
export interface Table {
  name: string;
  // kind is "table", "view" or "virtual".
  kind: string;
  columns: Column[];
  rows: number;
  // rowid says rows are addressed by rowid, so they can be changed one at a
  // time. Views and WITHOUT ROWID tables have none.
  rowid: boolean;
}

// Page is a page of a table's rows, in rowid order where there is one.
export interface Page {
  table: string;
  columns: string[];
  // rowids are the rows' rowids, in step with rows; absent when the table has
  // none (omitempty drops an empty slice, as Go's did).
  rowids?: number[];
  rows: unknown[][];
  total: number;
  offset: number;
}

// RunResult is what one statement did: a read's columns and rows, or a
// write's changes. Writes summarize the write for the journal.
export class RunResult extends Result {
  write = false;
  changes = 0;
  last_insert_rowid?: number;
  // Writes is json:"-" in Go: the journal summary never crosses the wire.
  writes: Write[] = [];

  toJSON(): Record<string, unknown> {
    const o: Record<string, unknown> = { columns: this.columns, rows: this.rows };
    if (this.truncated !== undefined) o.truncated = this.truncated;
    o.write = this.write;
    o.changes = this.changes;
    if (this.last_insert_rowid !== undefined && this.last_insert_rowid !== 0) {
      o.last_insert_rowid = this.last_insert_rowid;
    }
    return o;
  }
}

// MaxPage bounds a page of rows.
export const MaxPage = 500;

// tables lists the database's tables and views, without SQLite's own and
// without the shadow tables a virtual table keeps its index in.
patchClass(() => DB, "tables", async function (this: DB, signal: AbortSignal | undefined): Promise<Table[]> {
  const list = await this.query(signal, "PRAGMA table_list");
  const col = index(list.columns);
  const out: Table[] = [];
  for (const r of list.rows) {
    const name = asString(r[col["name"]!]);
    const kind = asString(r[col["type"]!]);
    const schema = asString(r[col["schema"]!]);
    if (schema !== "main" || !isOwn(name) || kind === "shadow") {
      continue;
    }
    const t: Table = { name, kind, columns: [], rows: 0, rowid: kind === "table" && !truthy(r[col["wr"]!]) };
    t.columns = await columnsOf(this, signal, name);
    const n = await this.query(signal, "SELECT count(*) FROM " + quote(name));
    if (n.rows.length === 1) {
      t.rows = asInt(n.rows[0]![0]);
    }
    out.push(t);
  }
  return out;
});

// rows returns up to limit rows of a table from offset.
patchClass(() => DB, "rows", async function (this: DB, 
  signal: AbortSignal | undefined,
  table: string,
  offset: number,
  limit: number,
): Promise<Page> {
  const t = await tableOf(this, signal, table);
  if (limit <= 0 || limit > MaxPage) {
    limit = MaxPage;
  }
  offset = Math.max(offset, 0);
  let sel = "*";
  let order = "";
  if (t.rowid) {
    sel = "_rowid_, *";
    order = " ORDER BY _rowid_";
  }
  const res = await this.query(signal, `SELECT ${sel} FROM ${quote(t.name)}${order} LIMIT ? OFFSET ?`, limit, offset);
  const p: Page = { table: t.name, columns: res.columns, rows: res.rows, total: t.rows, offset };
  if (t.rowid) {
    p.columns = res.columns.slice(1);
    const rowids: number[] = [];
    const rows: unknown[][] = [];
    for (const r of res.rows) {
      rowids.push(asInt(r[0]));
      rows.push(r.slice(1));
    }
    if (rowids.length > 0) {
      p.rowids = rowids;
    }
    p.rows = rows;
  }
  return p;
});

// insertRow adds a row; values not given take the column's default.
patchClass(() => DB, "insertRow", async function (this: DB, 
  signal: AbortSignal | undefined,
  table: string,
  values: Record<string, unknown>,
): Promise<RunResult> {
  const t = await tableOf(this, signal, table);
  const { cols, args } = assignments(t, values);
  let q = "INSERT INTO " + quote(t.name) + " DEFAULT VALUES";
  if (cols.length > 0) {
    q = `INSERT INTO ${quote(t.name)} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`;
  }
  return write(this, signal, q, args);
});

// updateRow sets the given columns of the row with rowid.
patchClass(() => DB, "updateRow", async function (this: DB, 
  signal: AbortSignal | undefined,
  table: string,
  rowid: number,
  values: Record<string, unknown>,
): Promise<RunResult> {
  const t = await rowTableOf(this, signal, table);
  const { cols, args } = assignments(t, values);
  if (cols.length === 0) {
    throw new Error("no values to set");
  }
  for (let i = 0; i < cols.length; i++) {
    cols[i] = cols[i]! + " = ?";
  }
  const q = `UPDATE ${quote(t.name)} SET ${cols.join(", ")} WHERE _rowid_ = ?`;
  return write(this, signal, q, [...args, rowid]);
});

// deleteRow deletes the row with rowid.
patchClass(() => DB, "deleteRow", async function (this: DB, 
  signal: AbortSignal | undefined,
  table: string,
  rowid: number,
): Promise<RunResult> {
  const t = await rowTableOf(this, signal, table);
  return write(this, signal, "DELETE FROM " + quote(t.name) + " WHERE _rowid_ = ?", [rowid]);
});

// run runs one statement as written: a read returns its rows, anything else
// runs under a program's policy and returns what it changed.
patchClass(() => DB, "run", async function (this: DB, signal: AbortSignal | undefined, q: string, ...args: unknown[]): Promise<RunResult> {
  let res: Result;
  try {
    res = await this.query(signal, q, ...args);
  } catch (err) {
    if (!(err instanceof ReadOnlyError)) {
      throw err;
    }
    return write(this, signal, q, args);
  }
  const out = new RunResult();
  out.columns = res.columns;
  out.rows = res.rows;
  out.truncated = res.truncated;
  return out;
});

async function write(db: DB, signal: AbortSignal | undefined, q: string, args: unknown[]): Promise<RunResult> {
  const r = await db.exec(signal, q, ...args);
  const out = new RunResult();
  out.columns = [];
  out.rows = [];
  out.write = true;
  out.changes = r.changes;
  out.last_insert_rowid = r.last_insert_rowid;
  out.writes = r.writes;
  return out;
}

// tableOf finds a table or view by its exact name, so a name never reaches a
// statement unless the database holds it.
async function tableOf(db: DB, signal: AbortSignal | undefined, name: string): Promise<Table> {
  const tables = await db.tables(signal);
  for (const t of tables) {
    if (t.name === name) {
      return t;
    }
  }
  throw new Error(`table not found: ${name}`);
}

async function rowTableOf(db: DB, signal: AbortSignal | undefined, name: string): Promise<Table> {
  const t = await tableOf(db, signal, name);
  if (!t.rowid) {
    throw new Error(`${name} has no rowid (a view or a WITHOUT ROWID table): change it with a statement`);
  }
  return t;
}

async function columnsOf(db: DB, signal: AbortSignal | undefined, table: string): Promise<Column[]> {
  // table names a table PRAGMA table_list reported, so quoting it is enough.
  const res = await db.query(signal, "PRAGMA table_info(" + quote(table) + ")");
  const col = index(res.columns);
  const out: Column[] = [];
  for (const r of res.rows) {
    const c: Column = {
      name: asString(r[col["name"]!]),
      type: asString(r[col["type"]!]),
      not_null: truthy(r[col["notnull"]!]),
      pk: asInt(r[col["pk"]!]),
    };
    const d = r[col["dflt_value"]!];
    if (typeof d === "string") {
      c.default = d;
    }
    out.push(c);
  }
  return out;
}

// assignments checks every value names a column of t and returns the quoted
// columns with their arguments, in column order.
function assignments(t: Table, values: Record<string, unknown>): { cols: string[]; args: unknown[] } {
  const known = new Set<string>();
  const cols: string[] = [];
  const args: unknown[] = [];
  for (const c of t.columns) {
    known.add(c.name);
    if (Object.prototype.hasOwnProperty.call(values, c.name)) {
      cols.push(quote(c.name));
      args.push(values[c.name]);
    }
  }
  for (const name of Object.keys(values)) {
    if (!known.has(name)) {
      throw new Error(`${t.name} has no column ${name}`);
    }
  }
  return { cols, args };
}

function quote(ident: string): string {
  return `"` + ident.replaceAll(`"`, `""`) + `"`;
}

function index(cols: string[]): Record<string, number> {
  const m: Record<string, number> = {};
  for (let i = 0; i < cols.length; i++) {
    m[cols[i]!] = i;
  }
  return m;
}

function truthy(v: unknown): boolean {
  return typeof v === "number" && v !== 0;
}

function asString(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function asInt(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "bigint") return Number(v);
  return 0;
}
