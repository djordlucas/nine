// Ported from internal/api/handlers_processes.go.
//
// The process roster and the operator's control of it (docs/processes.md). The
// daemon decides what each action may do; its refusal text says why, and is
// mapped to a status here: an unknown process is 404, any other refusal 409.
//
// Go methods on *Server are ported as methods on Server by interface merging +
// prototype assignment (the sibling handlers_*.ts pattern). The apigen
// request/response types are hand-written stand-ins until the generated module
// lands (TS2307).
import * as apigen from "./apigen/api.gen.js"; // TS2307 until apigen lands
import * as protocol from "../protocol/index.js";
import { Server } from "./server.js";
import { errorBody, page } from "./strict.js";
import { paginate, type pageParams } from "./params.js";
import { patchClass } from "../util/patch.js";

declare module "./server.js" {
  interface Server {
    listProcesses(ctx: AbortSignal | undefined, request: apigen.ListProcessesRequestObject): Promise<apigen.ListProcessesResponseObject>;
    getProcess(ctx: AbortSignal | undefined, request: apigen.GetProcessRequestObject): Promise<apigen.GetProcessResponseObject>;
    startProcess(ctx: AbortSignal | undefined, request: apigen.StartProcessRequestObject): Promise<apigen.StartProcessResponseObject>;
    patchProcess(ctx: AbortSignal | undefined, request: apigen.PatchProcessRequestObject): Promise<apigen.PatchProcessResponseObject>;
    stopProcess(ctx: AbortSignal | undefined, request: apigen.StopProcessRequestObject): Promise<apigen.StopProcessResponseObject>;
    sendProcessMessage(ctx: AbortSignal | undefined, request: apigen.SendProcessMessageRequestObject): Promise<apigen.SendProcessMessageResponseObject>;
  }
}

patchClass(() => Server, "listProcesses", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.ListProcessesRequestObject,
): Promise<apigen.ListProcessesResponseObject> {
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
    const procs = await cl.listProcesses();
    const infos: apigen.ProcessInfo[] = procs.map((pr) => toProcessInfo(pr));
    const [data, pagination] = paginate(infos, p);
    return { data, pagination }; // 200
  } catch (err) {
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "getProcess", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.GetProcessRequestObject,
): Promise<apigen.GetProcessResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const pr = await cl.showProcess(request.id, 20);
    return toProcessInfo(pr); // 200
  } catch (err) {
    if (unknownProcess(err)) {
      return errorBody("not_found", (err as Error).message, { id: request.id }); // 404
    }
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

// The §2b editing surface: the agent database owns what a process runs once
// its block has seeded the row, and this patch is how the definition changes.
patchClass(() => Server, "patchProcess", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.PatchProcessRequestObject,
): Promise<apigen.PatchProcessResponseObject> {
  if (request.body == null) {
    return errorBody("invalid_request", "request body is required", null); // 400
  }
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const msg = await cl.updateProcess(request.id, request.body);
    return { id: request.id, message: msg }; // 200
  } catch (err) {
    if (unknownProcess(err)) {
      return errorBody("not_found", (err as Error).message, { id: request.id }); // 404
    }
    return errorBody("invalid_request", (err as Error).message, { id: request.id }); // 400
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "startProcess", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.StartProcessRequestObject,
): Promise<apigen.StartProcessResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const msg = await cl.controlProcess(request.id, "start");
    return { id: request.id, message: msg }; // 200
  } catch (err) {
    if (unknownProcess(err)) {
      return errorBody("not_found", (err as Error).message, { id: request.id }); // 404
    }
    return errorBody("conflict", (err as Error).message, { id: request.id }); // 409
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "stopProcess", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.StopProcessRequestObject,
): Promise<apigen.StopProcessResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const msg = await cl.controlProcess(request.id, "stop");
    return { id: request.id, message: msg }; // 200
  } catch (err) {
    if (unknownProcess(err)) {
      return errorBody("not_found", (err as Error).message, { id: request.id }); // 404
    }
    return errorBody("conflict", (err as Error).message, { id: request.id }); // 409
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "sendProcessMessage", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.SendProcessMessageRequestObject,
): Promise<apigen.SendProcessMessageResponseObject> {
  if (request.body == null || request.body.text.trim() === "") {
    return errorBody("invalid_request", "text is required", null); // 400
  }
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const msg = await cl.sendProcess(request.id, request.body.text);
    return { id: request.id, message: msg }; // 200
  } catch (err) {
    if (unknownProcess(err)) {
      return errorBody("not_found", (err as Error).message, { id: request.id }); // 404
    }
    return errorBody("conflict", (err as Error).message, { id: request.id }); // 409
  } finally {
    cl.close();
  }
});

// unknownProcess reports whether the daemon refused for an id no process has.
function unknownProcess(err: unknown): boolean {
  return err instanceof Error && err.message.includes("no such process");
}

// toProcessInfo converts one wire process row to the API representation.
export function toProcessInfo(p: protocol.ProcessInfo): apigen.ProcessInfo {
  const info: apigen.ProcessInfo = {
    id: p.id,
    tool: p.tool,
    trigger: p.trigger,
    mode: p.mode as apigen.ProcessInfoMode,
    state: p.state as apigen.ProcessInfoState,
    budget: {
      turns: p.budget_turns,
      turns_per_day: p.budget_turns_per_day,
      tokens: p.budget_tokens,
      tokens_per_day: p.budget_tokens_per_day,
      resets_at: optTime(p.budget_resets_at),
    },
    stopped_by: optString(p.stopped_by),
    stopped_at: optTime(p.stopped_at),
    session: optString(p.session),
    goal: optString(p.goal),
    report_to: optString(p.report_to),
    role: optString(p.role),
    last_error: optString(p.last_error),
    last_call_at: optTime(p.last_call_at),
    next_at: optTime(p.next_at),
  };
  if (p.attached) {
    info.attached = true;
  }
  if (p.generated) {
    info.generated = true;
  }
  if ((p.calls ?? 0) > 0) {
    info.calls = p.calls;
  }
  if ((p.cycles ?? 0) > 0) {
    info.cycles = p.cycles;
  }
  if ((p.failures ?? 0) > 0) {
    info.failures = p.failures;
  }
  if (p.recent && p.recent.length > 0) {
    const recent: apigen.ProcessActivity[] = [];
    for (const e of p.recent) {
      // at starts at the zero time (Go's unset time.Time) and is replaced when
      // the timestamp parses.
      const a: apigen.ProcessActivity = {
        at: new Date("0001-01-01T00:00:00Z"),
        outcome: e.outcome,
        detail: optString(e.detail),
      };
      const t = optTime(e.at);
      if (t !== undefined) {
        a.at = t;
      }
      recent.push(a);
    }
    info.recent = recent;
  }
  return info;
}

function optString(s: string | undefined): string | undefined {
  if (s == null || s === "") {
    return undefined;
  }
  return s;
}

// optTime parses an RFC 3339 time, undefined when it is empty or unreadable.
function optTime(s: string | undefined): Date | undefined {
  if (s == null || s === "") {
    return undefined;
  }
  const t = new Date(s); // Go time.Parse(time.RFC3339Nano, s)
  return Number.isNaN(t.getTime()) ? undefined : t;
}
