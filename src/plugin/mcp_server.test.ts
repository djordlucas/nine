import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { newManager, type Manager, type Plugin } from "./manager.js";
import type { ServerSpec } from "../mcp/mcp.js";

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../dist/mcp/testmcpserver/main.js",
);

// External MCP servers are manager children (adr/modular_nine.md P5): the
// daemon connects per [[mcp.server]] through startMCPServer, no bridge
// process in between. These exercise that path end to end against the compiled
// testmcpserver fixture — the same fixture the mcp client tests use — so a
// server is a plugin as far as Nine is concerned.

const started: Array<[Plugin, Manager]> = [];
afterEach(async () => {
  for (const [p, m] of started.splice(0)) {
    await m.stop(p).catch(() => {});
  }
});

function spec(server: string, env?: Record<string, string>): ServerSpec {
  return { name: server, command: process.execPath, args: [fixture], env };
}

// The server presents as a plugin named for its server, not as "mcp" or
// "nine". That name is what the roster shows and what [plugins].disabled
// matches.
it("names the instance", async () => {
  const m = newManager("");
  const p = await m.startMCPServer(spec("fixture"));
  started.push([p, m]);
  expect(p.name).toBe("mcp:fixture");
});

// Tools arrive prefixed with the server name, so two servers that both
// advertise the same tool cannot collide and silently lose one.
it("prefixes tools with the server name", async () => {
  const m = newManager("");
  const p = await m.startMCPServer(spec("fixture"));
  started.push([p, m]);

  expect(p.tools).toHaveLength(1);
  const tool = p.tools[0]!;
  expect(tool.name).toBe("fixture__mcp_echo");
  expect(tool.description).not.toBe("");
  expect(tool.input_schema).toBeDefined();
});

// A call goes out under the prefixed name and reaches the server under its own.
it("calls through the prefixed name", async () => {
  const m = newManager("");
  const p = await m.startMCPServer(spec("fixture"));
  started.push([p, m]);

  const args = { message: "hello mcp" };
  const res = await m.call(undefined, p, "fixture__mcp_echo", args);
  expect(res.output).toBe(JSON.stringify(args));
});

// stdio is serial, and several calls in a row must not desynchronize request
// from response — the failure mode this transport is prone to.
it("repeated calls stay paired with their replies", async () => {
  const m = newManager("");
  const p = await m.startMCPServer(spec("fixture"));
  started.push([p, m]);

  for (let i = 0; i < 3; i++) {
    const args = { n: i };
    const res = await m.call(undefined, p, "fixture__mcp_echo", args);
    expect(res.output, `call ${i}`).toBe(JSON.stringify(args));
  }
});

// A spawned (stdio) server declares itself serial: the daemon must not fan out
// into a transport that cannot match responses to requests (R-PLUG.8).
it("declares itself serial", async () => {
  const m = newManager("");
  const p = await m.startMCPServer(spec("fixture"));
  started.push([p, m]);
  expect(p.maxConcurrent).toBe(1);
});

// A server that cannot be spawned fails the start rather than producing a
// plugin with no tools, so the daemon logs one clear failure and moves on.
it("fails to start an unspawnable server", async () => {
  const m = newManager("");
  const err = await m.startMCPServer({ name: "gone", command: "/nonexistent/mcp-server" }).then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).not.toBeNull();
  expect(((err as Error).message ?? "").trim()).not.toBe("");
});

// A server that dies on its own marks the plugin down: the roster row stays,
// and the next call errors on the dead connection, instead of a bridge
// process serving a plugin with nothing behind it (adr/modular_nine.md §10 P5).
it("a dead server fails the next call", async () => {
  const m = newManager("");
  const p = await m.startMCPServer(spec("fixture"));
  started.push([p, m]);

  // Kill the server out from under the manager, matched by its command line so
  // a machine-wide pattern kill cannot take down other tests' fixtures.
  try {
    execFileSync("pkill", ["-9", "-f", `node ${fixture}`]);
  } catch {
    // no match is fine; the assertion below is the check
  }

  // Poll rather than sleep a fixed time: this is a process teardown.
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const err = await m.call(undefined, p, "fixture__mcp_echo", {}).then(
      () => null,
      (e: unknown) => e,
    );
    if (err) return; // failed on the dead connection, which is the point
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("call still succeeded after the MCP server died; want an error on the dead connection");
});

// A server slower than any socket budget still loads: there is no bridge
// socket any more, so the handshake runs inside the manager under the
// handshake budget.
it("survives a slow-starting server", async () => {
  const m = newManager("");
  const p = await m.startMCPServer(spec("slow", { MCP_TEST_STARTUP_DELAY: "5s" }));
  started.push([p, m]);

  expect(p.tools).toHaveLength(1);
  expect(p.tools[0]!.name).toBe("slow__mcp_echo");
});

// A server that accepts stdin and never replies must not hang the handshake
// forever: the NINE_MCP_HANDSHAKE_TIMEOUT budget fires and the start fails.
it("handshake timeout fires on a silent server", async () => {
  process.env.NINE_MCP_HANDSHAKE_TIMEOUT = "5s";
  try {
    const m = newManager("");
    const start = Date.now();
    const err = await m.startMCPServer(spec("hang", { MCP_TEST_HANG: "1" })).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).not.toBeNull();
    expect((err as Error).message).toContain("timed out");
    // Far under the production three minutes, well over a deadlock-free path.
    expect(Date.now() - start).toBeLessThan(60_000);
  } finally {
    delete process.env.NINE_MCP_HANDSHAKE_TIMEOUT;
  }
});
