import { describe, expect, it } from "vitest";
import { TypeListTools, TypeToolCall } from "../protocol/types.js";
import { mcpPath } from "./handlers_mcp.js";
import { apiServerAt, doReq, errReply, scriptedDaemon, textReply } from "./helpers.test.js";

// Port of internal/api/handlers_mcp_test.go: /api/v1/mcp serves the daemon's
// roster as MCP streamable HTTP, driven with JSON-RPC over HTTP the way an
// external MCP client would.

// mcpPost sends one JSON-RPC request to the MCP endpoint.
function mcpPost(base: string, body: string, headers: Record<string, string> = {}) {
  return doReq(base, "POST", mcpPath, body, {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...headers,
  });
}

// rpcBody extracts the JSON-RPC response object from a plain-JSON or SSE reply.
async function rpcBody(w: { headers: Record<string, string>; text: string; json(): unknown }): Promise<Record<string, unknown>> {
  let body = w.text;
  if ((w.headers["content-type"] ?? "").startsWith("text/event-stream")) {
    for (const line of body.split("\n")) {
      if (line.startsWith("data: ")) {
        body = line.slice("data: ".length);
        break;
      }
    }
  }
  return JSON.parse(body) as Record<string, unknown>;
}

describe("MCP export endpoint", () => {
  it("serves initialize, tools/list and tools/call; refuses sampling", async () => {
    const sock = scriptedDaemon((m) => {
      switch (m.type) {
        case TypeListTools:
          return textReply(TypeListTools, [
            { plugin: "core", name: "read_file", description: "read", input_schema: { type: "object" } },
            { plugin: "shell", name: "shell", description: "run" },
          ]);
        case TypeToolCall:
          if (m.tool_name !== "shell") {
            return errReply(`unknown tool: ${m.tool_name}`);
          }
          return textReply(TypeToolCall, "pong");
        default:
          return errReply(`unexpected ${m.type}`);
      }
    });
    const base = await apiServerAt(sock, { rate_limit: { enabled: false, requests_per_minute: 60, burst_size: 10, excluded_paths: null } });

    // initialize
    const init = await mcpPost(base, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"t","version":"0"}}}`);
    expect(init.status).toBe(200);
    expect((await rpcBody(init))["result"]).toBeDefined();

    // tools/list equals the daemon's list_tools
    const list = await mcpPost(base, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`);
    expect(list.status).toBe(200);
    const raw = JSON.stringify(await rpcBody(list));
    expect(raw).toContain(`"name":"read_file"`);
    expect(raw).toContain(`"name":"shell"`);

    // tools/call proxies plugin_call
    const call = await mcpPost(base, `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"shell","arguments":{"cmd":"echo hi"}}}`);
    expect(call.status).toBe(200);
    expect(JSON.stringify(await rpcBody(call))).toContain("pong");

    // sampling is refused
    const sampling = await mcpPost(base, `{"jsonrpc":"2.0","id":4,"method":"sampling/createMessage","params":{}}`);
    expect((await rpcBody(sampling))["error"]).toBeDefined();
  });

  it("authenticates like the rest of the API", async () => {
    const sock = scriptedDaemon((m) => errReply(`unexpected ${m.type}`));
    const base = await apiServerAt(sock, { auth_token: "secret" });

    const noToken = await mcpPost(base, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"t","version":"0"}}}`);
    expect(noToken.status).toBe(401);

    const withToken = await mcpPost(base, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"t","version":"0"}}}`, { Authorization: "Bearer secret" });
    expect(withToken.status).toBe(200);
  });
});
