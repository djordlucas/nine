// Ported from internal/api/handlers_wasmtools.go.
//
// Generated (agent-written) Wasm tool endpoints (adr/wasm-agent-tools.md §6).
// Each maps onto one op of the daemon's wasm_tools verb.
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
    listGeneratedTools(ctx: AbortSignal | undefined, request: apigen.ListGeneratedToolsRequestObject): Promise<apigen.ListGeneratedToolsResponseObject>;
    getGeneratedTool(ctx: AbortSignal | undefined, request: apigen.GetGeneratedToolRequestObject): Promise<apigen.GetGeneratedToolResponseObject>;
    getGeneratedToolSource(ctx: AbortSignal | undefined, request: apigen.GetGeneratedToolSourceRequestObject): Promise<apigen.GetGeneratedToolSourceResponseObject>;
    runGeneratedTool(ctx: AbortSignal | undefined, request: apigen.RunGeneratedToolRequestObject): Promise<apigen.RunGeneratedToolResponseObject>;
    revokeGeneratedTool(ctx: AbortSignal | undefined, request: apigen.RevokeGeneratedToolRequestObject): Promise<apigen.RevokeGeneratedToolResponseObject>;
  }
}

// wasmToolsOp calls one wasm_tools op on the daemon and decodes the JSON reply.
// (Go takes the client as an interface so tests can stub it; the concrete type
// here is protocol.Client.)
async function wasmToolsOp(
  cl: Pick<protocol.Client, "wasmTools">,
  op: string,
  hash: string,
  input: string,
): Promise<unknown> {
  const text = await cl.wasmTools(op, hash, input);
  return JSON.parse(text);
}

patchClass(() => Server, "listGeneratedTools", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.ListGeneratedToolsRequestObject,
): Promise<apigen.ListGeneratedToolsResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let reply: {
      tools?: Array<{
        hash: string;
        format: string;
        size: number;
        author: string;
        created_at: string;
        revoked: boolean;
        runs: number;
      }>;
    } | null;
    try {
      reply = (await wasmToolsOp(cl, "list", "", "")) as typeof reply;
    } catch (err) {
      return errorBody("server_error", (err as Error).message, null); // 500
    }
    // A "null" reply decodes to the zero struct in Go and lists nothing.
    const data: apigen.GeneratedToolMeta[] = (reply?.tools ?? []).map((t) => ({
      hash: t.hash,
      format: t.format as apigen.GeneratedToolMetaFormat,
      size: t.size,
      author: t.author,
      created_at: t.created_at,
      revoked: t.revoked,
      runs: t.runs,
    }));
    return { data }; // 200
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "getGeneratedTool", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.GetGeneratedToolRequestObject,
): Promise<apigen.GetGeneratedToolResponseObject> {
  if (request.hash === "") {
    return errorBody("invalid_request", "missing tool hash", null); // 400
  }
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let text: string;
    try {
      text = await cl.wasmTools("get", request.hash, "");
    } catch (err) {
      const m = (err as Error).message;
      if (m.includes("bad tool hash")) {
        return errorBody("invalid_request", m, null); // 400
      }
      if (m.includes("no tool")) {
        return errorBody("not_found", m, null); // 404
      }
      return errorBody("server_error", m, null); // 500
    }
    let meta: apigen.GeneratedToolMeta;
    try {
      // A "null" reply decodes to the zero struct in Go (unmarshal of null is
      // a no-op), not an error.
      meta = (JSON.parse(text) ?? {}) as apigen.GeneratedToolMeta;
    } catch (err) {
      return errorBody("server_error", (err as Error).message, null); // 500
    }
    if (meta.format === "") {
      meta.format = apigen.Wasip1;
    }
    return meta; // 200
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "getGeneratedToolSource", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.GetGeneratedToolSourceRequestObject,
): Promise<apigen.GetGeneratedToolSourceResponseObject> {
  if (request.hash === "") {
    return errorBody("invalid_request", "missing tool hash", null); // 400
  }
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let text: string;
    try {
      text = await cl.wasmTools("source", request.hash, "");
    } catch (err) {
      const m = (err as Error).message;
      if (m.includes("bad tool hash")) {
        return errorBody("invalid_request", m, null); // 400
      }
      if (m.includes("no tool")) {
        return errorBody("not_found", m, null); // 404
      }
      return errorBody("server_error", m, null); // 500
    }
    let reply: { hash: string; source: string };
    try {
      reply = JSON.parse(text) as typeof reply;
    } catch (err) {
      return errorBody("server_error", (err as Error).message, null); // 500
    }
    return { hash: reply.hash, source: reply.source }; // 200
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "runGeneratedTool", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.RunGeneratedToolRequestObject,
): Promise<apigen.RunGeneratedToolResponseObject> {
  if (request.hash === "") {
    return errorBody("invalid_request", "missing tool hash", null); // 400
  }
  const input = request.body?.input ?? "";
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let text: string;
    try {
      text = await cl.wasmTools("run", request.hash, input);
    } catch (err) {
      const m = (err as Error).message;
      if (m.includes("bad tool hash")) {
        return errorBody("invalid_request", m, null); // 400
      }
      if (m.includes("no tool") || m.includes("revoked")) {
        return errorBody("not_found", m, null); // 404
      }
      return errorBody("server_error", m, null); // 500
    }
    let reply: { hash: string; output: string };
    try {
      reply = JSON.parse(text) as typeof reply;
    } catch (err) {
      return errorBody("server_error", (err as Error).message, null); // 500
    }
    return { hash: reply.hash, output: reply.output }; // 200
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "revokeGeneratedTool", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.RevokeGeneratedToolRequestObject,
): Promise<apigen.RevokeGeneratedToolResponseObject> {
  if (request.hash === "") {
    return errorBody("invalid_request", "missing tool hash", null); // 400
  }
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let text: string;
    try {
      text = await cl.wasmTools("revoke", request.hash, "");
    } catch (err) {
      const m = (err as Error).message;
      if (m.includes("bad tool hash")) {
        return errorBody("invalid_request", m, null); // 400
      }
      if (m.includes("no tool")) {
        return errorBody("not_found", m, null); // 404
      }
      return errorBody("server_error", m, null); // 500
    }
    let reply: { hash: string; revoked: boolean };
    try {
      reply = JSON.parse(text) as typeof reply;
    } catch (err) {
      return errorBody("server_error", (err as Error).message, null); // 500
    }
    return { hash: reply.hash, revoked: reply.revoked }; // 200
  } finally {
    cl.close();
  }
});
