import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { newManager, type Manager, type Plugin } from "./manager.js";

// Native plugin tests. Plugins are MCP servers now (R-PLUG.1): there is no
// hand-stamped protocol version to mismatch — the MCP initialize negotiation
// is the versioning — so a binary that does not answer initialize is simply not
// a plugin (covered in mcp_only.test.ts).

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../dist/plugin/testplugin/main.js",
);

// The manager spawns binary paths directly (Go: a built binary), so tests use
// an executable wrapper named like the Go fixture binary.
function buildTestplugin(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nine-manager-"));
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

describe("manager (native plugins)", () => {
  it("describes a started plugin", async () => {
    const bin = buildTestplugin();
    bins.push(bin);
    const m = newManager("");
    const p = await m.start(bin);
    started.push([p, m]);

    const names = p.tools.map((t) => t.name);
    expect(names).toContain("echo");
    const echo = p.tools.find((t) => t.name === "echo")!;
    expect(echo.description).not.toBe("");
    expect(echo.input_schema).toBeDefined();
    expect(p.maxConcurrent).toBe(0); // unix-socket HTTP is concurrent
  });

  // The stdio transport registers the same plugin as serial
  // (max_concurrent 1): stdio cannot match a response to a request without
  // owning the stream.
  it("stdio is serial", async () => {
    const bin = buildTestplugin();
    bins.push(bin);
    const m = newManager("");
    const p = await m.startStdio(bin);
    started.push([p, m]);

    expect(p.maxConcurrent).toBe(1);
    const res = await m.call(undefined, p, "echo", { message: "stdio" });
    expect(res.output).toBe('{"message":"stdio"}');
  });

  it("calls a tool", async () => {
    const bin = buildTestplugin();
    bins.push(bin);
    const m = newManager("");
    const p = await m.start(bin);
    started.push([p, m]);

    const args = { message: "hello" };
    const result = await m.call(undefined, p, "echo", args);
    expect(result.output).toBe('{"message":"hello"}');
  });

  it("calls repeatedly without desynchronizing", async () => {
    const bin = buildTestplugin();
    bins.push(bin);
    const m = newManager("");
    const p = await m.start(bin);
    started.push([p, m]);

    for (let i = 0; i < 3; i++) {
      const args = { n: i };
      const result = await m.call(undefined, p, "echo", args);
      expect(result.output, `call ${i}`).toBe(JSON.stringify(args));
    }
  });

  it("stop ends the plugin: the next call fails", async () => {
    const bin = buildTestplugin();
    bins.push(bin);
    const m = newManager("");
    const p = await m.start(bin);

    expect(await m.stop(p)).toBeNull();
    await expect(m.call(undefined, p, "echo", {})).rejects.toThrow();
  });

  it("stop is idempotent", async () => {
    const bin = buildTestplugin();
    bins.push(bin);
    const m = newManager("");
    const p = await m.start(bin);

    expect(await m.stop(p)).toBeNull();
    expect(await m.stop(p)).toBeNull();
  });
});
