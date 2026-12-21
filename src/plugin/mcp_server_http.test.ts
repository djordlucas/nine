import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { newManager, type Manager, type Plugin } from "./manager.js";
import type { ServerSpec } from "../mcp/mcp.js";

// The streamable-HTTP transport, driven end to end: the manager talking to a
// stand-in MCP server over HTTP. The server here answers initialize with a
// plain JSON body and tools/call as an SSE stream, because a real server
// chooses per request and a client that only handles one shape works until it
// doesn't.

const started: Array<[Plugin, Manager]> = [];
const servers: http.Server[] = [];
afterEach(async () => {
  for (const [p, m] of started.splice(0)) {
    await m.stop(p).catch(() => {});
  }
  for (const s of servers.splice(0)) {
    await new Promise<void>((r) => s.close(() => r()));
  }
});

// fakeMCPHTTP is a minimal streamable-HTTP MCP server. It records the headers
// it saw so the session and auth plumbing can be asserted.
function fakeMCPServer(): {
  server: http.Server;
  url: () => string;
  sessions: () => string[];
  auth: () => string[];
  versions: () => string[];
} {
  const sessions: string[] = [];
  const auth: string[] = [];
  const versions: string[] = [];

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => {
      body += c.toString("utf8");
    });
    req.on("end", () => {
      const msg = JSON.parse(body) as { id?: unknown; method?: string };
      sessions.push(Array.isArray(req.headers["mcp-session-id"]) ? req.headers["mcp-session-id"][0] ?? "" : (req.headers["mcp-session-id"] ?? ""));
      auth.push(Array.isArray(req.headers["authorization"]) ? req.headers["authorization"][0] ?? "" : (req.headers["authorization"] ?? ""));
      versions.push(Array.isArray(req.headers["mcp-protocol-version"]) ? req.headers["mcp-protocol-version"][0] ?? "" : (req.headers["mcp-protocol-version"] ?? ""));

      // Notifications carry no id and are acknowledged with 202 and no body.
      if (msg.id === undefined || msg.id === null) {
        res.writeHead(202);
        res.end();
        return;
      }

      const reply = (payload: unknown) => {
        res.setHeader("content-type", "application/json");
        res.writeHead(200);
        res.end(JSON.stringify(payload));
      };

      switch (msg.method) {
        case "initialize":
          // Issue a session the client must echo on every later request.
          res.setHeader("mcp-session-id", "session-abc");
          reply({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2024-11-05",
              capabilities: { tools: {} },
              serverInfo: { name: "fake", version: "1" },
            },
          });
          break;
        case "tools/list":
          reply({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              tools: [
                {
                  name: "echo",
                  description: "echo back the message",
                  inputSchema: { type: "object" },
                },
              ],
            },
          });
          break;
        case "tools/call":
          // SSE this time: a keep-alive comment, an unrelated notification,
          // and then the actual reply — the client has to walk past both.
          res.setHeader("content-type", "text/event-stream");
          res.writeHead(200);
          res.write(": keep-alive\n\n");
          res.write('data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n');
          res.write(
            "data: " +
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { content: [{ type: "text", text: "echoed over SSE" }] },
              }) +
              "\n\n",
          );
          res.end();
          break;
        default:
          reply({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32601, message: "method not found: " + msg.method },
          });
      }
    });
  });
  servers.push(server);

  return {
    server,
    url: () => {
      const addr = server.address() as AddressInfo;
      return `http://127.0.0.1:${addr.port}/rpc`;
    },
    sessions: () => [...sessions],
    auth: () => [...auth],
    versions: () => [...versions],
  };
}

async function startHTTPServer(name: string) {
  const fake = fakeMCPServer();
  await new Promise<void>((r) => fake.server.listen(0, "127.0.0.1", () => r()));
  const spec: ServerSpec = {
    name,
    url: fake.url(),
    headers: { Authorization: "Bearer test-token" },
  };
  return { fake, spec };
}

// A hosted server is a plugin exactly like a spawned one: same instance name,
// same prefixing, same contract.
it("describes a hosted server as a plugin", async () => {
  const { fake, spec } = await startHTTPServer("hosted");

  const m = newManager("");
  const p = await m.startMCPServer(spec);
  started.push([p, m]);

  expect(p.name).toBe("mcp:hosted");
  expect(p.tools).toHaveLength(1);
  expect(p.tools[0]!.name).toBe("hosted__echo");
  // A hosted server has no process and no serial transport: HTTP is concurrent.
  expect(p.maxConcurrent).toBe(0);
});

// tools/call comes back as SSE here, with a keep-alive and an unrelated
// notification ahead of the answer. Reading the first data frame, or treating
// a notification as the reply, would both produce the wrong result.
it("calls a tool over SSE", async () => {
  const { fake, spec } = await startHTTPServer("hosted");

  const m = newManager("");
  const p = await m.startMCPServer(spec);
  started.push([p, m]);

  const res = await m.call(undefined, p, "hosted__echo", { message: "hi" });
  expect(res.output).toBe("echoed over SSE");
});

// The session a server issues on initialize has to ride every later request,
// or a stateful server rejects them.
it("echoes the issued session id", async () => {
  const { fake, spec } = await startHTTPServer("hosted");

  const m = newManager("");
  const p = await m.startMCPServer(spec);
  started.push([p, m]);
  await m.call(undefined, p, "hosted__echo", {});

  const sessions = fake.sessions();
  expect(sessions.length).toBeGreaterThanOrEqual(2);
  // The first request is initialize, before any session exists.
  expect(sessions[0]).toBe("");
  for (let i = 1; i < sessions.length; i++) {
    expect(sessions[i], `request ${i}`).toBe("session-abc");
  }
});

// Operator headers are what authenticate a hosted server, so they must be on
// every request, not just the handshake.
it("sends operator headers and protocol version on every request", async () => {
  const { fake, spec } = await startHTTPServer("hosted");

  const m = newManager("");
  const p = await m.startMCPServer(spec);
  started.push([p, m]);
  await m.call(undefined, p, "hosted__echo", {});

  for (let i = 0; i < fake.auth().length; i++) {
    expect(fake.auth()[i], `request ${i}`).toBe("Bearer test-token");
  }
  for (let i = 0; i < fake.versions().length; i++) {
    expect(fake.versions()[i], `request ${i}`).toMatch(/^20/);
  }
});

// An unreachable URL must fail the start rather than yield a plugin with no
// tools, the same as an unspawnable command.
it("fails to start an unreachable URL", async () => {
  const m = newManager("");
  const err = await m.startMCPServer({ name: "down", url: "http://127.0.0.1:1/rpc" }).then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).not.toBeNull();
});
