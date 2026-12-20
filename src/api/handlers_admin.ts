// Ported from internal/api/handlers_admin.go.
//
// The CLI-only operations the web UI needs (adr/web-ui.md §4): reflections,
// the whole session roster, and backup. Each goes through the daemon, which
// alone opens the store (API-A-1).
//
// Go methods on *Server are ported as methods on Server by interface merging +
// prototype assignment (the sibling handlers_*.ts pattern). The apigen
// request/response types are hand-written stand-ins until the generated module
// lands (TS2307).
import { open, type FileHandle } from "node:fs/promises";
import { pipeline } from "node:stream/promises";

import * as apigen from "./apigen/api.gen.js"; // TS2307 until apigen lands
import * as protocol from "../protocol/index.js";
import { removeTemp } from "../backup/backup.js";
import { log } from "../util/logger.js";
import { Server, type ResponseWriter } from "./server.js";
import { errNotFound, errorBody, page } from "./strict.js";
import { paginate, type pageParams } from "./params.js";
import { parseTime } from "./handlers_board.js";
import { patchClass } from "../util/patch.js";

declare module "./server.js" {
  interface Server {
    listReflections(ctx: AbortSignal | undefined, request: apigen.ListReflectionsRequestObject): Promise<apigen.ListReflectionsResponseObject>;
    listSessions(ctx: AbortSignal | undefined, request: apigen.ListSessionsRequestObject): Promise<apigen.ListSessionsResponseObject>;
    getSession(ctx: AbortSignal | undefined, request: apigen.GetSessionRequestObject): Promise<apigen.GetSessionResponseObject>;
    deleteSession(ctx: AbortSignal | undefined, request: apigen.DeleteSessionRequestObject): Promise<apigen.DeleteSessionResponseObject>;
    getBackup(ctx: AbortSignal | undefined, request: apigen.GetBackupRequestObject): Promise<apigen.GetBackupResponseObject>;
  }
}

// selfReflectionAgent is the daemon's own reflecting session, the default of
// `nine reflections`.
export const selfReflectionAgent = "self-reflection";

patchClass(() => Server, "listReflections", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.ListReflectionsRequestObject,
): Promise<apigen.ListReflectionsResponseObject> {
  let agent = selfReflectionAgent;
  if (request.params.agent != null && request.params.agent !== "") {
    agent = request.params.agent;
  }
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let events: protocol.JournalEvent[];
    try {
      events = await cl.sessionEvents(agent, 0);
    } catch (err) {
      // A session with no journal has reflected nothing yet.
      if (errNotFound(err)) {
        return { agent, data: [] }; // 200
      }
      return errorBody("server_error", (err as Error).message, null); // 500
    }
    return { agent, data: reflectionsOf(events) }; // 200
  } catch (err) {
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

// reflectionsOf keeps what each turn concluded: a turn_end with a result and no
// error, as `nine reflections` prints them.
export function reflectionsOf(events: protocol.JournalEvent[]): apigen.Reflection[] {
  const out: apigen.Reflection[] = [];
  for (const e of events) {
    if (e.type !== "turn_end") {
      continue;
    }
    // Go: json.Unmarshal(e.Payload, &p) into struct{Result, Error string} —
    // anything but a JSON object with string fields fails the unmarshal and is
    // skipped.
    const pl = e.payload;
    if (pl === null || typeof pl !== "object" || Array.isArray(pl)) {
      continue;
    }
    const p = pl as { result?: unknown; error?: unknown };
    if (
      (p.result !== undefined && typeof p.result !== "string") ||
      (p.error !== undefined && typeof p.error !== "string")
    ) {
      continue;
    }
    const result = (p.result ?? "") as string;
    const error = (p.error ?? "") as string;
    if (error !== "" || result === "") {
      continue;
    }
    out.push({ at: parseTime(e.ts), turn: e.turn, text: result });
  }
  return out;
}

// toSessionInfo converts one wire session row to the API representation. The
// count/flag fields are always present in the Go response (ptr to the zero
// value), so an absent wire field coalesces to the zero value here.
export function toSessionInfo(si: protocol.SessionInfo): apigen.SessionInfo {
  const out: apigen.SessionInfo = {
    id: si.id,
    status: si.status,
    age_seconds: si.age_seconds,
  };
  if (si.name) {
    out.name = si.name;
  }
  out.events = si.events ?? 0;
  out.protected = si.protected ?? false;
  out.attached = si.attached ?? false;
  return out;
}

patchClass(() => Server, "listSessions", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.ListSessionsRequestObject,
): Promise<apigen.ListSessionsResponseObject> {
  const [p, pageErr] = page(request.params.limit, request.params.offset);
  if (pageErr !== null) {
    return errorBody("invalid_request", pageErr.message, null); // 400
  }
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const sessions = await cl.listSessions();
    const infos: apigen.SessionInfo[] = sessions.map((si) => toSessionInfo(si));
    const [data, pagination] = paginate(infos, p);
    return { data, pagination }; // 200
  } catch (err) {
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

// findSession returns the session with exactly id. The daemon resolves a
// prefix, which suits a person typing at a terminal; over HTTP, and before a
// delete above all, only the exact id may match. Throws when the roster read
// fails; resolves to [null, false] when no session matches.
async function findSession(cl: protocol.Client, id: string): Promise<[protocol.SessionInfo | null, boolean]> {
  const sessions = await cl.listSessions();
  for (const si of sessions) {
    if (si.id === id) {
      return [si, true];
    }
  }
  return [null, false];
}

patchClass(() => Server, "getSession", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.GetSessionRequestObject,
): Promise<apigen.GetSessionResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let found: [protocol.SessionInfo | null, boolean];
    try {
      found = await findSession(cl, request.id);
    } catch (err) {
      return errorBody("server_error", (err as Error).message, null); // 500
    }
    const [si, ok] = found;
    if (!ok || si === null) {
      return errorBody("not_found", "session not found", { id: request.id }); // 404
    }
    return toSessionInfo(si); // 200
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "deleteSession", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.DeleteSessionRequestObject,
): Promise<apigen.DeleteSessionResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let found: [protocol.SessionInfo | null, boolean];
    try {
      found = await findSession(cl, request.id);
    } catch (err) {
      return errorBody("server_error", (err as Error).message, null); // 500
    }
    const [, ok] = found;
    if (!ok) {
      return errorBody("not_found", "session not found", { id: request.id }); // 404
    }
    const msg = await cl.deleteSession(request.id);
    return { id: request.id, message: msg }; // 200
  } catch (err) {
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "getBackup", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.GetBackupRequestObject,
): Promise<apigen.GetBackupResponseObject> {
  const withWorkspace = request.params.with != null && request.params.with === apigen.Workspace;
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let res: protocol.BackupResult;
    try {
      res = await cl.backup(withWorkspace);
    } catch (err) {
      if (withWorkspace && (err as Error).message.includes("no workspace")) {
        return errorBody("invalid_request", (err as Error).message, null); // 400
      }
      return errorBody("server_error", (err as Error).message, null); // 500
    }
    let f: FileHandle;
    try {
      f = await open(res.path, "r"); // os.Open
    } catch (err) {
      await removeTemp(res.path).catch(() => {}); //nolint:errcheck
      return errorBody("server_error", `open the snapshot: ${(err as Error).message}`, null); // 500
    }
    return new backupDownload(f, res);
  } finally {
    cl.close();
  }
});

// backupDownload streams the daemon's snapshot and removes it afterwards. It
// answers in place of the generated response so it can lift the server's
// write timeout first: a workspace archive can take longer to send than any
// request is allowed to.
export class backupDownload {
  constructor(
    private file: FileHandle,
    private res: protocol.BackupResult,
  ) {}

  // visit is the generated VisitGetBackupResponse: the router hands the
  // response writer to it in place of the JSON response.
  async visit(w: ResponseWriter): Promise<void> {
    try {
      // Go: http.NewResponseController(w).SetWriteDeadline(time.Time{}) —
      // clear the write deadline. Node's equivalent is res.setTimeout(0).
      try {
        w.raw?.setTimeout(0);
      } catch (err) {
        log.debug("backup: lift write deadline", "err", err);
      }
      w.header.set("Content-Type", "application/octet-stream");
      w.header.set("Content-Length", String(this.res.bytes));
      w.header.set("Content-Disposition", `attachment; filename="${this.res.name}"`); // Go %q
      w.header.set("Cache-Control", "no-store");
      w.writeHeader(200);
      if (w.raw) {
        await pipeline(this.file.createReadStream(), w.raw); // io.Copy(w, b.file)
      }
    } finally {
      await this.file.close().catch(() => {}); //nolint:errcheck
      try {
        await removeTemp(this.res.path);
      } catch (err) {
        log.warn("backup: remove the snapshot", "path", this.res.path, "err", err);
      }
    }
  }
}
