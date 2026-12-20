// The policies are allowlists, ported from nine-will's src/kernel/sql-policy.ts:
// an action not named is denied. The database is Nine's alone, so where will
// confined a mind to its being_* tables, these confine a process to tables that
// are not SQLite's own, in the main database.

// Authorizer action codes, the constants sqlite3.h defines and
// modernc.org/sqlite/lib exports as SQLITE_* (defs.go in the vendor tree). The
// TS authorizer (authorizer.ts) classifies a statement into these actions
// before running it, the way SQLite's sqlite3_set_authorizer callback reported
// them to the Go trampoline.
export const SQLITE_CREATE_INDEX = 1;
export const SQLITE_CREATE_TABLE = 2;
export const SQLITE_CREATE_TEMP_INDEX = 3;
export const SQLITE_CREATE_TEMP_TABLE = 4;
export const SQLITE_CREATE_TEMP_TRIGGER = 5;
export const SQLITE_CREATE_TEMP_VIEW = 6;
export const SQLITE_CREATE_TRIGGER = 7;
export const SQLITE_CREATE_VIEW = 8;
export const SQLITE_DELETE = 9;
export const SQLITE_DROP_INDEX = 10;
export const SQLITE_DROP_TABLE = 11;
export const SQLITE_DROP_TEMP_INDEX = 12;
export const SQLITE_DROP_TEMP_TABLE = 13;
export const SQLITE_DROP_TEMP_TRIGGER = 14;
export const SQLITE_DROP_TEMP_VIEW = 15;
export const SQLITE_DROP_TRIGGER = 16;
export const SQLITE_DROP_VIEW = 17;
export const SQLITE_INSERT = 18;
export const SQLITE_PRAGMA = 19;
export const SQLITE_READ = 20;
export const SQLITE_SELECT = 21;
export const SQLITE_TRANSACTION = 22;
export const SQLITE_UPDATE = 23;
export const SQLITE_ATTACH = 24;
export const SQLITE_DETACH = 25;
export const SQLITE_ALTER_TABLE = 26;
export const SQLITE_REINDEX = 27;
export const SQLITE_ANALYZE = 28;
export const SQLITE_CREATE_VTABLE = 29;
export const SQLITE_DROP_VTABLE = 30;
export const SQLITE_FUNCTION = 31;
export const SQLITE_SAVEPOINT = 32;
export const SQLITE_RECURSIVE = 33;

// schemaTables appear in every DDL statement, which SQLite carries out by
// writing them; they may be read for introspection. A direct write needs
// PRAGMA writable_schema, which no policy allows.
const schemaTables = new Set(["sqlite_master", "sqlite_schema", "sqlite_sequence"]);

// introspection are the read-only pragmas a statement may run.
const introspection = new Set([
  "table_info",
  "table_xinfo",
  "table_list",
  "index_list",
  "index_info",
  "index_xinfo",
  "foreign_key_list",
]);

// vtableModules are the virtual table modules a process may create.
const vtableModules = new Set(["fts5"]);

// denyFunctions are functions no statement may call.
const denyFunctions = new Set(["load_extension"]);

export function isMain(db: string): boolean {
  return db === "" || db === "main";
}

// isOwn reports whether a table is Nine's rather than SQLite's.
export function isOwn(name: string): boolean {
  return name !== "" && !name.toLowerCase().startsWith("sqlite_");
}

// readPolicy is sql_query's: reads and introspection, nothing else.
export function readPolicy(action: number, a1: string, a2: string, db: string, _trigger: string): boolean {
  switch (action) {
    case SQLITE_SELECT:
    case SQLITE_RECURSIVE:
      return true;
    case SQLITE_FUNCTION:
      return !denyFunctions.has(a2.toLowerCase());
    case SQLITE_READ:
      return isMain(db);
    case SQLITE_PRAGMA:
      return pragmaOK(a1, a2);
  }
  return false;
}

// writePolicy is a program's: reads, writes and DDL on Nine's tables in the
// main database. No ATTACH, no transactions or savepoints (statements run one
// by one on a shared connection), no temp objects, no pragmas beyond
// introspection.
export function writePolicy(action: number, a1: string, a2: string, db: string, trig: string): boolean {
  switch (action) {
    case SQLITE_SELECT:
    case SQLITE_RECURSIVE:
    case SQLITE_FUNCTION:
    case SQLITE_READ:
    case SQLITE_PRAGMA:
      return readPolicy(action, a1, a2, db, trig);
    case SQLITE_INSERT:
    case SQLITE_UPDATE:
    case SQLITE_DELETE:
      return isMain(db) && (isOwn(a1) || schemaTables.has(a1.toLowerCase()));
    case SQLITE_CREATE_TABLE:
      // SQLite creates sqlite_sequence itself for the first AUTOINCREMENT table.
      return isMain(db) && (isOwn(a1) || a1.toLowerCase() === "sqlite_sequence");
    case SQLITE_DROP_TABLE:
    case SQLITE_CREATE_VIEW:
    case SQLITE_DROP_VIEW:
      return isMain(db) && isOwn(a1);
    case SQLITE_CREATE_INDEX:
    case SQLITE_DROP_INDEX:
    case SQLITE_CREATE_TRIGGER:
    case SQLITE_DROP_TRIGGER:
      // a1: the index or trigger, a2: its table.
      return isMain(db) && isOwn(a2);
    case SQLITE_CREATE_VTABLE:
    case SQLITE_DROP_VTABLE:
      return isMain(db) && isOwn(a1) && vtableModules.has(a2.toLowerCase());
    case SQLITE_REINDEX:
      // Fired by CREATE INDEX with the new index's name, an autoindex's included.
      return isMain(db) && (isOwn(a1) || a1.toLowerCase().startsWith("sqlite_autoindex_"));
    case SQLITE_ALTER_TABLE:
      // a1: the database, a2: the table.
      return isMain(a1) && isOwn(a2);
    case SQLITE_ANALYZE:
      return isMain(db);
  }
  return false;
}

// pragmaOK allows introspection of a table, and data_version, which FTS5 reads
// on every write.
export function pragmaOK(name: string, arg: string): boolean {
  name = name.toLowerCase();
  if (name === "data_version" && arg === "") {
    return true;
  }
  return introspection.has(name);
}

// Write is one write a statement makes: its kind and table, never values.
export interface Write {
  kind: string;
  table: string;
}

// writeOf names the write an allowed action makes, if it is one. Writes SQLite
// makes to its schema tables while carrying out DDL are left out: the DDL is.
export function writeOf(action: number, a1: string, a2: string): Write | null {
  switch (action) {
    case SQLITE_INSERT:
    case SQLITE_UPDATE:
    case SQLITE_DELETE:
      if (schemaTables.has(a1.toLowerCase())) {
        return null;
      }
      return { kind: actions[action] ?? "", table: a1 };
    case SQLITE_CREATE_INDEX:
    case SQLITE_DROP_INDEX:
    case SQLITE_CREATE_TRIGGER:
    case SQLITE_DROP_TRIGGER:
      return { kind: actions[action] ?? "", table: a2 };
    case SQLITE_ALTER_TABLE:
      return { kind: actions[action] ?? "", table: a2 };
    case SQLITE_CREATE_TABLE:
    case SQLITE_DROP_TABLE:
    case SQLITE_CREATE_VIEW:
    case SQLITE_DROP_VIEW:
    case SQLITE_CREATE_VTABLE:
    case SQLITE_DROP_VTABLE:
      if (!isOwn(a1)) {
        return null;
      }
      return { kind: actions[action] ?? "", table: a1 };
  }
  return null;
}

const actions: Record<number, string> = {
  [SQLITE_CREATE_INDEX]: "create index",
  [SQLITE_CREATE_TABLE]: "create table",
  [SQLITE_CREATE_TEMP_INDEX]: "create temp index",
  [SQLITE_CREATE_TEMP_TABLE]: "create temp table",
  [SQLITE_CREATE_TEMP_TRIGGER]: "create temp trigger",
  [SQLITE_CREATE_TEMP_VIEW]: "create temp view",
  [SQLITE_CREATE_TRIGGER]: "create trigger",
  [SQLITE_CREATE_VIEW]: "create view",
  [SQLITE_DELETE]: "delete from",
  [SQLITE_DROP_INDEX]: "drop index",
  [SQLITE_DROP_TABLE]: "drop table",
  [SQLITE_DROP_TRIGGER]: "drop trigger",
  [SQLITE_DROP_VIEW]: "drop view",
  [SQLITE_INSERT]: "insert into",
  [SQLITE_PRAGMA]: "pragma",
  [SQLITE_READ]: "read",
  [SQLITE_TRANSACTION]: "transaction",
  [SQLITE_UPDATE]: "update",
  [SQLITE_ATTACH]: "attach",
  [SQLITE_DETACH]: "detach",
  [SQLITE_ALTER_TABLE]: "alter table",
  [SQLITE_REINDEX]: "reindex",
  [SQLITE_ANALYZE]: "analyze",
  [SQLITE_CREATE_VTABLE]: "create virtual table",
  [SQLITE_DROP_VTABLE]: "drop virtual table",
  [SQLITE_FUNCTION]: "function",
  [SQLITE_SAVEPOINT]: "savepoint",
};

// describe names a refused action for its error, e.g. "attach" or
// "pragma writable_schema". Anything in the temp database is a temp object:
// SQLite's first action creating one is a write to sqlite_temp_master.
export function describe(action: number, a1: string, a2: string, db: string): string {
  if (db === "temp") {
    return "creating temp objects";
  }
  const name = actions[action] ?? "this statement";
  let what = a1;
  switch (action) {
    case SQLITE_ALTER_TABLE:
    case SQLITE_FUNCTION:
      what = a2;
      break;
    case SQLITE_PRAGMA:
      what = (a1 + " " + a2).trim();
      break;
    case SQLITE_ATTACH:
    case SQLITE_TRANSACTION:
    case SQLITE_SAVEPOINT:
      what = "";
      break;
  }
  return (name + " " + what).trim();
}
