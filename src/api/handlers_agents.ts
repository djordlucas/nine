// Ported from internal/api/handlers_agents.go.
//
// Stored agents (adr/agents-concept.md A5, phase 1): REST over the daemon's
// agent_* wire verbs. The daemon owns validation; its refusal text maps here —
// unknown agent 404, validation refusals 400.
//
// Go methods on *Server are ported as methods on Server by interface merging +
// prototype assignment (the pattern of src/runtime and the sibling handlers_*.ts
// files). The apigen request/response types are hand-written stand-ins until the
// generated module lands (TS2307); wire structs keep their json tag names.
import { Buffer } from "node:buffer";

import * as apigen from "./apigen/api.gen.js"; // TS2307 until apigen lands
import * as protocol from "../protocol/index.js";
import { Server } from "./server.js";
import { errNotFound, errorBody, page } from "./strict.js";
import { paginate, type pageParams } from "./params.js";
import { parseTime } from "./handlers_board.js";
import { patchClass } from "../util/patch.js";

declare module "./server.js" {
  interface Server {
    listAgents(ctx: AbortSignal | undefined, request: apigen.ListAgentsRequestObject): Promise<apigen.ListAgentsResponseObject>;
    createAgent(ctx: AbortSignal | undefined, request: apigen.CreateAgentRequestObject): Promise<apigen.CreateAgentResponseObject>;
    getAgent(ctx: AbortSignal | undefined, request: apigen.GetAgentRequestObject): Promise<apigen.GetAgentResponseObject>;
    updateAgent(ctx: AbortSignal | undefined, request: apigen.UpdateAgentRequestObject): Promise<apigen.UpdateAgentResponseObject>;
    deleteAgent(ctx: AbortSignal | undefined, request: apigen.DeleteAgentRequestObject): Promise<apigen.DeleteAgentResponseObject>;
    importAgent(ctx: AbortSignal | undefined, request: apigen.ImportAgentRequestObject): Promise<apigen.ImportAgentResponseObject>;
    exportAgent(ctx: AbortSignal | undefined, request: apigen.ExportAgentRequestObject): Promise<apigen.ExportAgentResponseObject>;
    approveAgent(ctx: AbortSignal | undefined, request: apigen.ApproveAgentRequestObject): Promise<apigen.ApproveAgentResponseObject>;
    agentGrants(ctx: AbortSignal | undefined, request: apigen.AgentGrantsRequestObject): Promise<apigen.AgentGrantsResponseObject>;
    getAgentLoop(ctx: AbortSignal | undefined, request: apigen.GetAgentLoopRequestObject): Promise<apigen.GetAgentLoopResponseObject>;
    adoptAgentLoop(ctx: AbortSignal | undefined, request: apigen.AdoptAgentLoopRequestObject): Promise<apigen.AdoptAgentLoopResponseObject>;
    rollbackAgentLoop(ctx: AbortSignal | undefined, request: apigen.RollbackAgentLoopRequestObject): Promise<apigen.RollbackAgentLoopResponseObject>;
    writeAgentLoop(ctx: AbortSignal | undefined, request: apigen.WriteAgentLoopRequestObject): Promise<apigen.WriteAgentLoopResponseObject>;
    runAgent(ctx: AbortSignal | undefined, request: apigen.RunAgentRequestObject): Promise<apigen.RunAgentResponseObject>;
  }
}

// toAPIAgent converts a wire agent to the API representation. The daemon's
// self_model/reflection raw JSON fields are already-parsed values here
// (json.RawMessage → unknown); Go's unmarshal-into-map succeeds only for JSON
// objects, so only plain objects pass through.
export function toAPIAgent(a: protocol.Agent): apigen.Agent {
  const def: apigen.AgentDefinition = { name: a.definition.name };
  if (a.definition.role) {
    def.role = a.definition.role;
  }
  if (a.definition.skills && a.definition.skills.length > 0) {
    def.skills = a.definition.skills;
  }
  const sm = a.definition.self_model;
  if (sm !== undefined && sm !== null && typeof sm === "object" && !Array.isArray(sm)) {
    def.self_model = sm as Record<string, unknown>;
  }
  const rf = a.definition.reflection;
  if (rf !== undefined && rf !== null && typeof rf === "object" && !Array.isArray(rf)) {
    def.reflection = rf as Record<string, unknown>;
  }
  if (a.definition.context) {
    def.context = a.definition.context as apigen.AgentDefinitionContext;
  }
  return {
    id: a.id,
    version: a.version,
    status: a.status as apigen.AgentStatus,
    definition: def,
    created_at: parseTime(a.created_at),
    updated_at: parseTime(a.updated_at),
  };
}

// toWireDefinition converts the API create body to the wire definition. The
// free-form fields pass through as parsed values: JSON.stringify re-embeds them
// raw on the wire, same as Go's json.Marshal into json.RawMessage.
export function toWireDefinition(d: apigen.AgentDefinition): protocol.AgentDefinition {
  const out: protocol.AgentDefinition = { name: d.name };
  if (d.role != null) {
    out.role = d.role;
  }
  if (d.skills != null) {
    out.skills = d.skills;
  }
  if (d.self_model != null) {
    out.self_model = d.self_model;
  }
  if (d.reflection != null) {
    out.reflection = d.reflection;
  }
  if (d.context != null) {
    out.context = d.context as string;
  }
  return out;
}

patchClass(() => Server, "listAgents", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.ListAgentsRequestObject,
): Promise<apigen.ListAgentsResponseObject> {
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
    const agents = await cl.agentList();
    const infos: apigen.Agent[] = agents.map((a) => toAPIAgent(a));
    const [data, pagination] = paginate(infos, p);
    return { data, pagination }; // 200
  } catch (err) {
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "createAgent", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.CreateAgentRequestObject,
): Promise<apigen.CreateAgentResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    if (request.body == null) {
      return errorBody("invalid_request", "request body is required", null); // 400
    }
    const a = await cl.agentCreate(toWireDefinition(request.body));
    return toAPIAgent(a); // 200
  } catch (err) {
    return errorBody("invalid_request", (err as Error).message, null); // 400
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "getAgent", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.GetAgentRequestObject,
): Promise<apigen.GetAgentResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const a = await cl.agentGet(request.id);
    return toAPIAgent(a); // 200
  } catch (err) {
    if (errNotFound(err)) {
      return errorBody("not_found", (err as Error).message, { id: request.id }); // 404
    }
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "updateAgent", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.UpdateAgentRequestObject,
): Promise<apigen.UpdateAgentResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    if (request.body == null) {
      return errorBody("invalid_request", "request body is required", null); // 400
    }
    const patch: Record<string, unknown> = {};
    const b = request.body;
    if (b.name != null) {
      patch["name"] = b.name;
    }
    if (b.role != null) {
      patch["role"] = b.role;
    }
    if (b.skills != null) {
      patch["skills"] = b.skills;
    }
    if (b.self_model != null) {
      patch["self_model"] = b.self_model;
    }
    if (b.reflection != null) {
      patch["reflection"] = b.reflection;
    }
    if (b.context != null) {
      patch["context"] = b.context;
    }
    const a = await cl.agentUpdate(request.id, patch);
    return toAPIAgent(a); // 200
  } catch (err) {
    if (errNotFound(err)) {
      return errorBody("not_found", (err as Error).message, { id: request.id }); // 404
    }
    return errorBody("invalid_request", (err as Error).message, null); // 400
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "deleteAgent", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.DeleteAgentRequestObject,
): Promise<apigen.DeleteAgentResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    await cl.agentDelete(request.id);
    return { id: request.id, deleted: true }; // 200
  } catch (err) {
    if (errNotFound(err)) {
      return errorBody("not_found", (err as Error).message, { id: request.id }); // 404
    }
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "importAgent", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.ImportAgentRequestObject,
): Promise<apigen.ImportAgentResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    if (request.body == null || request.body.tar_base64 === "") {
      return errorBody("invalid_request", "request body with tar_base64 is required", null); // 400
    }
    let tarBytes: Uint8Array;
    try {
      tarBytes = decodeBase64(request.body.tar_base64);
    } catch (err) {
      return errorBody("invalid_request", "tar_base64 is not base64: " + (err as Error).message, null); // 400
    }
    const a = await cl.agentImport(tarBytes);
    return toAPIAgent(a); // 200
  } catch (err) {
    return errorBody("invalid_request", (err as Error).message, null); // 400
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "exportAgent", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.ExportAgentRequestObject,
): Promise<apigen.ExportAgentResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const res = await cl.agentExport(request.id);
    return { filename: res.filename, tar_base64: res.tar_base64 }; // 200
  } catch (err) {
    if (errNotFound(err)) {
      return errorBody("not_found", (err as Error).message, { id: request.id }); // 404
    }
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "approveAgent", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.ApproveAgentRequestObject,
): Promise<apigen.ApproveAgentResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const a = await cl.agentApprove(request.id);
    return toAPIAgent(a); // 200
  } catch (err) {
    if (errNotFound(err)) {
      return errorBody("not_found", (err as Error).message, { id: request.id }); // 404
    }
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

// agentGrants applies an operator's per-agent grant decision (§2d): the
// workspace capability's grant/deny/revoke over grants_decide with an
// agent_id. The daemon's refusal (an unknown action) is the caller's mistake,
// so it is a 400 like the request-based decision verb's are.
patchClass(() => Server, "agentGrants", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.AgentGrantsRequestObject,
): Promise<apigen.AgentGrantsResponseObject> {
  if (request.id === "") {
    return errorBody("invalid_request", "missing id", null); // 400
  }
  if (request.body == null) {
    return errorBody("invalid_request", "missing body", null); // 400
  }
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const message = await cl.decideCapabilityAgent(request.id, request.body.action);
    return { message }; // 200
  } catch (err) {
    return errorBody("invalid_request", (err as Error).message, null); // 400
  } finally {
    cl.close();
  }
});

// The loop verbs (adr/agent-db-consolidation.md §2): read the agent's loop
// description, adopt a blob (probation first), roll back. Over the wire like
// every agent verb; the daemon owns validation and its refusal text maps 400.
patchClass(() => Server, "getAgentLoop", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.GetAgentLoopRequestObject,
): Promise<apigen.GetAgentLoopResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    return (await cl.agentLoopGet(request.id)) as apigen.AgentLoop; // 200
  } catch (err) {
    if (errNotFound(err)) {
      return errorBody("not_found", (err as Error).message, { id: request.id }); // 404
    }
    return errorBody("invalid_request", (err as Error).message, null); // 400
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "adoptAgentLoop", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.AdoptAgentLoopRequestObject,
): Promise<apigen.AdoptAgentLoopResponseObject> {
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
    const message = await cl.agentLoopAdopt(request.id, request.body);
    return { message }; // 200
  } catch (err) {
    if (errNotFound(err)) {
      return errorBody("not_found", (err as Error).message, { id: request.id }); // 404
    }
    return errorBody("invalid_request", (err as Error).message, null); // 400
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "rollbackAgentLoop", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.RollbackAgentLoopRequestObject,
): Promise<apigen.RollbackAgentLoopResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const message = await cl.agentLoopRollback(request.id);
    return { message }; // 200
  } catch (err) {
    if (errNotFound(err)) {
      return errorBody("not_found", (err as Error).message, { id: request.id }); // 404
    }
    return errorBody("invalid_request", (err as Error).message, null); // 400
  } finally {
    cl.close();
  }
});

// Loop authoring over REST (§2): JS source in, a compiled blob adopted into
// probation out. The operator path is the review; the compile is the
// daemon-side Javy toolchain.
patchClass(() => Server, "writeAgentLoop", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.WriteAgentLoopRequestObject,
): Promise<apigen.WriteAgentLoopResponseObject> {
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
    const message = await cl.agentLoopWrite(request.id, request.body);
    return { message }; // 200
  } catch (err) {
    if (errNotFound(err)) {
      return errorBody("not_found", (err as Error).message, { id: request.id }); // 404
    }
    return errorBody("invalid_request", (err as Error).message, null); // 400
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "runAgent", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.RunAgentRequestObject,
): Promise<apigen.RunAgentResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const interactive = request.body?.interactive === true;
    const res = await cl.agentRun(request.id, interactive);
    const out: apigen.AgentRunResult = { agent_id: res.agent_id, conversation_id: res.conversation_id };
    if (res.role) {
      out.role = res.role;
    }
    return out; // 200
  } catch (err) {
    if (errNotFound(err)) {
      return errorBody("not_found", (err as Error).message, { id: request.id }); // 404
    }
    return errorBody("invalid_request", (err as Error).message, null); // 400
  } finally {
    cl.close();
  }
});

// decodeBase64 is Go's base64.StdEncoding.DecodeString: strict about the
// alphabet and padding, and the error names the first offending byte. Node's
// Buffer.from(_, "base64") is lenient, so the check runs first.
export function decodeBase64(s: string): Uint8Array {
  const padded = s.length % 4 === 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x3d) {
      // '=' is legal only as padding in the last two positions of a
      // length-multiple-of-4 input.
      if (padded && i >= s.length - 2) continue;
      throw new Error(`illegal base64 data at input byte ${i}`);
    }
    const ok =
      (c >= 0x41 && c <= 0x5a) || // A-Z
      (c >= 0x61 && c <= 0x7a) || // a-z
      (c >= 0x30 && c <= 0x39) || // 0-9
      c === 0x2b || // +
      c === 0x2f; // /
    if (!ok) throw new Error(`illegal base64 data at input byte ${i}`);
  }
  if (!padded) throw new Error(`illegal base64 data at input byte ${4 * Math.floor(s.length / 4)}`);
  return new Uint8Array(Buffer.from(s, "base64"));
}
