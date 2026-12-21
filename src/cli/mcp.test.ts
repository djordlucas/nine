import { readFileSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { CLI } from "./commands.js";
import "./mcp.js"; // installs mcpExport on CLI
import { newTextMsg, newErrorMsg } from "../protocol/messages.js";
import { TypeListTools, TypeToolCall } from "../protocol/types.js";
import type { Config } from "../config/index.js";

// scriptedWireDaemon listens on sock and answers the wire messages the export
// proxy sends: list_tools with a fixed roster, tool_call with "pong".
function scriptedWireDaemon(sock: string): net.Server {
  rmSync(sock, { force: true });
  const server = net.createServer((conn) => {
    let buf = "";
    conn.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let m: { type?: string };
        try {
          m = JSON.parse(line) as { type?: string };
        } catch {
          continue;
        }
        const send = (o: unknown) => conn.write(JSON.stringify(o) + "\n");
        switch (m.type) {
          case TypeListTools:
            send(
              newTextMsg(
                TypeListTools,
                JSON.stringify([
                  { plugin: "core", name: "read_file", description: "read" },
                  { plugin: "shell", name: "shell", description: "run" },
                ]),
              ),
            );
            break;
          case TypeToolCall:
            send(newTextMsg(TypeToolCall, "pong"));
            break;
          default:
            send(newErrorMsg("unexpected " + (m.type ?? "")));
        }
      }
    });
  });
  server.listen(sock);
  return server;
}

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});

// `nine mcp export` serves the daemon's roster over stdio: an external MCP
// client's tools/list is the daemon's list_tools and its tools/call proxies
// plugin_call (adr/modular_nine.md §6, P6).
describe("nine mcp export", () => {
  it("serves the daemon roster over stdio", async () => {
    const sock = path.join(os.tmpdir(), `nine-mcpexport-test-${process.pid}.sock`);
    const server = scriptedWireDaemon(sock);
    cleanup.push(() => server.close());
    cleanup.push(() => rmSync(sock, { force: true }));
    await new Promise<void>((r) => server.once("listening", () => r()));

    let errBuf = "";
    const cfg = { daemon: { socket_path: sock } } as unknown as Config;

    // Drive it like an MCP client: newline-delimited JSON-RPC on the pipes.
    const input = new PassThrough();
    const output = new PassThrough();
    const c = new CLI({
      out: output as unknown as never,
      err: { write: (x: string | Uint8Array) => { errBuf += x; } },
      in: input as unknown as never,
      binary: "nine",
    });

    let pending = "";
    const lines: string[] = [];
    const waiters: Array<(line: string) => void> = [];
    output.on("data", (chunk: Buffer) => {
      pending += chunk.toString("utf8");
      let i: number;
      while ((i = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, i);
        pending = pending.slice(i + 1);
        const w = waiters.shift();
        if (w) w(line);
        else lines.push(line);
      }
    });

    const nextLine = (): Promise<string> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no response from the export server; stderr: " + errBuf)), 10_000);
        const w = (l: string) => {
          clearTimeout(timer);
          resolve(l);
        };
        const existing = lines.shift();
        if (existing !== undefined) w(existing);
        else waiters.push((l) => w(l));
      });

    const write = (s: string) => input.write(s + "\n");

    const done = c.mcpExport(cfg);

    write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "t", version: "0" },
        },
      }),
    );
    const init = JSON.parse(await nextLine()) as Record<string, unknown>;
    expect(init["result"]).toBeDefined();

    write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }));
    const roster = await nextLine();
    expect(roster).toContain('"name":"read_file"');
    expect(roster).toContain('"name":"shell"');

    write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "shell", arguments: { cmd: "echo hi" } },
      }),
    );
    const call = await nextLine();
    expect(call).toContain("pong");

    write(JSON.stringify({ jsonrpc: "2.0", id: 4, method: "sampling/createMessage", params: {} }));
    const sampling = JSON.parse(await nextLine()) as Record<string, unknown>;
    expect(sampling["error"]).toBeDefined();

    input.end(); // stdin closed: the export server stops
    await Promise.race([
      done,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("export server did not stop when stdin closed")), 10_000)),
    ]);
  }, 30_000);
});
