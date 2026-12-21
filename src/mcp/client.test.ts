import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { callTool, connect, type Conn } from "./client.js";
import { DefaultHandshakeTimeoutMs, handshakeTimeoutMs, type ServerSpec } from "./mcp.js";

// The fixture is the compiled testmcpserver (the TS port of the Go fixture the
// client tests build); tsc puts it beside dist/.
const fixture = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../dist/mcp/testmcpserver/main.js");

function spec(extra: Partial<ServerSpec> = {}): ServerSpec {
  return { name: "fixture", command: process.execPath, args: [fixture], ...extra } as ServerSpec;
}

function timeoutSignal(ms: number): AbortSignal {
  return AbortSignal.timeout(ms);
}

// The client handshakes a stdio server end to end: initialize →
// notifications/initialized → tools/list, then a tools/call round trip.
describe("mcp stdio client", () => {
  it("connects, lists tools, and calls one", async () => {
    const { conn, tools } = await connect(timeoutSignal(30_000), spec());
    try {
      expect(tools).toHaveLength(1);
      expect(tools[0]?.name).toBe("mcp_echo");
      expect(JSON.stringify(tools[0]?.inputSchema ?? {}).length).toBeGreaterThan(0);

      const args = { message: "hello mcp" };
      const out = await callTool(undefined, conn as Conn, "mcp_echo", args);
      expect(JSON.parse(out)).toEqual(args);
    } finally {
      await conn.stop?.();
    }
  });

  it("returns a JSON-RPC error for an unknown method", async () => {
    const { conn } = await connect(timeoutSignal(30_000), spec());
    try {
      const err = (await conn.call(undefined, "bogus/method", undefined).catch((e: unknown) => e)) as Error;
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toContain("MCP error -32601");
    } finally {
      await conn.stop?.();
    }
  });

  it("handshake timeout env override and default", () => {
    const KEY = "NINE_MCP_HANDSHAKE_TIMEOUT";
    const saved = process.env[KEY];
    try {
      process.env[KEY] = "90s";
      expect(handshakeTimeoutMs()).toBe(90_000);
      process.env[KEY] = "not-a-duration";
      expect(handshakeTimeoutMs()).toBe(DefaultHandshakeTimeoutMs);
    } finally {
      if (saved === undefined) delete process.env[KEY];
      else process.env[KEY] = saved;
    }
  });

  it("a hung server fails at the deadline instead of hanging forever", async () => {
    const s = spec({ env: { MCP_TEST_HANG: "1" } });
    const start = Date.now();
    const err = (await connect(AbortSignal.timeout(2_000), s).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/timed out|deadline/);
    expect(Date.now() - start).toBeLessThan(15_000);
  });
});
