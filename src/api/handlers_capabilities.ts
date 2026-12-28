// Ported from internal/api/handlers_capabilities.go.
//
// Capability endpoints: the generated-tool ceiling, and the agent's requests to
// widen it (the removed sandboxed tier (adr/modular_nine.md 9.10)).
//
// Both go over the wire protocol to the daemon rather than reading the store
// directly, for the reason every other endpoint does: an approval must apply to the
// daemon that is running the agents, and only that process can install a new ceiling
// on its live tool host.
//
// Go methods on *Server are ported as methods on Server by interface merging +
// prototype assignment (the sibling handlers_*.ts pattern). The apigen
// request/response types are hand-written stand-ins until the generated module
// lands (TS2307).
import * as apigen from "./apigen/api.gen.js"; // TS2307 until apigen lands
import * as protocol from "../protocol/index.js";
import { Server } from "./server.js";
import { errorBody } from "./strict.js";
import { patchClass } from "../util/patch.js";

declare module "./server.js" {
  interface Server {
    listCapabilities(ctx: AbortSignal | undefined, request: apigen.ListCapabilitiesRequestObject): Promise<apigen.ListCapabilitiesResponseObject>;
    decideCapability(ctx: AbortSignal | undefined, request: apigen.DecideCapabilityRequestObject): Promise<apigen.DecideCapabilityResponseObject>;
  }
}

patchClass(() => Server, "listCapabilities", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.ListCapabilitiesRequestObject,
): Promise<apigen.ListCapabilitiesResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const state = await cl.listCapabilities();

    const grants: apigen.CapabilityGrant[] = state.grants.map((g) => ({
      id: g.id,
      source: g.source,
      capability: g.capability,
      agent_id: optional(g.agent_id),
      params: optional(g.params),
      request_id: optional(g.request_id),
      created_at: optional(g.created_at),
    }));
    const requests: apigen.CapabilityRequest[] = state.requests.map((r) => ({
      id: r.id,
      agent_id: optional(r.agent_id),
      tool_name: optional(r.tool_name),
      capability: r.capability,
      params: optional(r.params),
      reason: optional(r.reason),
      status: r.status,
      created_at: optional(r.created_at),
      decided_at: optional(r.decided_at),
    }));

    return { grants, requests }; // 200
  } catch (err) {
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "decideCapability", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.DecideCapabilityRequestObject,
): Promise<apigen.DecideCapabilityResponseObject> {
  if (request.id === "") {
    return errorBody("invalid_request", "missing id", null); // 400
  }
  if (request.body == null) {
    return errorBody("invalid_request", "missing body", null); // 400
  }
  const action = request.body.action;

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const message = await cl.decideCapability(request.id, action);
    return { message }; // 200
  } catch (err) {
    // An unknown action, an already-settled request and an unrevocable grant are
    // all the caller's mistake, not the server's — they are reported as 400 so a
    // client can distinguish them from a daemon that failed.
    return errorBody("invalid_request", (err as Error).message, null); // 400
  } finally {
    cl.close();
  }
});

// optional returns s, or undefined when s is empty, for the generated
// structs' optional string fields (Go: a nil *string).
export function optional(s: string | undefined): string | undefined {
  if (s == null || s === "") {
    return undefined;
  }
  return s;
}
