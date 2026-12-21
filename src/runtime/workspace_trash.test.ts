import { mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { WorkspaceStateDir, WorkspaceTrashDir, prepareWorkspaceState, sweepTrash } from "./workspace_trash.js";

// Port of internal/runtime/workspace_trash_test.go.

// seedTrashEntry writes one trash entry as the file tools write them:
// .nine/trash/<UTC>-<random>/<original relative path>.
function seedTrashEntry(root: string, at: Date, rel: string, body: string): string {
  const fmt = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  // Two entries seeded in the same second need distinct names; the suffix is
  // random in production, and unique-per-call here.
  let name = "";
  for (let i = 0; ; i++) {
    name = `${fmt(at)}-${String.fromCharCode("a".charCodeAt(0) + i)}0000000`;
    if (!existsSync(path.join(root, WorkspaceTrashDir, name))) break;
  }
  const full = path.join(root, WorkspaceTrashDir, name, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, body);
  return name;
}

function trashEntryNames(root: string): string[] {
  return readdirSync(path.join(root, WorkspaceTrashDir));
}

describe("prepareWorkspaceState", () => {
  // The workspace is frequently a git repository the operator mounted. A trash
  // directory turning up in `git status` after every edit is noise they cannot
  // switch off, and something they might commit by accident.
  it("creates a trash directory that ignores itself", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "nine-trash-"));
    await prepareWorkspaceState(root);

    expect(existsSync(path.join(root, WorkspaceTrashDir))).toBe(true);
    const body = readFileSync(path.join(root, WorkspaceStateDir, ".gitignore"), "utf8");
    expect(body.trim()).toBe("*");
  });

  // An operator's own edit to the ignore file survives a restart.
  it("is idempotent", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "nine-trash-"));
    await prepareWorkspaceState(root);
    const custom = "*\n!keep-me\n";
    writeFileSync(path.join(root, WorkspaceStateDir, ".gitignore"), custom);
    await prepareWorkspaceState(root);
    expect(readFileSync(path.join(root, WorkspaceStateDir, ".gitignore"), "utf8")).toBe(custom);
  });
});

describe("sweepTrash", () => {
  // Age is read from the entry's name, not the file's mtime: a rename
  // preserves mtime, so a trashed file still reports when it was last
  // *written*, which can be months before anyone deleted it.
  it("removes expired entries by name-encoded age", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "nine-trash-"));
    await prepareWorkspaceState(root);
    const old = seedTrashEntry(root, new Date(Date.now() - 10 * 24 * 3_600_000), "notes/old.md", "stale");
    const fresh = seedTrashEntry(root, new Date(Date.now() - 3_600_000), "notes/new.md", "recent");

    // The old entry's file is given a recent mtime, so a sweep keyed on mtime
    // would keep exactly the wrong one.
    const now = new Date();
    utimesSync(path.join(root, WorkspaceTrashDir, old, "notes", "old.md"), now, now);

    await sweepTrash(root, 7 * 24 * 3_600_000, 1 << 30);

    const names = trashEntryNames(root);
    expect(names.length).toBe(1);
    expect(names[0]).toBe(fresh);
  });

  // Age alone is not enough: a week of large deletions can outgrow a volume
  // long before anything expires, and the trash sits on the operator's own
  // disk.
  it("enforces the size bound oldest first", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "nine-trash-"));
    await prepareWorkspaceState(root);
    const body = "x".repeat(4096);
    const oldest = seedTrashEntry(root, new Date(Date.now() - 3 * 3_600_000), "a.txt", body);
    const middle = seedTrashEntry(root, new Date(Date.now() - 2 * 3_600_000), "b.txt", body);
    const newest = seedTrashEntry(root, new Date(Date.now() - 3_600_000), "c.txt", body);

    // Room for one entry only.
    await sweepTrash(root, 7 * 24 * 3_600_000, 5000);

    const names = trashEntryNames(root);
    expect(names.length).toBe(1);
    expect(names[0]).toBe(newest);
    for (const gone of [oldest, middle]) {
      expect(existsSync(path.join(root, WorkspaceTrashDir, gone)), `${gone} survived the size sweep`).toBe(false);
    }
  });

  // A retention of 0 disables the age bound. The size bound still applies, so
  // "keep things longer" never means "keep everything for ever".
  it("with retention disabled keeps age but not size", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "nine-trash-"));
    await prepareWorkspaceState(root);
    const ancient = seedTrashEntry(root, new Date(Date.now() - 400 * 24 * 3_600_000), "a.txt", "tiny");

    await sweepTrash(root, 0, 1 << 30);
    let names = trashEntryNames(root);
    expect(names.length).toBe(1);
    expect(names[0]).toBe(ancient);

    await sweepTrash(root, 0, 1);
    names = trashEntryNames(root);
    expect(names.length).toBe(0);
  });

  // A directory nobody here created is not a housekeeping decision to make
  // quietly: the trash lives inside the operator's workspace.
  it("leaves unrecognized directories alone", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "nine-trash-"));
    await prepareWorkspaceState(root);
    const stranger = path.join(root, WorkspaceTrashDir, "not-an-entry");
    mkdirSync(stranger, { recursive: true });
    seedTrashEntry(root, new Date(Date.now() - 30 * 24 * 3_600_000), "a.txt", "stale");

    await sweepTrash(root, 7 * 24 * 3_600_000, 1 << 30);

    expect(statSync(stranger).isDirectory()).toBe(true);
  });

  // A missing trash is an empty trash, not an error to log on every tick.
  it("tolerates a missing trash directory", async () => {
    await sweepTrash(mkdtempSync(path.join(tmpdir(), "nine-trash-")), 7 * 24 * 3_600_000, 1 << 30);
  });
});
