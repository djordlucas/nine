// Ported from internal/api/handlers_data.go.
//
// The workspace's files and the database (adr/web-ui.md §10). Both go through
// the daemon, which alone opens them (API-A-1); the store is reachable here by
// no path.
import { Buffer } from "node:buffer";
import type { ServerResponse } from "node:http";
import path from "node:path";

import * as apigen from "./apigen/api.gen.js";
import * as protocol from "../protocol/index.js";
import { Server } from "./server.js";
import { errorBody } from "./strict.js";
import { patchClass } from "../util/patch.js";

declare module "./server.js" {
  interface Server {
    listWorkspaceFiles(ctx: AbortSignal | undefined, request: apigen.ListWorkspaceFilesRequestObject): Promise<apigen.ListWorkspaceFilesResponseObject>;
    getWorkspaceFile(ctx: AbortSignal | undefined, request: apigen.GetWorkspaceFileRequestObject): Promise<apigen.GetWorkspaceFileResponseObject>;
    putWorkspaceFile(ctx: AbortSignal | undefined, request: apigen.PutWorkspaceFileRequestObject): Promise<apigen.PutWorkspaceFileResponseObject>;
    deleteWorkspaceFile(ctx: AbortSignal | undefined, request: apigen.DeleteWorkspaceFileRequestObject): Promise<apigen.DeleteWorkspaceFileResponseObject>;
    listDatabaseTables(ctx: AbortSignal | undefined, request: apigen.ListDatabaseTablesRequestObject): Promise<apigen.ListDatabaseTablesResponseObject>;
    listDatabaseRows(ctx: AbortSignal | undefined, request: apigen.ListDatabaseRowsRequestObject): Promise<apigen.ListDatabaseRowsResponseObject>;
    insertDatabaseRow(ctx: AbortSignal | undefined, request: apigen.InsertDatabaseRowRequestObject): Promise<apigen.InsertDatabaseRowResponseObject>;
    updateDatabaseRow(ctx: AbortSignal | undefined, request: apigen.UpdateDatabaseRowRequestObject): Promise<apigen.UpdateDatabaseRowResponseObject>;
    deleteDatabaseRow(ctx: AbortSignal | undefined, request: apigen.DeleteDatabaseRowRequestObject): Promise<apigen.DeleteDatabaseRowResponseObject>;
    runDatabaseSQL(ctx: AbortSignal | undefined, request: apigen.RunDatabaseSQLRequestObject): Promise<apigen.RunDatabaseSQLResponseObject>;
  }
}

// refusal sorts a daemon error into the answer it gets: a refusal the daemon
// explains is the caller's to fix, anything else is the server's.
export type refusal = number;

export const refusedServer: refusal = 0;
export const refusedInvalid: refusal = 1;
export const refusedNotFound: refusal = 2;
export const refusedConflict: refusal = 3;

// unavailable marks a daemon that could not be reached, for databaseWrite.
export const unavailable: refusal = -1;

export function classify(err: Error): [refusal, string] {
  const msg = err.message;
  const fromDaemon = msg.startsWith("daemon: ");
  const text = fromDaemon ? msg.slice("daemon: ".length) : msg;
  if (!fromDaemon) {
    return [refusedServer, msg];
  }
  if (text.startsWith("not found:") || text.startsWith("table not found:")) {
    return [refusedNotFound, text];
  }
  if (
    text.includes("changed since it was read") ||
    text.startsWith("no workspace is configured") ||
    text === "this instance has no database"
  ) {
    return [refusedConflict, text];
  }
  return [refusedInvalid, text];
}

// etag quotes a file version as an entity tag; ifMatch reads one back.
export function etag(version: string): string {
  return `"${version}"`;
}

export function ifMatch(h?: string): string {
  if (h === undefined) {
    return "";
  }
  return h.trim().replace(/^W\//, "").replace(/^"+|"+$/g, "");
}

// toAPIEntry converts a daemon workspace entry to the API representation:
// the daemon sends `modified` as an RFC3339 string, the API's wire type is a
// Date (JSON-marshalled back to an ISO string).
function toAPIEntry(e: protocol.WorkspaceEntry): apigen.WorkspaceEntry {
  return {
    name: e.name,
    path: e.path,
    dir: e.dir,
    bytes: e.bytes,
    modified: new Date(e.modified),
    version: e.version,
    trashed: e.trashed,
  };
}

function toAPIListing(l: protocol.WorkspaceListing): apigen.WorkspaceListing {
  return { path: l.path, entries: l.entries.map(toAPIEntry) };
}

patchClass(() => Server, "listWorkspaceFiles", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.ListWorkspaceFilesRequestObject,
): Promise<apigen.ListWorkspaceFilesResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const args: protocol.WorkspaceArgs = {};
    if (request.params.path !== undefined) {
      args.path = request.params.path;
    }
    let out: apigen.WorkspaceListing;
    try {
      const raw = await cl.workspace<protocol.WorkspaceListing>(protocol.WorkspaceList, args);
      out = toAPIListing(raw);
    } catch (err) {
      const [kind, msg] = classify(err as Error);
      switch (kind) {
        case refusedNotFound:
          return errorBody("not_found", msg, null); // 404
        case refusedConflict:
          return errorBody("conflict", msg, null); // 409
        case refusedInvalid:
          return errorBody("invalid_request", msg, null); // 400
        default:
          return errorBody("server_error", msg, null); // 500
      }
    }
    return out; // 200
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "getWorkspaceFile", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.GetWorkspaceFileRequestObject,
): Promise<apigen.GetWorkspaceFileResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let f: protocol.WorkspaceFile;
    try {
      f = await cl.workspace<protocol.WorkspaceFile>(protocol.WorkspaceRead, {
        path: request.params.path,
      });
    } catch (err) {
      const [kind, msg] = classify(err as Error);
      switch (kind) {
        case refusedNotFound:
          return errorBody("not_found", msg, null); // 404
        case refusedConflict:
          return errorBody("conflict", msg, null); // 409
        case refusedInvalid:
          return errorBody("invalid_request", msg, null); // 400
        default:
          return errorBody("server_error", msg, null); // 500
      }
    }
    return new workspaceFile(f, request.params.download === true);
  } finally {
    cl.close();
  }
});

// workspaceFile answers in place of the generated response, for the headers it
// does not set. A workspace file is whatever an agent or a person put there,
// so it is never served as anything a browser would run on the UI's origin:
// always octet-stream, never sniffed, and sandboxed should it be opened.
export class workspaceFile {
  constructor(
    readonly file: protocol.WorkspaceFile,
    readonly download: boolean,
  ) {}

  // visitGetWorkspaceFileResponse is the generated VisitGetWorkspaceFileResponse:
  // the router hands the response writer to it in place of the JSON response.
  async visitGetWorkspaceFileResponse(w: ServerResponse): Promise<void> {
    // The file's content crosses JSON as base64 (Go []byte); decode it here.
    const content = Buffer.from(this.file.content, "base64");
    w.setHeader("Content-Type", "application/octet-stream");
    w.setHeader("X-Content-Type-Options", "nosniff");
    w.setHeader("Content-Security-Policy", "sandbox");
    w.setHeader("Content-Length", String(content.length));
    w.setHeader("ETag", etag(this.file.version ?? ""));
    // Go time.Parse(time.RFC3339, modified): an unparseable value leaves the
    // header unset.
    const t = new Date(this.file.modified);
    if (!Number.isNaN(t.getTime())) {
      // toUTCString() is http.TimeFormat ("Mon, 02 Jan 2006 15:04:05 GMT").
      w.setHeader("Last-Modified", t.toUTCString());
    }
    const disposition = this.download ? "attachment" : "inline";
    w.setHeader(
      "Content-Disposition",
      formatMediaType(disposition, { filename: path.posix.basename(this.file.path) }),
    );
    w.writeHead(200);
    w.end(content); // io.Copy(w, bytes.NewReader(file.Content))
  }
}

// formatMediaType is Go's mime.FormatMediaType for one param:
// `mediatype; key="value"` with quotes and backslashes escaped.
function formatMediaType(mediatype: string, params: Record<string, string>): string {
  const parts = [mediatype.toLowerCase()];
  for (const [k, v] of Object.entries(params)) {
    parts.push(`${k}="${v.replace(/([\\"])/g, "\\$1")}"`);
  }
  return parts.join("; ");
}

// readLimited is io.ReadAll(io.LimitReader(body, cap)): at most cap bytes.
async function readLimited(body: NodeJS.ReadableStream, cap: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of body) {
    if (total >= cap) break;
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string | Uint8Array);
    const room = cap - total;
    chunks.push(b.length <= room ? b : b.subarray(0, room));
    total += Math.min(b.length, room);
  }
  return Buffer.concat(chunks);
}

patchClass(() => Server, "putWorkspaceFile", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.PutWorkspaceFileRequestObject,
): Promise<apigen.PutWorkspaceFileResponseObject> {
  let content: Buffer;
  try {
    content = await readLimited(request.body, protocol.MaxWorkspaceFileBytes + 1);
  } catch (err) {
    return errorBody("invalid_request", "read the body: " + (err as Error).message, null); // 400
  }
  if (content.length > protocol.MaxWorkspaceFileBytes) {
    return errorBody(
      "invalid_request",
      `the file is over the ${protocol.MaxWorkspaceFileBytes >> 20} MB this writes`,
      null,
    ); // 400
  }
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const args: protocol.WorkspaceArgs = {
      path: request.params.path,
      content: content.toString("base64"), // []byte crosses JSON as base64
      if_version: ifMatch(request.params["If-Match"]),
    };
    let out: apigen.WorkspaceEntry;
    try {
      const raw = await cl.workspace<protocol.WorkspaceEntry>(protocol.WorkspaceWrite, args);
      out = toAPIEntry(raw);
    } catch (err) {
      const [kind, msg] = classify(err as Error);
      switch (kind) {
        case refusedConflict:
          return errorBody("conflict", msg, null); // 409
        case refusedInvalid:
        case refusedNotFound:
          return errorBody("invalid_request", msg, null); // 400
        default:
          return errorBody("server_error", msg, null); // 500
      }
    }
    return out; // 200
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "deleteWorkspaceFile", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.DeleteWorkspaceFileRequestObject,
): Promise<apigen.DeleteWorkspaceFileResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const args: protocol.WorkspaceArgs = {
      path: request.params.path,
      if_version: ifMatch(request.params["If-Match"]),
    };
    let out: apigen.WorkspaceEntry;
    try {
      const raw = await cl.workspace<protocol.WorkspaceEntry>(protocol.WorkspaceDelete, args);
      out = toAPIEntry(raw);
    } catch (err) {
      const [kind, msg] = classify(err as Error);
      switch (kind) {
        case refusedNotFound:
          return errorBody("not_found", msg, null); // 404
        case refusedConflict:
          return errorBody("conflict", msg, null); // 409
        case refusedInvalid:
          return errorBody("invalid_request", msg, null); // 400
        default:
          return errorBody("server_error", msg, null); // 500
      }
    }
    return out; // 200
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "listDatabaseTables", async function (this: Server,
  _ctx: AbortSignal | undefined,
  _request: apigen.ListDatabaseTablesRequestObject,
): Promise<apigen.ListDatabaseTablesResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let out: apigen.ListDatabaseTablesResponse;
    try {
      out = await cl.database<apigen.ListDatabaseTablesResponse>(protocol.DatabaseTables, {});
    } catch (err) {
      const [kind, msg] = classify(err as Error);
      if (kind === refusedConflict) {
        return errorBody("conflict", msg, null); // 409
      } else {
        return errorBody("server_error", msg, null); // 500
      }
    }
    return out; // 200
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "listDatabaseRows", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.ListDatabaseRowsRequestObject,
): Promise<apigen.ListDatabaseRowsResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const args: protocol.DatabaseArgs = { table: request.table };
    if (request.params.offset !== undefined) {
      args.offset = request.params.offset;
    }
    if (request.params.limit !== undefined) {
      args.limit = request.params.limit;
    }
    let out: apigen.DatabaseRows;
    try {
      out = await cl.database<apigen.DatabaseRows>(protocol.DatabaseRows, args);
    } catch (err) {
      const [kind, msg] = classify(err as Error);
      switch (kind) {
        case refusedNotFound:
          return errorBody("not_found", msg, null); // 404
        case refusedConflict:
          return errorBody("conflict", msg, null); // 409
        default:
          return errorBody("server_error", msg, null); // 500
      }
    }
    return out; // 200
  } finally {
    cl.close();
  }
});

// databaseWrite runs a row change or a statement and sorts its failure.
async function databaseWrite(
  s: Server,
  action: string,
  args: protocol.DatabaseArgs,
): Promise<[apigen.DatabaseRunResult, refusal, string]> {
  let cl: protocol.Client;
  try {
    cl = await s.getDaemonClient();
  } catch (err) {
    return [{} as apigen.DatabaseRunResult, unavailable, (err as Error).message];
  }
  try {
    const out = await cl.database<apigen.DatabaseRunResult>(action, args);
    return [out, refusedServer, ""];
  } catch (err) {
    const [kind, msg] = classify(err as Error);
    return [{} as apigen.DatabaseRunResult, kind, msg];
  } finally {
    cl.close();
  }
}

patchClass(() => Server, "insertDatabaseRow", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.InsertDatabaseRowRequestObject,
): Promise<apigen.InsertDatabaseRowResponseObject> {
  // The generated router only hands the handler a decoded body when the
  // document requires one; Go dereferences it unconditionally.
  const [out, kind, msg] = await databaseWrite(this, protocol.DatabaseInsert, {
    table: request.table,
    values: request.body!.values,
  });
  if (msg === "") return out; // 200
  switch (kind) {
    case unavailable:
      return errorBody("service_unavailable", msg, null); // 503
    case refusedNotFound:
      return errorBody("not_found", msg, null); // 404
    case refusedConflict:
      return errorBody("conflict", msg, null); // 409
    case refusedInvalid:
      return errorBody("invalid_request", msg, null); // 400
  }
  return errorBody("server_error", msg, null); // 500
});

patchClass(() => Server, "updateDatabaseRow", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.UpdateDatabaseRowRequestObject,
): Promise<apigen.UpdateDatabaseRowResponseObject> {
  const [out, kind, msg] = await databaseWrite(this, protocol.DatabaseUpdate, {
    table: request.table,
    rowid: request.rowid,
    values: request.body!.values,
  });
  if (msg === "") return out; // 200
  switch (kind) {
    case unavailable:
      return errorBody("service_unavailable", msg, null); // 503
    case refusedNotFound:
      return errorBody("not_found", msg, null); // 404
    case refusedConflict:
      return errorBody("conflict", msg, null); // 409
    case refusedInvalid:
      return errorBody("invalid_request", msg, null); // 400
  }
  return errorBody("server_error", msg, null); // 500
});

patchClass(() => Server, "deleteDatabaseRow", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.DeleteDatabaseRowRequestObject,
): Promise<apigen.DeleteDatabaseRowResponseObject> {
  const [out, kind, msg] = await databaseWrite(this, protocol.DatabaseDelete, {
    table: request.table,
    rowid: request.rowid,
  });
  if (msg === "") return out; // 200
  switch (kind) {
    case unavailable:
      return errorBody("service_unavailable", msg, null); // 503
    case refusedNotFound:
      return errorBody("not_found", msg, null); // 404
    case refusedConflict:
      return errorBody("conflict", msg, null); // 409
    case refusedInvalid:
      return errorBody("invalid_request", msg, null); // 400
  }
  return errorBody("server_error", msg, null); // 500
});

patchClass(() => Server, "runDatabaseSQL", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.RunDatabaseSQLRequestObject,
): Promise<apigen.RunDatabaseSQLResponseObject> {
  const args: protocol.DatabaseArgs = { sql: request.body!.sql };
  if (request.body!.args !== undefined) {
    args.args = request.body!.args;
  }
  const [out, kind, msg] = await databaseWrite(this, protocol.DatabaseRun, args);
  if (msg === "") return out; // 200
  switch (kind) {
    case unavailable:
      return errorBody("service_unavailable", msg, null); // 503
    case refusedConflict:
      return errorBody("conflict", msg, null); // 409
    case refusedInvalid:
    case refusedNotFound:
      return errorBody("invalid_request", msg, null); // 400
  }
  return errorBody("server_error", msg, null); // 500
});
