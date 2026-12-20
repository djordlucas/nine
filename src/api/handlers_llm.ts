// Ported from internal/api/handlers_llm.go.
//
// LlmComplete is the REST alias for the llm_complete tool
// (adr/agent-processes.md P2): for non-MCP external agents. The request enters
// the daemon's single LLM queue via a token-authenticated tool_call — the
// caller's bearer token (operator or scoped worker token) is forwarded so the
// daemon can authorize the call on a non-worker connection.
//
// Go's method on *Server is ported as a method on Server by interface merging +
// prototype assignment (the sibling handlers_*.ts pattern). The apigen
// request/response types are hand-written stand-ins until the generated module
// lands (TS2307).
import * as apigen from "./apigen/api.gen.js"; // TS2307 until apigen lands
import * as llm from "../llm/index.js";
import * as protocol from "../protocol/index.js";
import { Server, type Context } from "./server.js";
import { errorBody } from "./strict.js";
import { bearerTokenFrom } from "./auth_session.js";
import { patchClass } from "../util/patch.js";

declare module "./server.js" {
  interface Server {
    llmComplete(ctx: Context, request: apigen.LlmCompleteRequestObject): Promise<apigen.LlmCompleteResponseObject>;
  }
}

patchClass(() => Server, "llmComplete", async function (this: Server,
  ctx: Context,
  request: apigen.LlmCompleteRequestObject,
): Promise<apigen.LlmCompleteResponseObject> {
  if (request.body == null) {
    return errorBody("bad_request", "missing body", null); // 400
  }
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    // Go marshals the whole request body into the tool args; the value is
    // already a parsed JSON object here and is embedded raw on the wire.
    const out = await cl.callToolWithToken("llm_complete", request.body, bearerTokenFrom(ctx));
    let resp: llm.Response;
    try {
      resp = JSON.parse(out) as llm.Response;
    } catch (err) {
      return errorBody("internal_error", "bad llm_complete response: " + (err as Error).message, null); // 500
    }

    const apiResp: apigen.LLMCompleteResponse = {
      text: resp.text,
      stop_reason: resp.stopReason as apigen.LLMCompleteResponseStopReason,
      thinking_used: resp.thinkingUsed,
      usage: {
        input_tokens: resp.usage.inputTokens,
        output_tokens: resp.usage.outputTokens,
      },
    };
    if (resp.toolCalls && resp.toolCalls.length > 0) {
      apiResp.tool_calls = resp.toolCalls.map((tc) => ({ id: tc.ID, name: tc.Name }));
    }
    return apiResp; // 200
  } catch (err) {
    return errorBody("internal_error", (err as Error).message, null); // 500
  } finally {
    cl.close(); //nolint:errcheck
  }
});
