// Port of internal/agent/register_sql.go.

import type * as llm from "../llm/index.js";
import { schema } from "../plugin/contract.js";
import type { Dispatcher } from "./dispatcher.js";
import { decodeArgs } from "./workspace.js";

/**
 * SQLReader reads the database (adr/process-sessions.md §8): the SQLite
 * database processes write through nine:sql. A turn only reads it; writes stay
 * in programs.
 */
export interface SQLReader {
  /** Query runs one read-only statement and returns its result. */
  query(signal: AbortSignal | undefined, query: string, ...args: unknown[]): unknown | Promise<unknown>;
}

/** SQLToolName is the database's read tool. */
export const SQLToolName = "sql_query";

export const sqlToolDefs: llm.ToolDef[] = [
  {
    name: SQLToolName,
    displayName: "Query the Database",
    description:
      "Read the database: the SQLite database Nine's processes keep their structured records in — what they collected, counted and decided. One read-only statement: SELECT, or PRAGMA table_list / table_info(<table>) to see the schema. Returns columns and rows, at most 1000. Writing is for processes' programs (nine:sql), never a turn.",
    input_schema: schema(
      `{"type":"object","required":["sql"],"properties":{` +
        `"sql":{"type":"string","description":"One SELECT or introspection PRAGMA, with ? for parameters."},` +
        `"args":{"type":"array","description":"Values for the ? parameters, in order."}}}`,
    ),
  },
];

/** RegisterSQLTool registers sql_query into d. */
export function registerSQLTool(d: Dispatcher, r: SQLReader): void {
  d.handlers[SQLToolName] = async (signal, args) => {
    const req = decodeArgs<{ sql: string; args?: unknown[] }>(args);
    if (req === null) {
      throw new Error("sql_query: json: cannot unmarshal value into Go value of type struct");
    }
    if ((req.sql ?? "").trim() === "") {
      throw new Error("sql_query: sql is required");
    }
    const res = await r.query(signal, req.sql!, ...(req.args ?? []));
    return JSON.stringify(res);
  };
}
