#!/usr/bin/env node
// testplugin is a minimal MCP server used by the plugin package tests. It speaks
// MCP on whichever transport the manager hands it: streamable HTTP on
// NINE_PLUGIN_SOCKET when set (the default), stdio otherwise. Tools: "echo"
// (echoes its arguments back as text), "sleep" (fixed 150ms delay, for
// concurrency and cancellation tests), "crash" (exits without replying), and
// "traceid" (returns the X-Nine-Request-ID header, socket transport only).
//
// Knobs: NINE_TEST_ENV_DUMP writes the process environment to that path before
// serving; NINE_TEST_STARTUP_DELAY sleeps before serving. It is hand-rolled
// rather than built on the mcp server so the client and the fixture cannot
// share a server-side bug.

import http from "node:http";
import { rm, writeFile } from "node:fs/promises";
import { parseDurationMs } from "../../mcp/mcp.js";

const sleepDurMs = 150;

interface Message {
  jsonrpc: string;
  // Go: *json.RawMessage — a JSON null decodes to a nil pointer, i.e. "no id".
  id?: unknown;
  method: string;
  params?: unknown;
  header?: http.IncomingHttpHeaders; // socket transport only (Go: http.Header, json:"-")
}

const tools: Record<string, unknown>[] = [
  {
    name: "echo",
    description: "Echoes its arguments back as text",
    inputSchema: { type: "object", properties: { message: { type: "string" } } },
  },
  { name: "sleep", description: "sleeps a fixed duration", inputSchema: { type: "object" } },
  { name: "crash", description: "exits the process without replying", inputSchema: { type: "object" } },
  { name: "traceid", description: "returns the request ID header", inputSchema: { type: "object" } },
];

// rpcError is a JSON-RPC error object. A named object type so the nil check in
// reply is not defeated by a typed-nil (Go: named pointer type for the same reason).
interface RpcError {
  code: number;
  message: string;
}

// handle is async because Go's time.Sleep in the "sleep" tool blocks only the
// handler goroutine; in Node the equivalent is an awaited timer, which keeps the
// socket transport's other in-flight requests concurrent.
async function handle(msg: Message): Promise<[result: unknown, rpcErr: RpcError | null]> {
  switch (msg.method) {
    case "initialize":
      return [
        {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "testplugin", version: "0.1.0" },
        },
        null,
      ];
    case "tools/list":
      return [{ tools }, null];
    case "tools/call": {
      const params = (msg.params ?? {}) as { name?: string; arguments?: unknown };
      switch (params.name) {
        case "echo":
          return [
            {
              content: [{ type: "text", text: typeof params.arguments === "string" ? params.arguments : JSON.stringify(params.arguments) }],
              isError: false,
            },
            null,
          ];
        case "sleep":
          await new Promise((r) => setTimeout(r, sleepDurMs));
          return [{ content: [{ type: "text", text: "ok" }], isError: false }, null];
        case "crash":
          process.exit(1);
          return [null, null]; // unreachable
        case "traceid": {
          let id = "";
          if (msg.header !== undefined) {
            const h = msg.header["x-nine-request-id"];
            id = Array.isArray(h) ? (h[0] ?? "") : (h ?? "");
          }
          return [{ content: [{ type: "text", text: id }], isError: false }, null];
        }
        default:
          return [{ content: [{ type: "text", text: "unknown tool" }], isError: true }, null];
      }
    }
    default:
      return [null, { code: -32601, message: "method not found: " + msg.method }];
  }
}

// reply encodes one JSON-RPC response frame (or nothing for a notification).
async function reply(out: NodeJS.WritableStream, msg: Message, result: unknown, rpcErr: RpcError | null): Promise<void> {
  if (msg.id === undefined || msg.id === null) {
    return; // notification: no reply
  }
  const resp: Record<string, unknown> = { jsonrpc: "2.0", id: msg.id };
  if (rpcErr !== null) {
    resp.error = rpcErr;
  } else {
    resp.result = result;
  }
  out.write(JSON.stringify(resp) + "\n");
}

// stdinLines yields newline-delimited lines from stdin with Go's
// bufio.Scanner 4 MiB cap: a line at or beyond the cap ends the scan
// (bufio.ErrTooLong), and a trailing \r is stripped (ScanLines).
async function* stdinLines(maxBytes: number): AsyncGenerator<string> {
  let buf = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    buf = Buffer.concat([buf, chunk as Buffer]);
    let i: number;
    while ((i = buf.indexOf(0x0a)) >= 0) {
      let line = buf.subarray(0, i);
      buf = buf.subarray(i + 1);
      if (line.length >= maxBytes) return;
      if (line.length > 0 && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
      yield line.toString("utf8");
    }
  }
  if (buf.length > 0 && buf.length < maxBytes) {
    let line = buf;
    if (line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
    yield line.toString("utf8");
  }
}

async function serveStdio(): Promise<void> {
  for await (const line of stdinLines(4 * 1024 * 1024)) {
    let msg: Message;
    try {
      msg = JSON.parse(line) as Message;
    } catch {
      continue;
    }
    const [result, rpcErr] = await handle(msg);
    await reply(process.stdout, msg, result, rpcErr);
  }
}

async function serveSocket(socketPath: string): Promise<void> {
  const server = http.createServer((req, res) => {
    void (async () => {
      if (req.method !== "POST") {
        res.writeHead(405);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      try {
        for await (const chunk of req) chunks.push(chunk as Buffer);
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      let msg: Message;
      try {
        msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Message;
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      msg.header = req.headers;
      if (msg.id === undefined || msg.id === null) {
        res.writeHead(202); // notification
        res.end();
        return;
      }
      const [result, rpcErr] = await handle(msg);
      const resp: Record<string, unknown> = { jsonrpc: "2.0", id: msg.id };
      if (rpcErr !== null) {
        resp.error = rpcErr;
      } else {
        resp.result = result;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(resp) + "\n"); // json.Encoder.Encode appends \n
    })();
  });

  await rm(socketPath, { force: true }).catch(() => {});
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  // http.Serve blocks forever; resolve on close so the process can exit.
  await new Promise<void>((resolve) => server.once("close", () => resolve()));
}

async function main(): Promise<void> {
  const dump = process.env.NINE_TEST_ENV_DUMP;
  if (dump !== undefined && dump !== "") {
    const envText = Object.entries(process.env)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");
    await writeFile(dump, envText, { mode: 0o600 }).catch(() => {});
  }
  const d = process.env.NINE_TEST_STARTUP_DELAY;
  if (d !== undefined && d !== "") {
    const wait = parseDurationMs(d); // Go: time.ParseDuration; unparseable → no sleep
    if (wait !== null) {
      await new Promise((r) => setTimeout(r, wait));
    }
  }

  const sock = process.env.NINE_PLUGIN_SOCKET;
  if (sock !== undefined && sock !== "") {
    await serveSocket(sock);
    return;
  }
  await serveStdio();
}

await main();
