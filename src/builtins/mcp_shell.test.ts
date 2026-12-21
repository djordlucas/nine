import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { newManager, type Manager, type Plugin } from "../plugin/manager.js";
import { callTool, connect } from "../mcp/client.js";
import type { ServerSpec } from "../mcp/mcp.js";

const nineBin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../dist/cmd/nine/main.js");

const started: Array<[Plugin, Manager]> = [];
afterEach(async () => {
  for (const [p, m] of started.splice(0)) {
    await m.stop(p).catch(() => {});
  }
});

// startMCP launches one built-in through the manager's MCP launch path.
async function startMCP(name: string, ...extraEnv: string[]): Promise<[Plugin, Manager]> {
  const m = newManager("");
  await m.setBuiltinBinary(nineBin);
  const p = await m.startMCPBuiltin(name, ...extraEnv);
  started.push([p, m]);
  return [p, m];
}

describe("shell over MCP", () => {
  it("describes with the roster unchanged", async () => {
    const [p] = await startMCP("shell");
    expect(p.name).toBe("shell");
    expect(p.tools).toHaveLength(1);
    expect(p.tools[0]?.name).toBe("shell");
    expect(JSON.stringify(p.tools[0]?.input_schema ?? {}).length).toBeGreaterThan(2);
    expect(p.tools[0]?.description).not.toBe("");
  });

  it("echoes through the MCP path", async () => {
    const [p, m] = await startMCP("shell");
    const r = await m.call(undefined, p, "shell", { command: "echo hello-mcp" });
    const out = JSON.parse(r.output) as { stdout: string; exit_code: number };
    expect(out.stdout).toContain("hello-mcp");
    expect(out.exit_code).toBe(0);
  });

  it("runs in the workspace", async () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), "nine-mcpshell-ws-"));
    try {
      writeFileSync(path.join(ws, "notes.txt"), "pangolin-8321\n", "utf8");
      const [p, m] = await startMCP("shell", `NINE_WORKSPACE=${ws}`);
      const r = await m.call(undefined, p, "shell", { command: "cat notes.txt" });
      expect(r.output).toContain("pangolin-8321");
      const r2 = await m.call(undefined, p, "shell", { command: "pwd -P" });
      const pwd = JSON.parse(r2.output) as { stdout: string };
      const { realpathSync } = await import("node:fs");
      expect(pwd.stdout.trim()).toBe(realpathSync(ws));
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("times out", async () => {
    const [p, m] = await startMCP("shell");
    const err = await m.call(undefined, p, "shell", { command: "sleep 10", timeout: 1 }).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).not.toBeNull();
    expect(err!.message).toContain("timed out");
  });

  // The guard fires on the MCP path: the handler is shared, but this pins that
  // the error survives the isError → error mapping.
  it("blocks destructive commands", async () => {
    const [p, m] = await startMCP("shell");
    const err = await m.call(undefined, p, "shell", { command: "rm -rf /tmp/foo" }).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).not.toBeNull();
    expect(err!.message).toContain("blocked");
  });

  // [plugins].disabled blocks the built-in's start path by wire name (R-PLUG.14),
  // and the refusal counts as matched.
  it("a disabled builtin refuses to start", async () => {
    const m = newManager("");
    await m.setBuiltinBinary(nineBin);
    await m.setDisabled(["shell"]);

    const p = await m.tryStartMCPBuiltin("shell");
    expect(p).toBeNull();
    expect(await m.unmatchedDisabled()).toHaveLength(0);
  });

  // The stdio opt-in: `nine mcp serve shell` with NINE_MCP_TRANSPORT=stdio
  // serves MCP on its pipes, no socket needed.
  it("serves over stdio", async () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), "nine-mcpshell-stdio-"));
    try {
      const spec: ServerSpec = {
        name: "shell",
        command: process.execPath,
        args: [nineBin, "mcp", "serve", "shell"],
        env: { NINE_MCP_TRANSPORT: "stdio", NINE_WORKSPACE: ws },
      } as ServerSpec;

      const { conn, tools } = await connect(AbortSignal.timeout(30_000), spec);
      try {
        expect(tools).toHaveLength(1);
        expect(tools[0]?.name).toBe("shell");

        const out = await callTool(undefined, conn, "shell", { command: "echo stdio-shell" });
        expect(out).toContain("stdio-shell");

        const err = await callTool(undefined, conn, "shell", { command: "rm -rf /tmp/foo" }).then(
          () => null,
          (e: unknown) => e as Error,
        );
        expect(err).not.toBeNull();
        expect(err!.message).toContain("blocked");
      } finally {
        await conn.stop();
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
