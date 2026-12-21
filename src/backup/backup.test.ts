import { mkdtemp, stat, writeFile, utimes } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DBEntry, newTempDir, removeTemp, TempMaxAgeMs, TempPrefix } from "./backup.js";

// Go's tests point TMPDIR at a temp dir; the TS port reads os.tmpdir(), which
// honors TMPDIR on POSIX.
const realTmp = os.tmpdir();

describe("removeTemp", () => {
  beforeEach(() => {
    process.env.TMPDIR = realTmp;
  });
  afterEach(() => {
    process.env.TMPDIR = realTmp;
  });

  it("removes only a backup's directory", async () => {
    const dir = await newTempDir();
    const file = path.join(dir, DBEntry);
    await writeFile(file, "x");

    const other = path.join(realTmp, "nine-backup-keep-test.db");
    await writeFile(other, "x");
    try {
      await expect(removeTemp(other)).rejects.toThrow();
      expect(existsSync(other)).toBe(true);
    } finally {
      await (await import("node:fs/promises")).rm(other, { force: true });
    }

    await removeTemp(file);
    expect(existsSync(dir)).toBe(false);
  });

  it("newTempDir sweeps abandoned ones", async () => {
    const old = await mkdtemp(path.join(realTmp, TempPrefix));
    const stale = new Date(Date.now() - 2 * TempMaxAgeMs);
    await utimes(old, stale, stale);

    const fresh = await newTempDir();
    try {
      expect(existsSync(old)).toBe(false);
      const st = await stat(fresh);
      expect(st.isDirectory()).toBe(true);
    } finally {
      await (await import("node:fs/promises")).rm(fresh, { recursive: true, force: true });
    }
  });
});
