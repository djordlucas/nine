import * as protocol from "../protocol/index.js";
import { evSQLWrite } from "./process_events.js";
import { errText } from "./standing_tools.js";
import { journalTransition } from "./standing_observe.js";
import { Daemon, type MsgEncoder } from "./daemon.js";
import { Store as MemoryStore } from "../memory/db.js";
import type { RunResult } from "../sqldb/index.js";

// The operator's database (adr/web-ui.md §10): its tables, a page of rows, a
// row inserted, changed or deleted, and one statement run as written. Only
// the database processes keep their records in; the store stays private.

// OperatorJournalID is the journal's id for the operator's writes to the
// database, which a process's are journaled under its own.
export const OperatorJournalID = "operator";

export async function handleDatabase(d: Daemon, signal: AbortSignal | undefined, enc: MsgEncoder, r: protocol.DatabaseReq): Promise<void> {
  const reply = (v: unknown, err: Error | null) => {
    if (err !== null) {
      enc.encode(protocol.newErrorMsg(err.message));
      return;
    }
    enc.encode(protocol.newTextMsg(protocol.TypeDatabase, JSON.stringify(v)));
  };
  const db = d.database;
  if (db === null) {
    reply(null, new Error("this instance has no database"));
    return;
  }
  const args: protocol.DatabaseArgs = {};
  if (r.args !== undefined && r.args !== null && r.args !== "") {
    // Numbers stay exact: 7 is stored as an integer, not 7.0. (Go's
    // json.Decoder.UseNumber; JSON.parse already yields a JS number, and
    // sqlValue below keeps integers integral.)
    const raw = typeof r.args === "string" ? JSON.parse(r.args) : r.args;
    Object.assign(args, raw);
  }
  if (args.values !== undefined) {
    const values: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args.values)) {
      values[k] = sqlValue(v);
    }
    args.values = values;
  }
  if (args.args !== undefined) {
    args.args = args.args.map((v) => sqlValue(v));
  }
  // run executes one statement-producing action and journals its write.
  const run = async (fn: () => Promise<RunResult>): Promise<void> => {
    let res: RunResult | null = null;
    let err: Error | null = null;
    try {
      res = await fn();
    } catch (e) {
      err = e as Error;
    }
    const [r2, e2] = journalWrite(d, res, err);
    reply(r2, e2);
  };
  switch (r.action) {
    case protocol.DatabaseTables: {
      try {
        reply({ tables: await db.tables(signal) }, null);
      } catch (err) {
        reply(null, err as Error);
      }
      break;
    }
    case protocol.DatabaseRows: {
      try {
        reply(await db.rows(signal, args.table ?? "", args.offset ?? 0, args.limit ?? 0), null);
      } catch (err) {
        reply(null, err as Error);
      }
      break;
    }
    case protocol.DatabaseInsert:
      await run(() => db.insertRow(signal, args.table ?? "", args.values ?? {}));
      break;
    case protocol.DatabaseUpdate:
      await run(() => db.updateRow(signal, args.table ?? "", args.rowid ?? 0, args.values ?? {}));
      break;
    case protocol.DatabaseDelete:
      await run(() => db.deleteRow(signal, args.table ?? "", args.rowid ?? 0));
      break;
    case protocol.DatabaseRun: {
      if ((args.sql ?? "").trim() === "") {
        reply(null, new Error("sql is required"));
        return;
      }
      await run(() => db.run(signal, args.sql!, ...(args.args ?? [])));
      break;
    }
    default:
      reply(null, new Error(`unknown database action ${JSON.stringify(r.action)} (want one of ${protocol.DatabaseActions.join(", ")})`));
  }
}

// journalWrite records an operator's write as a process's are: kinds and
// tables, never values.
export function journalWrite(d: Daemon, res: RunResult | null, err: Error | null): [RunResult | null, Error | null] {
  // The production store; a test's stand-in journals nothing. With the
  // per-agent layout (adr/agents-concept.md A4) the registry store is the
  // concrete memory Store.
  const store = d.store instanceof MemoryStore ? d.store : d.registry;
  if (store !== null && res !== null && res.writes.length > 0) {
    journalTransition(store, OperatorJournalID, evSQLWrite, {
      by: OperatorJournalID,
      writes: res.writes,
      changes: res.changes,
      error: errText(err),
    });
  }
  return [res, err];
}

// sqlValue makes a JSON value a statement parameter: a whole number an integer,
// any other number a float, an object or array its JSON text.
export function sqlValue(v: unknown): unknown {
  if (typeof v === "number") {
    return v; // integers stay integral, floats stay float — JSON.parse already split them
  }
  if (typeof v === "object" && v !== null) {
    return JSON.stringify(v);
  }
  return v;
}
