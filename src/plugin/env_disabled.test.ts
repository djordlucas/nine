import path from "node:path";
import { describe, expect, it } from "vitest";
import { sanitizedHostEnv } from "./env.js";
import {
  allocSocketPath,
  ErrPluginDisabled,
  mcpInstanceName,
  newManager,
  socketDir,
} from "./manager.js";
import type { ServerSpec } from "../mcp/mcp.js";

describe("sanitizedHostEnv", () => {
  it("passes the allowlist through and withholds secrets", () => {
    const saved: Record<string, string | undefined> = {};
    for (const k of ["PATH", "LC_CTYPE", "OPENAI_API_KEY", "AWS_SECRET_ACCESS_KEY", "NINE_DB_PATH"]) {
      saved[k] = process.env[k];
    }
    try {
      process.env.PATH = "/usr/bin:/bin";
      process.env.LC_CTYPE = "en_US.UTF-8";
      process.env.OPENAI_API_KEY = "sk-secret";
      process.env.AWS_SECRET_ACCESS_KEY = "shh";
      process.env.NINE_DB_PATH = "/data/nine.db";

      const got: Record<string, string> = {};
      for (const kv of sanitizedHostEnv()) {
        const i = kv.indexOf("=");
        if (i > 0) got[kv.slice(0, i)] = kv.slice(i + 1);
      }

      expect(got["PATH"]).toBe("/usr/bin:/bin");
      expect(got["LC_CTYPE"]).toBe("en_US.UTF-8");
      for (const secret of ["OPENAI_API_KEY", "AWS_SECRET_ACCESS_KEY", "NINE_DB_PATH"]) {
        expect(got[secret], secret).toBeUndefined();
      }
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

// [plugins].disabled is the operator's lever for withholding a capability —
// `shell` above all. These port disabled_test.go: the lever must hold on every
// start path, and a refusal must cost no process and leave no socket. The Go
// errors.Is(err, ErrPluginDisabled) check is (err as Error).cause ===
// ErrPluginDisabled here: the manager throws disabledErr, which preserves the
// sentinel as its cause.

function causeOf(err: unknown): unknown {
  return (err as Error).cause;
}

describe("[plugins].disabled", () => {
  it("refuses a disabled builtin", async () => {
    const m = newManager("");
    await m.setDisabled(["shell"]);
    const err = (await m.startMCPBuiltin("shell").then(
      () => null,
      (e: unknown) => e,
    )) as Error | null;
    expect(err).not.toBeNull();
    expect(causeOf(err)).toBe(ErrPluginDisabled);
  });

  it("refuses before anything is spawned", async () => {
    const m = newManager("");
    await m.setDisabled(["shell"]);
    await m.setBuiltinBinary("/nonexistent/nine");
    const err = (await m.startMCPBuiltin("shell").then(
      () => null,
      (e: unknown) => e,
    )) as Error | null;
    expect(err).not.toBeNull();
    expect(causeOf(err)).toBe(ErrPluginDisabled); // not a spawn failure
  });

  it("refuses a disabled binary plugin", async () => {
    const m = newManager("");
    await m.setDisabled(["browser"]);
    const err = (await m.start("/some/dir/browser").then(
      () => null,
      (e: unknown) => e,
    )) as Error | null;
    expect(err).not.toBeNull();
    expect(causeOf(err)).toBe(ErrPluginDisabled);
  });

  it("tryStart reports a disabled plugin as a decision, not a failure", async () => {
    const m = newManager("");
    await m.setDisabled(["shell", "http"]);

    expect(await m.tryStartMCPBuiltin("shell")).toBeNull();
    expect(await m.tryStart("browser")).toBeNull(); // absent, not disabled
    expect(await m.tryStartMCPBuiltin("http")).toBeNull();

    // Only the disabled ones are recorded; `browser` was merely absent, which
    // is a different thing and must not be reported as switched off.
    const got = (await m.disabledSkipped()).sort();
    expect(got).toEqual(["http", "shell"]);
  });

  it("deduplicates the recorded skips", async () => {
    const m = newManager("");
    await m.setDisabled(["shell"]);
    await m.tryStartMCPBuiltin("shell");
    await m.tryStartMCPBuiltin("shell");
    expect(await m.disabledSkipped()).toHaveLength(1);
  });

  it("is not disabled by default", async () => {
    const m = newManager("");
    expect(await m.isDisabled("shell")).toBe(false);
    expect(await m.disabledSkipped()).toEqual([]);
  });

  it("replaces the set rather than accumulating", async () => {
    const m = newManager("");
    await m.setDisabled(["shell"]);
    await m.setDisabled(["http"]);
    expect(await m.isDisabled("shell")).toBe(false);
    expect(await m.isDisabled("http")).toBe(true);
  });

  it("reports unmatched names as typos", async () => {
    const m = newManager("");
    await m.setDisabled(["shell", "shel", "nosuchplugin"]);
    await m.tryStartMCPBuiltin("shell"); // the real one is refused and recorded
    expect(await m.unmatchedDisabled()).toEqual(["nosuchplugin", "shel"]);
  });

  it("reports nothing when every name matched", async () => {
    const m = newManager("");
    await m.setDisabled(["shell", "time"]);
    await m.tryStartMCPBuiltin("shell");
    await m.tryStartMCPBuiltin("time");
    expect(await m.unmatchedDisabled()).toEqual([]);
  });

  it("refuses a disabled MCP server by its instance name", async () => {
    const m = newManager("");
    await m.setDisabled([mcpInstanceName("github")]);

    const spec = { name: "github", command: "/nonexistent/mcp-server" } as ServerSpec;
    expect(await m.tryStartMCPServer(spec)).toBeNull();
    expect(await m.disabledSkipped()).toEqual(["mcp:github"]);

    // Disabling one instance must not disable the others.
    expect(await m.isDisabled("mcp:other")).toBe(false);
    expect(await m.isDisabled(mcpInstanceName("slack"))).toBe(false);
  });

  it("derives a safe socket path for instance names", () => {
    const p = allocSocketPath(mcpInstanceName("github"));
    expect(path.dirname(p)).toBe(socketDir);
    expect(path.basename(p)).not.toMatch(/[:/]/);
  });
});
