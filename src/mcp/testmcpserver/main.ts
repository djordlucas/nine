import readline from "node:readline";
import { goMarshal, parseDurationMs } from "../mcp.js";

// testmcpserver is a minimal MCP server used by internal/mcp and internal/plugin tests.
// It implements the MCP stdio transport with one tool: "mcp_echo".
//
// MCP_TEST_STARTUP_DELAY makes it slow to come up, standing in for the real
// thing: an `npx`-launched server took ~72s to reach tools/list in practice,
// far past the daemon's ~3s socket-ready budget. A fixture that starts
// instantly cannot catch a bridge that handshakes before it listens, which is
// exactly how that bug shipped.

async function main(): Promise<void> {
  // MCP_TEST_HANG makes the server read stdin and never reply — the failure a
  // handshake timeout exists for, and one no amount of waiting resolves.
  if (process.env.MCP_TEST_HANG === "1") {
    for await (const _chunk of process.stdin) {
      // discard; block until stdin closes
    }
    return;
  }

  const d = process.env.MCP_TEST_STARTUP_DELAY;
  if (d) {
    const wait = parseDurationMs(d);
    if (wait !== null) {
      await new Promise((r) => setTimeout(r, wait));
    }
  }

  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  for await (const line of rl) {
    if (line.length > 4 * 1024 * 1024) return; // bufio.Scanner 4 MiB cap: token too long ends the loop
    let msg: { jsonrpc?: string; id?: unknown; method?: string; params?: unknown };
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    // Skip notifications (no id).
    if (msg.id === undefined || msg.id === null) continue;

    let result: unknown;
    let rpcErr: { code: number; message: string } | null = null;

    switch (msg.method) {
      case "initialize":
        result = {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "test-mcp-server", version: "0.1.0" },
        };
        break;
      case "tools/list":
        result = {
          tools: [
            {
              name: "mcp_echo",
              description: "Echoes its arguments back as text",
              inputSchema: {
                type: "object",
                properties: { message: { type: "string" } },
              },
            },
          ],
        };
        break;
      case "tools/call": {
        const params = (msg.params ?? {}) as { name?: string; arguments?: unknown };
        const args = params.arguments;
        result = {
          content: [{ type: "text", text: args === undefined ? "" : goMarshal(args) }],
          isError: false,
        };
        break;
      }
      default:
        rpcErr = { code: -32601, message: "method not found: " + String(msg.method) };
    }

    const resp: Record<string, unknown> = { jsonrpc: "2.0", id: msg.id };
    if (rpcErr) resp.error = rpcErr;
    else resp.result = result;
    process.stdout.write(goMarshal(resp) + "\n");
  }
}

void main();
