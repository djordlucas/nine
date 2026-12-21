import { describe, expect, it } from "vitest";
import { autoStart, hasMCPServe, mcpNames, serveMCP } from "./builtins.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { newManager } from "../plugin/manager.js";

// The Go tests build a nine binary and SetBuiltinBinary it; the port's
// equivalent is the compiled CLI entry (tsc emits it without a shebang, and
// the manager routes it through node).
const nineBin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../dist/cmd/nine/main.js");

// Pins what the daemon starts unconditionally at boot; the plugin contract
// (R-PLUG.5) lists the same set, so a plugin added or dropped here is a
// contract change. Only shell is left: `browser` arrives as an [[mcp.server]],
// and `time`/`files`/`http` are built-in agent tools now.
describe("builtin roster", () => {
  it("autoStart is just shell", () => {
    expect(autoStart()).toEqual(["shell"]);
    expect(hasMCPServe("shell")).toBe(true);
    expect(mcpNames()).toEqual(["shell"]);
  });

  it("serveMCP fails with a usable message for an unknown name", async () => {
    const err = await serveMCP("nope", "test");
    expect(err).not.toBeNull();
    expect(err!.message).toContain("nope");
    expect(err!.message).toContain("shell");
  });

  // The manager side of the same mistake: the child exits non-zero without
  // ever listening, so this fails the way any plugin that never comes up does.
  it("startMCPBuiltin reports a failure for an unknown name", async () => {
    const m = newManager("");
    await m.setBuiltinBinary(nineBin);
    const err = await m.startMCPBuiltin("nope").then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).not.toBeNull();
  }, 120_000);

  // The built-in launch path must name the plugin, not the binary ("nine").
  it("startMCPBuiltin names the plugin", async () => {
    const m = newManager("");
    await m.setBuiltinBinary(nineBin);
    const p = await m.startMCPBuiltin("shell");
    try {
      expect(p.name).toBe("shell");
    } finally {
      await m.stop(p);
    }
  }, 120_000);
});
