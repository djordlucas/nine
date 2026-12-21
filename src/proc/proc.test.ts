import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { allocSocketPath, isStopSignalErr, waitForSocket, watchProcess } from "./proc.js";

function tempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "nine-proc-test-"));
}

describe("watchProcess", () => {
  it("reports a plain nonzero exit", async () => {
    const cmd = spawn("sh", ["-c", "exit 3"]);
    const w = watchProcess(cmd);
    expect(w.exited()).toBe(false);
    // TS port: wait() resolves with the Wait result (Go's Wait error) rather
    // than rejecting; non-null means the process failed.
    const err = await w.wait();
    expect(err).toBeInstanceOf(Error);
    expect(w.exited()).toBe(true);
    expect(isStopSignalErr(err)).toBe(false);
  });

  it("reports a stop-signal exit", async () => {
    const cmd = spawn("sleep", ["30"]) as ChildProcess;
    const w = watchProcess(cmd);
    cmd.kill("SIGTERM");
    const err = await w.wait();
    expect(err).toBeInstanceOf(Error);
    expect(isStopSignalErr(err)).toBe(true);
  });
});

describe("waitForSocket", () => {
  it("fails fast when the process died without listening", async () => {
    const cmd = spawn("sh", ["-c", "exit 0"]);
    const w = watchProcess(cmd);
    const dir = tempDir();
    try {
      await expect(waitForSocket(path.join(dir, "never.sock"), 30_000, w)).rejects.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("times out when nothing listens", async () => {
    const dir = tempDir();
    const start = Date.now();
    try {
      await expect(waitForSocket(path.join(dir, "never.sock"), 200, null)).rejects.toThrow();
      expect(Date.now() - start).toBeGreaterThanOrEqual(200);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("allocSocketPath", () => {
  it("allocates unique sanitized paths inside dir", () => {
    const dir = tempDir();
    try {
      const a = allocSocketPath(dir, "mcp:github/evil");
      const b = allocSocketPath(dir, "mcp:github/evil");
      expect(a).not.toBe(b);
      expect(path.dirname(a)).toBe(dir);
      expect(path.basename(a)).toMatch(/^mcp-github-evil\..+\.sock$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
