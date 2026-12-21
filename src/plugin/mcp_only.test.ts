import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  ErrPluginDisabled,
  newManager,
  probeAny,
  probeTransport,
  TransportHTTP,
  TransportStdio,
  type Manager,
  type Plugin,
} from "./manager.js";

// Plugins are MCP servers, full stop (adr/modular_nine.md P4): the legacy
// envelope is gone, and the manager speaks MCP on whichever transport the
// plugin picks — streamable HTTP on its Unix socket (the default) or stdio
// (the manifest's `transport = "stdio"` opt-in, §9.6). These pin both
// transports and the rejection of anything that is not MCP.

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../dist/plugin/testplugin/main.js",
);

// The manager spawns binary paths directly (Go: a built binary; here: a Node
// script), so tests use an executable wrapper named like the Go fixture.
function buildTestplugin(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nine-mcp-only-"));
  const bin = path.join(dir, "testplugin");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, { mode: 0o755 });
  return bin;
}

const bins: string[] = [];
const started: Array<[Plugin, Manager]> = [];
afterEach(async () => {
  for (const [p, m] of started.splice(0)) {
    await m.stop(p).catch(() => {});
  }
  for (const b of bins.splice(0)) rmSync(path.dirname(b), { recursive: true, force: true });
});

// A plugin answering initialize on its socket loads with bare tool names
// (first-party tools are never prefixed, §9.9), unbounded concurrency
// (unix-socket HTTP is concurrent), and no async jobs.
describe("MCP-only plugins", () => {
  it("loads over socket HTTP", async () => {
    const bin = buildTestplugin();
    bins.push(bin);
    const m = newManager("");

    const p = await m.start(bin);
    started.push([p, m]);

    expect(p.name).toBe("testplugin");
    expect(p.maxConcurrent).toBe(0);
    expect(p.asyncJobs).toBe(false);

    const args = { message: "hello mcp" };
    const res = await m.call(undefined, p, "echo", args);
    expect(res.output).toBe(JSON.stringify(args));
  });

  it("loads over stdio, serial", async () => {
    const bin = buildTestplugin();
    bins.push(bin);
    const m = newManager("");

    const p = await m.startStdio(bin);
    started.push([p, m]);

    expect(p.maxConcurrent).toBe(1);
    const res = await m.call(undefined, p, "echo", { via: "stdio" });
    expect(res.output).toBe('{"via":"stdio"}');
  });

  // A binary that never answers initialize is not a plugin: the start fails
  // and nothing is tracked. (The old envelope's protocol-version rejection is
  // gone with it — initialize is the negotiation.)
  it("rejects a non-MCP binary", async () => {
    const m = newManager("");

    const err1 = await m.start("/usr/bin/true").then(
      () => null,
      (e: unknown) => e,
    );
    expect(err1).not.toBeNull();
    expect(await m.running()).toHaveLength(0);

    const err2 = await m.startStdio("/usr/bin/true").then(
      () => null,
      (e: unknown) => e,
    );
    expect(err2).not.toBeNull();
  });

  // A job method against an MCP plugin fails closed: the envelope's job
  // methods are gone with it, and no plugin advertises async_jobs.
  it("rejects job methods on an MCP plugin", async () => {
    const bin = buildTestplugin();
    bins.push(bin);
    const m = newManager("");
    const p = await m.start(bin);
    started.push([p, m]);

    await expect(m.jobStatus(undefined, p, "job-1")).rejects.toThrow();
    await expect(m.jobCancel(undefined, p, "job-1")).rejects.toThrow();
  });

  // [plugins].disabled blocks both transports by wire name before any process
  // is spawned (R-PLUG.14).
  it("disabled blocks both transports", async () => {
    const bin = buildTestplugin();
    bins.push(bin);

    const m = newManager("");
    await m.setDisabled(["testplugin"]);

    for (const start of [
      () => m.start(bin),
      () => m.startStdio(bin),
    ]) {
      const err = (await start().then(
        () => null,
        (e: unknown) => e,
      )) as Error | null;
      expect(err).not.toBeNull();
      expect(err!.cause).toBe(ErrPluginDisabled);
    }
  });

  // Probe (the `nine plugin validate` handshake) accepts a plugin on either
  // transport: socket HTTP, or stdio when asked.
  describe("probe", () => {
    it.each([TransportHTTP, TransportStdio])("accepts transport %s", async (transport) => {
      const bin = buildTestplugin();
      bins.push(bin);
      const desc = await probeTransport(bin, transport);
      expect(desc.tools.some((t) => t.name === "echo")).toBe(true);
    });

    it("probeAny finds the transport by itself, and fails on a non-MCP binary", async () => {
      const bin = buildTestplugin();
      bins.push(bin);
      await expect(probeAny(bin)).resolves.toBeTruthy();
      await expect(probeAny("/usr/bin/true")).rejects.toThrow();
    });
  });

  // A stdio user plugin is probed and started over pipes when its manifest
  // says so; the socket default is unchanged.
  it("loads a stdio user plugin from its manifest", async () => {
    const bin = buildTestplugin();
    bins.push(bin);
    const dir = mkdtempSync(path.join(os.tmpdir(), "nine-user-"));
    bins.push(path.join(dir, "x")); // cleanup handle for the dir
    const manifest = `name = "weather"\nentrypoint = ${JSON.stringify(bin)}\ntransport = "stdio"\n`;
    writeFileSync(path.join(dir, "weather.toml"), manifest, { mode: 0o644 });

    const m = newManager("");
    await m.loadUserPlugins(dir);
    try {
      const st = (await m.userStatus()).find((s) => s.name === "weather");
      expect(st, "weather not in UserStatus").toBeTruthy();
      expect(st!.loaded, st!.error).toBe(true);

      const p = await m.pluginByName(path.basename(bin));
      expect(p, "weather plugin not running").not.toBeNull();
      expect(p!.maxConcurrent).toBe(1);

      const res = await m.call(undefined, p!, "echo", { ok: true });
      expect(res.output).toBe('{"ok":true}');
    } finally {
      await m.stopAll();
    }
  });
});
