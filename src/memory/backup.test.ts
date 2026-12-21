import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openReadOnly } from "./db.js";
import { openTestStore } from "./helpers.test.js";
import "./kv.js";
import "./backup.js";

// Port of internal/memory/backup_test.go.
describe("backup to snapshot", () => {
  it("writes a complete, openable database with no sidecars", async () => {
    const store = await openTestStore();
    store.set("k", "v");

    const dst = path.join(mkdtempSync(path.join(os.tmpdir(), "nine-backup-")), "snap.db");
    const abs = await store.backupTo(dst);
    expect(abs).toBe(dst);

    // No sidecars: VACUUM INTO writes one self-contained file.
    expect(existsSync(`${dst}-wal`)).toBe(false);
    expect(existsSync(`${dst}-shm`)).toBe(false);

    const restored = await openReadOnly(dst);
    try {
      const [got, found] = restored.get("k");
      expect(found).toBe(true);
      expect(got).toBe("v");
    } finally {
      restored.close();
      rmSync(path.dirname(dst), { recursive: true, force: true });
    }
  });

  it("refuses an existing destination instead of replacing it", async () => {
    const store = await openTestStore();
    const dst = path.join(mkdtempSync(path.join(os.tmpdir(), "nine-backup-")), "snap.db");
    writeFileSync(dst, "existing", { mode: 0o600 });

    await expect(store.backupTo(dst)).rejects.toThrow();
    expect(readFileSync(dst, "utf8")).toBe("existing");
    rmSync(path.dirname(dst), { recursive: true, force: true });
  });

  it("rejects bad paths", async () => {
    const store = await openTestStore();
    const dir = mkdtempSync(path.join(os.tmpdir(), "nine-backup-"));
    await expect(store.backupTo("")).rejects.toThrow();
    await expect(store.backupTo(path.join(dir, "nope", "snap.db"))).rejects.toThrow();
    rmSync(dir, { recursive: true, force: true });
  });
});
