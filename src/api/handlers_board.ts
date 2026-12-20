// Ported from internal/api/handlers_board.go.
//
// The operator's board CRUD (adr/orchestrator-board.md §2.6): REST over the
// daemon's board_* wire verbs. The daemon decides what each action may do;
// its refusal text maps here — unknown task 404, other refusals 400/409.
//
// Go methods on *Server are ported as methods on Server by interface merging +
// prototype assignment (the sibling handlers_*.ts pattern). The apigen
// request/response types are hand-written stand-ins until the generated module
// lands (TS2307); wire structs keep their json tag names, time.Time is Date.
import * as apigen from "./apigen/api.gen.js"; // TS2307 until apigen lands
import * as protocol from "../protocol/index.js";
import { Server } from "./server.js";
import { errorBody, page } from "./strict.js";
import { paginate, type pageParams } from "./params.js";
import { patchClass } from "../util/patch.js";

declare module "./server.js" {
  interface Server {
    listBoardTasks(ctx: AbortSignal | undefined, request: apigen.ListBoardTasksRequestObject): Promise<apigen.ListBoardTasksResponseObject>;
    getBoardTask(ctx: AbortSignal | undefined, request: apigen.GetBoardTaskRequestObject): Promise<apigen.GetBoardTaskResponseObject>;
    createBoardTask(ctx: AbortSignal | undefined, request: apigen.CreateBoardTaskRequestObject): Promise<apigen.CreateBoardTaskResponseObject>;
    updateBoardTask(ctx: AbortSignal | undefined, request: apigen.UpdateBoardTaskRequestObject): Promise<apigen.UpdateBoardTaskResponseObject>;
    deleteBoardTask(ctx: AbortSignal | undefined, request: apigen.DeleteBoardTaskRequestObject): Promise<apigen.DeleteBoardTaskResponseObject>;
  }
}

// zeroTime is Go's zero time.Time, which marshals as "0001-01-01T00:00:00Z".
const zeroTime = new Date("0001-01-01T00:00:00Z");

// parseTime reads an RFC 3339Nano timestamp; an unreadable one yields the zero
// time rather than an error, so one bad row does not fail the whole response.
export function parseTime(s: string): Date {
  const t = new Date(s); // Go time.Parse(time.RFC3339Nano, s)
  return Number.isNaN(t.getTime()) ? zeroTime : t;
}

// ptrTime is parseTime's result as an optional field: the zero time becomes
// absent rather than a year-1 timestamp on the wire.
export function ptrTime(t: Date): Date | undefined {
  if (t.getTime() === zeroTime.getTime()) {
    return undefined;
  }
  return t;
}

// toAPITask converts a wire board task to the API representation.
export function toAPITask(t: protocol.BoardTask): apigen.BoardTask {
  const out: apigen.BoardTask = {
    id: t.id,
    title: t.title,
    posted_by: t.posted_by,
    status: t.status as apigen.BoardTaskStatus,
    source: t.source as apigen.BoardTaskSource,
    depth: t.depth,
    created_at: parseTime(t.created_at),
    updated_at: parseTime(t.updated_at),
  };
  if (t.role) {
    out.role = t.role;
  }
  if (t.spec) {
    out.spec = t.spec;
  }
  out.priority = t.priority; // Go: ptr(t.Priority) — always present, even 0
  if (t.claimed_by) {
    out.claimed_by = t.claimed_by;
  }
  if (t.result) {
    out.result = t.result;
  }
  if (t.claimed_at) {
    const at = ptrTime(parseTime(t.claimed_at));
    if (at !== undefined) out.claimed_at = at;
  }
  if (t.finished_at) {
    const at = ptrTime(parseTime(t.finished_at));
    if (at !== undefined) out.finished_at = at;
  }
  return out;
}

patchClass(() => Server, "listBoardTasks", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.ListBoardTasksRequestObject,
): Promise<apigen.ListBoardTasksResponseObject> {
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
    let status = "";
    if (request.params.status != null) {
      status = request.params.status;
      if (status !== "" && !validStatusParam(request.params.status)) {
        return errorBody("invalid_request", "unknown status " + status, null); // 400
      }
    }
    const tasks = await cl.boardList(status);
    const infos: apigen.BoardTask[] = tasks.map((t) => toAPITask(t));
    const [data, pagination] = paginate(infos, p);
    return { data, pagination }; // 200
  } catch (err) {
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

function validStatusParam(s: apigen.ListBoardTasksParamsStatus): boolean {
  switch (s as apigen.BoardTaskStatus) {
    case "queued":
    case "running":
    case "done":
    case "failed":
    case "cancelled":
      return true;
  }
  return false;
}

patchClass(() => Server, "getBoardTask", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.GetBoardTaskRequestObject,
): Promise<apigen.GetBoardTaskResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const t = await cl.boardGet(request.id);
    return toAPITask(t); // 200
  } catch (err) {
    if ((err as Error).message.includes("not found")) {
      return errorBody("not_found", (err as Error).message, { id: request.id }); // 404
    }
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "createBoardTask", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.CreateBoardTaskRequestObject,
): Promise<apigen.CreateBoardTaskResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const body = request.body;
    if (body == null || body.title.trim() === "") {
      return errorBody("invalid_request", "title is required", null); // 400
    }
    const spec = body.spec ?? "";
    const priority = body.priority ?? 0;
    const role = body.role ?? "";
    const postedBy = body.posted_by ?? "";
    const t = await cl.boardCreate(body.title, spec, role, priority, postedBy);
    return toAPITask(t); // 200
  } catch (err) {
    return errorBody("invalid_request", (err as Error).message, null); // 400
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "updateBoardTask", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.UpdateBoardTaskRequestObject,
): Promise<apigen.UpdateBoardTaskResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const patch: Record<string, unknown> = {};
    const body = request.body;
    if (body != null) {
      if (body.title != null) {
        patch["title"] = body.title;
      }
      if (body.spec != null) {
        patch["spec"] = body.spec;
      }
      if (body.result != null) {
        patch["result"] = body.result;
      }
      if (body.status != null) {
        patch["status"] = body.status;
      }
      if (body.clear_claim === true) {
        patch["clear_claim"] = true;
      }
      if (body.priority != null) {
        patch["priority"] = body.priority;
      }
      if (body.role != null) {
        patch["role"] = body.role;
      }
    }
    if (Object.keys(patch).length === 0) {
      return errorBody("invalid_request", "nothing to update", { id: request.id }); // 400
    }
    const t = await cl.boardUpdate(request.id, patch);
    return toAPITask(t); // 200
  } catch (err) {
    const m = (err as Error).message;
    if (m.includes("not found")) {
      return errorBody("not_found", m, { id: request.id }); // 404
    }
    if (m.includes("unknown status")) {
      return errorBody("invalid_request", m, { id: request.id }); // 400
    }
    return errorBody("conflict", m, { id: request.id }); // 409
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "deleteBoardTask", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.DeleteBoardTaskRequestObject,
): Promise<apigen.DeleteBoardTaskResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    await cl.boardDelete(request.id);
    return { id: request.id, message: "deleted " + request.id }; // 200
  } catch (err) {
    if ((err as Error).message.includes("not found")) {
      return errorBody("not_found", (err as Error).message, { id: request.id }); // 404
    }
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});
