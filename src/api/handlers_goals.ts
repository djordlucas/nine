// Ported from internal/api/handlers_goals.go.
//
// Goal and workflow endpoints.
//
// Go methods on *Server are ported as methods on Server by interface merging +
// prototype assignment (the sibling handlers_*.ts pattern). The apigen
// request/response types are hand-written stand-ins until the generated module
// lands (TS2307).
import * as apigen from "./apigen/api.gen.js"; // TS2307 until apigen lands
import * as protocol from "../protocol/index.js";
import { ConflictPrefix, GoalStatuses } from "../protocol/index.js";
import { parseCadence } from "../cron/cadence.js";
import { Server } from "./server.js";
import { errConflict, errNotFound, errorBody, page } from "./strict.js";
import { paginate, type pageParams } from "./params.js";
import { decodeList, toGoalInfo, toWorkflowInfo, type wireGoal, type wireWorkflow } from "./wire.js";
import { patchClass } from "../util/patch.js";

declare module "./server.js" {
  interface Server {
    listGoals(ctx: AbortSignal | undefined, request: apigen.ListGoalsRequestObject): Promise<apigen.ListGoalsResponseObject>;
    getGoal(ctx: AbortSignal | undefined, request: apigen.GetGoalRequestObject): Promise<apigen.GetGoalResponseObject>;
    createGoal(ctx: AbortSignal | undefined, request: apigen.CreateGoalRequestObject): Promise<apigen.CreateGoalResponseObject>;
    deleteGoal(ctx: AbortSignal | undefined, request: apigen.DeleteGoalRequestObject): Promise<apigen.DeleteGoalResponseObject>;
    setGoalStatus(ctx: AbortSignal | undefined, request: apigen.SetGoalStatusRequestObject): Promise<apigen.SetGoalStatusResponseObject>;
    updateGoal(ctx: AbortSignal | undefined, request: apigen.UpdateGoalRequestObject): Promise<apigen.UpdateGoalResponseObject>;
    listWorkflows(ctx: AbortSignal | undefined, request: apigen.ListWorkflowsRequestObject): Promise<apigen.ListWorkflowsResponseObject>;
    stopWorkflow(ctx: AbortSignal | undefined, request: apigen.StopWorkflowRequestObject): Promise<apigen.StopWorkflowResponseObject>;
    failWorkflow(ctx: AbortSignal | undefined, request: apigen.FailWorkflowRequestObject): Promise<apigen.FailWorkflowResponseObject>;
  }
}

// validGoalStatuses is the document's SetGoalStatusRequestStatus enum
// (openapi.yaml: active, paused, done, archived) — Go's
// request.Body.Status.Valid().
const validGoalStatuses: readonly string[] = ["active", "paused", "done", "archived"];

// goJSONType names a parsed JSON value the way Go's encoding/json error text
// does ("array", "number", …), for the decode-failure messages below.
function goJSONType(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v; // "string" | "number" | "boolean" | "object"
}

// asWireGoal is Go's json.Unmarshal(raw, &g): the value must be a JSON object
// to decode into the struct; anything else fails the unmarshal.
function asWireGoal(v: unknown): wireGoal | null {
  if (v === null || typeof v !== "object" || Array.isArray(v)) {
    return null;
  }
  return v as wireGoal;
}

patchClass(() => Server, "listGoals", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.ListGoalsRequestObject,
): Promise<apigen.ListGoalsResponseObject> {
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
    const raw = await cl.listGoals();
    const [rows, decErr] = decodeList<wireGoal>(raw, "goals");
    if (decErr !== null) {
      return errorBody("server_error", decErr.message, null); // 500
    }
    const goals = (rows ?? []).map((row) => toGoalInfo(row));
    const [data, pagination] = paginate(goals, p);
    return { data, pagination }; // 200
  } catch (err) {
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "getGoal", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.GetGoalRequestObject,
): Promise<apigen.GetGoalResponseObject> {
  if (request.id === "") {
    return errorBody("invalid_request", "missing goal id", null); // 400
  }

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    // The wire protocol exposes the goal list but no single-goal query, so
    // select from the list rather than adding a message type for one reader.
    const raw = await cl.listGoals();
    const [rows, decErr] = decodeList<wireGoal>(raw, "goals");
    if (decErr !== null) {
      return errorBody("server_error", decErr.message, null); // 500
    }
    for (const row of rows ?? []) {
      if (row.id === request.id) {
        return toGoalInfo(row); // 200
      }
    }
    return errorBody("not_found", "goal not found", { id: request.id }); // 404
  } catch (err) {
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

// createGoal creates a goal as the operator. The daemon runs it with the same
// standing as a [[agent]] block in nine.toml: the role gate on the agent tool
// goal_create decides which agents may start background work, and an
// authenticated API caller is not an agent.
patchClass(() => Server, "createGoal", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.CreateGoalRequestObject,
): Promise<apigen.CreateGoalResponseObject> {
  const body = request.body;
  if (body == null || body.description.trim() === "") {
    return errorBody("invalid_request", "description is required", null); // 400
  }
  const parentID = body.parent_id ?? "";
  const schedule = (body.schedule ?? "").trim();
  if (schedule !== "") {
    if (parentID !== "") {
      return errorBody(
        "invalid_request",
        "only a top-level goal recurs; a sub-goal is worked on in its parent's runs",
        null,
      ); // 400
    }
    try {
      parseCadence(schedule); // Go: cron.ParseCadence returns (_, _, err)
    } catch (err) {
      return errorBody("invalid_request", (err as Error).message, null); // 400
    }
  }

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const res = await cl.createGoal(body.description, parentID, schedule, (body.role ?? "").trim());
    // res.goal is the already-parsed JSON of the created goal row (Go: res.Goal
    // is json.RawMessage).
    const g = asWireGoal(res.goal);
    if (g === null) {
      return errorBody(
        "server_error",
        `decode created goal: json: cannot unmarshal ${goJSONType(res.goal)} into Go value of type api.wireGoal`,
        null,
      ); // 500
    }
    const out: apigen.CreateGoalResponse = {
      goal: toGoalInfo(g),
      pursue_session: res.pursue_session as apigen.CreateGoalResponsePursueSession,
    };
    // A top-level goal's session is the goal's own id (docs/goal-sessions.md),
    // whether or not the cap let it start; a sub-goal has none.
    if (parentID === "") {
      out.session_id = g.id;
    }
    return out; // 201
  } catch (err) {
    if (errNotFound(err)) {
      return errorBody("not_found", "parent goal not found", { parent_id: parentID }); // 404
    }
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "deleteGoal", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.DeleteGoalRequestObject,
): Promise<apigen.DeleteGoalResponseObject> {
  if (request.id === "") {
    return errorBody("invalid_request", "missing goal id", null); // 400
  }

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const res = await cl.deleteGoal(request.id);
    let msg = `deleted ${res.deleted.length} goal(s)`;
    if (res.session_stopped) {
      msg += "; its session was stopped and its history kept";
    }
    return { id: request.id, message: msg, deleted: res.deleted, session_stopped: res.session_stopped }; // 200
  } catch (err) {
    if (errConflict(err)) {
      // Strip the client's "daemon: " prefix and the protocol's conflict
      // sentinel, leaving the daemon's refusal text.
      let msg = (err as Error).message;
      if (msg.startsWith("daemon: ")) msg = msg.slice("daemon: ".length);
      if (msg.startsWith(ConflictPrefix)) msg = msg.slice(ConflictPrefix.length);
      return errorBody("conflict", msg, { id: request.id }); // 409
    }
    if (errNotFound(err)) {
      return errorBody("not_found", "goal not found", { id: request.id }); // 404
    }
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

// setGoalStatus sets a goal's status as the operator. The daemon validates the
// goal and the status; the request's enum is checked here too, so a typo is a
// 400 before it reaches the socket.
patchClass(() => Server, "setGoalStatus", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.SetGoalStatusRequestObject,
): Promise<apigen.SetGoalStatusResponseObject> {
  if (request.id === "") {
    return errorBody("invalid_request", "missing goal id", null); // 400
  }
  if (request.body == null || !validGoalStatuses.includes(request.body.status)) {
    return errorBody("invalid_request", "status must be one of " + GoalStatuses.join(", "), null); // 400
  }

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const raw = await cl.setGoalStatus(request.id, request.body.status); // already-parsed JSON (Go: json.RawMessage)
    const g = asWireGoal(raw);
    if (g === null) {
      return errorBody(
        "server_error",
        `decode goal: json: cannot unmarshal ${goJSONType(raw)} into Go value of type api.wireGoal`,
        null,
      ); // 500
    }
    return toGoalInfo(g); // 200
  } catch (err) {
    if (errNotFound(err)) {
      return errorBody("not_found", "goal not found", { id: request.id }); // 404
    }
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "updateGoal", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.UpdateGoalRequestObject,
): Promise<apigen.UpdateGoalResponseObject> {
  if (request.id === "") {
    return errorBody("invalid_request", "missing goal id", null); // 400
  }
  const body = request.body;
  if (body == null || (body.description == null && body.schedule == null && body.role == null)) {
    return errorBody("invalid_request", "nothing to change: pass description, schedule or role", null); // 400
  }
  if (body.description != null && body.description.trim() === "") {
    return errorBody("invalid_request", "description must not be empty", null); // 400
  }
  if (body.schedule != null && body.schedule.trim() !== "") {
    try {
      parseCadence(body.schedule);
    } catch (err) {
      return errorBody("invalid_request", (err as Error).message, null); // 400
    }
  }

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const raw = await cl.updateGoal(
      request.id,
      (body.description ?? "").trim(),
      (body.schedule ?? "").trim(),
      (body.role ?? "").trim(),
    );
    const g = asWireGoal(raw);
    if (g === null) {
      return errorBody("server_error", `decode goal: cannot unmarshal goal`, null); // 500
    }
    return toGoalInfo(g); // 200
  } catch (err) {
    if (errNotFound(err)) {
      return errorBody("not_found", "goal not found", { id: request.id }); // 404
    }
    return errorBody("invalid_request", (err as Error).message, { id: request.id }); // 400
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "listWorkflows", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.ListWorkflowsRequestObject,
): Promise<apigen.ListWorkflowsResponseObject> {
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
    const raw = await cl.listWorkflows();
    const [rows, decErr] = decodeList<wireWorkflow>(raw, "workflows");
    if (decErr !== null) {
      return errorBody("server_error", decErr.message, null); // 500
    }
    const workflows = (rows ?? []).map((row) => toWorkflowInfo(row));
    const [data, pagination] = paginate(workflows, p);
    return { data, pagination }; // 200
  } catch (err) {
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "stopWorkflow", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.StopWorkflowRequestObject,
): Promise<apigen.StopWorkflowResponseObject> {
  if (request.id === "") {
    return errorBody("invalid_request", "missing workflow id", null); // 400
  }

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    await cl.stopWorkflow(request.id);
    return { id: request.id, message: "workflow cancelled", status: "cancelled" }; // 200
  } catch (err) {
    if (errNotFound(err)) {
      return errorBody("not_found", "workflow not found", { id: request.id }); // 404
    }
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "failWorkflow", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.FailWorkflowRequestObject,
): Promise<apigen.FailWorkflowResponseObject> {
  if (request.id === "") {
    return errorBody("invalid_request", "missing workflow id", null); // 400
  }

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    await cl.failWorkflow(request.id, false);
    return { id: request.id, message: "workflow marked as failed", status: "failed" }; // 200
  } catch (err) {
    if (errNotFound(err)) {
      return errorBody("not_found", "workflow not found", { id: request.id }); // 404
    }
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});
