import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { callTool, connectSocket } from "./client.js";
import { newServer, serveHTTP, serveStdio, type Handler, type ServerTool } from "./server.js";

// echoTool is a test tool: it echoes its arguments back as text.
function echoTool(): [ServerTool, Handler] {
  const schema = { type: "object", properties: { message: { type: "string" } } };
  return [{ name: "echo", description: "Echoes arguments", inputSchema: schema }, (_signal, args) => JSON.stringify(args)];
}

// failTool always fails; the failure must reach the client as an error.
function failTool(): [ServerTool, Handler] {
  return [{ name: "fail", description: "Always fails", inputSchema: { type: "object" } }, () => {
    throw new Error("boom: deliberate failure");
  }];
}

describe("mcp server over a Unix socket", () => {
  it("lists tools, round-trips a call, and surfaces handler errors", async () => {
    const [echo, echoH] = echoTool();
    const [fail, failH] = failTool();
    const srv = newServer("test", "0.1.0", [echo, fail], new Map<string, Handler>([
      ["echo", echoH],
      ["fail", failH],
    ]));

    // Short path: macOS caps socket paths at 104 bytes.
    const dir = mkdtempSync(path.join(os.tmpdir(), "ninemcp-"));
    const sock = path.join(dir, "s.sock");
    const ln = net.createServer();
    await new Promise<void>((r) => ln.listen(sock, r));
    const served = serveHTTP(ln, srv);
    try {
      const { conn, tools } = await connectSocket(AbortSignal.timeout(15_000), sock, "test-client");
      try {
        expect(tools).toHaveLength(2);
        const echoT = tools.find((t) => t.name === "echo");
        expect(echoT).toBeDefined();
        expect(echoT?.inputSchema).toEqual(echo.inputSchema);

        const args = { message: "hi" };
        const out = await callTool(undefined, conn, "echo", args);
        expect(JSON.parse(out)).toEqual(args);

        const err = (await callTool(undefined, conn, "fail", {}).catch((e: unknown) => e)) as Error;
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toContain("boom");
      } finally {
        await conn.stop();
      }
    } finally {
      ln.close();
      void served.catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("mcp server over stdio pipes", () => {
  it("serves newline-delimited JSON-RPC frames", async () => {
    const [echo, echoH] = echoTool();
    const srv = newServer("test", "0.1.0", [echo], new Map<string, Handler>([["echo", echoH]]));

    const serverIn = new PassThrough(); // the server reads requests here
    const serverOut = new PassThrough(); // the client reads responses here
    const ctl = new AbortController();
    const served = serveStdio(ctl.signal, serverIn, serverOut, srv);

    const lines: string[] = [];
    serverOut.on("data", (d: Buffer) => {
      for (const l of d.toString("utf8").split("\n")) {
        if (l.trim() !== "") lines.push(l);
      }
    });

    const send = (msg: unknown): void => {
      serverIn.write(JSON.stringify(msg) + "\n");
    };
    const readResult = async (wantID: number): Promise<Record<string, unknown>> => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        for (const l of lines.splice(0)) {
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(l) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (msg["id"] === wantID) return msg;
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`no response to id ${wantID} within budget`);
    };

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" } },
    });
    const init = await readResult(1);
    expect(init["result"]).toBeDefined();

    // notifications/initialized has no id; the server answers nothing.
    send({ jsonrpc: "2.0", method: "notifications/initialized" });

    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const list = await readResult(2);
    const result = list["result"] as { tools: Array<{ name: string }> };
    expect(result.tools.some((t) => t.name === "echo")).toBe(true);

    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: { message: "hi" } } });
    const call = await readResult(3);
    expect(call["error"]).toBeUndefined();

    ctl.abort();
    await served.catch(() => {});
  });
});
