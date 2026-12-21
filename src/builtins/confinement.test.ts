import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The built-ins share the nine entry, so a plugin child could in principle run
// any of nine's startup. These tests pin that it runs none of it (R-PLUG.13):
// they spawn the CLI directly, with the cwd and env a plugin inherits.
const nineBin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../dist/cmd/nine/main.js");

const expectServingMs = 2_000;
const expectExitMs = 30_000;

// serveChild starts `nine mcp serve <name>` with a hostile environment — a cwd
// and $HOME that both contain an unparseable nine.toml — and returns the
// combined output and the exit error (null if it was still serving).
async function serveChild(name: string, budgetMs: number, env: string[]): Promise<{ out: string; waitErr: Error | null; binDir: string }> {
  const binDir = mkdtempSync(path.join(os.tmpdir(), "nine-confine-"));
  const workdir = mkdtempSync(path.join(os.tmpdir(), "nine-confine-ws-"));
  try {
    // An unparseable config: if the child reads it, LoadDefault logs "ignoring
    // unusable config file" — a positive signal the read happened.
    writeFileSync(path.join(workdir, "nine.toml"), "not valid toml [[[\n", "utf8");

    const envRecord: Record<string, string> = { PATH: "/usr/bin:/bin", HOME: workdir };
    for (const kv of env) {
      const i = kv.indexOf("=");
      envRecord[kv.slice(0, i)] = kv.slice(i + 1);
    }

    const child = spawn(process.execPath, [nineBin, "mcp", "serve", name], {
      cwd: workdir,
      env: envRecord,
    });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));

    const waitErr = await new Promise<Error | null>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve(null); // still serving: the healthy case for a valid invocation
      }, budgetMs);
      child.on("exit", (code, signal) => {
        clearTimeout(timer);
        resolve(new Error(`exit code ${code ?? signal}`));
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve(err);
      });
    });
    return { out, waitErr, binDir };
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
}

// mustHaveRun fails when the child never served at all: both config tests
// assert an absence, so a child that exited instantly would satisfy them
// without testing anything.
function mustHaveRun(name: string, out: string): void {
  expect(out, `${name} is not a built-in any more, so this test proves nothing:\n${out}`).not.toContain(
    "unknown built-in plugin",
  );
}

describe("builtin confinement", () => {
  it("a serving child reads no operator config", async () => {
    const sock = path.join(mkdtempSync(path.join(os.tmpdir(), "nine-confine-sock-")), "p.sock");
    try {
      const { out, binDir } = await serveChild("shell", expectServingMs, [
        `NINE_PLUGIN_SOCKET=${sock}`,
        "NINE_LOG_FILE=off",
      ]);
      mustHaveRun("shell", out);
      expect(out).not.toContain("ignoring unusable config file");
      // Belt and braces: read nine.log if one appeared.
      try {
        const b = await (await import("node:fs/promises")).readFile(path.join(binDir, "nine.log"), "utf8");
        expect(b).not.toContain("ignoring unusable config file");
      } catch {
        // no log file: the healthy case
      }
    } finally {
      rmSync(path.dirname(sock), { recursive: true, force: true });
    }
  });

  it("a serving child writes no log file", async () => {
    const sock = path.join(mkdtempSync(path.join(os.tmpdir(), "nine-confine-sock-")), "p.sock");
    try {
      const { out, binDir } = await serveChild("shell", expectServingMs, [`NINE_PLUGIN_SOCKET=${sock}`]);
      mustHaveRun("shell", out);
      try {
        const b = await (await import("node:fs/promises")).readFile(path.join(binDir, "nine.log"), "utf8");
        throw new Error(`plugin child wrote nine.log:\n${b}`);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    } finally {
      rmSync(path.dirname(sock), { recursive: true, force: true });
    }
  });

  it("refuses to serve without NINE_PLUGIN_SOCKET (fail closed)", async () => {
    const { out, waitErr } = await serveChild("shell", expectExitMs, []); // no NINE_PLUGIN_SOCKET
    expect(waitErr).not.toBeNull(); // non-zero exit
    expect(out).toContain("NINE_PLUGIN_SOCKET");
  }, 60_000);

  it("rejects an unknown name without the plugin-validate usage", async () => {
    const sock = path.join(mkdtempSync(path.join(os.tmpdir(), "nine-confine-sock-")), "p.sock");
    try {
      const { out, waitErr } = await serveChild("nope", expectExitMs, [`NINE_PLUGIN_SOCKET=${sock}`]);
      expect(waitErr).not.toBeNull();
      expect(out).toContain("nope");
      expect(out).not.toContain("plugin validate");
    } finally {
      rmSync(path.dirname(sock), { recursive: true, force: true });
    }
  }, 60_000);
});
