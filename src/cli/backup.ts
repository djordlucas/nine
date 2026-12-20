// Port of internal/cli/backup.go.
import type { Stats } from "node:fs";
import { stat, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";

import { writeArchive } from "../backup/backup.js";
import { databasePath, type Config } from "../config/index.js";
import { openReadOnly } from "../memory/db.js";
import { archiveDBEntry, isArchivePath } from "./archive.js";
import { CLI } from "./commands.js";
import { asError, goErrText, goFprint } from "./index.js";
import { patchClass } from "../util/patch.js";

declare module "./commands.js" {
  interface CLI {
    backup(cfg: Config, dest: string): Promise<Error | null>;
    backupStore(cfg: Config, dest: string): Promise<Error | null>;
    backupArchive(cfg: Config, dest: string): Promise<Error | null>;
  }
}

// Backup writes a consistent snapshot to path. The extension names the shape:
// `.db` is the store alone, `.tar.gz` is the store and the workspace together.
//
// It opens the store read-only and runs `VACUUM INTO` (memory.BackupTo), so it
// takes a WAL snapshot without ever blocking, or being blocked by, a running
// daemon's writer — the same posture `nine trace` uses. The daemon does not
// need to be stopped, and does not need to be running.
patchClass(() => CLI, "backup", async function (this: CLI, cfg: Config, dest: string): Promise<Error | null> {
  if (isArchivePath(dest)) {
    return this.backupArchive(cfg, dest);
  }
  return this.backupStore(cfg, dest);
});

// backupStore writes the database snapshot alone.
patchClass(() => CLI, "backupStore", async function (this: CLI, cfg: Config, dest: string): Promise<Error | null> {
  const dbPath = await databasePath(cfg);
  let store;
  try {
    store = await openReadOnly(dbPath);
  } catch (e) {
    return new Error(`open memory store: ${goErrText(e)}`, { cause: e });
  }
  try {
    const abs = await store.backupTo(dest);
    let size = "unknown size";
    try {
      const info = await stat(abs);
      size = humanBytes(info.size);
    } catch {
      //nolint:errcheck — size stays "unknown size"
    }
    goFprint(this.out, "snapshot written: %s (%s)\nsource: %s\n", abs, size, dbPath);
    return null;
  } finally {
    store.close(); // defer store.Close() //nolint:errcheck
  }
});

// humanBytes renders a byte count for a person reading one line of output.
function humanBytes(n: number): string {
  const unit = 1024;
  if (n < unit) {
    return `${n} B`;
  }
  let div = unit;
  let exp = 0;
  for (let v = Math.floor(n / unit); v >= unit; v = Math.floor(v / unit)) {
    div *= unit;
    exp++;
  }
  return `${(n / div).toFixed(1)} ${"KMGTPE".charAt(exp)}iB`;
}

// backupArchive writes the store and the workspace into one gzipped tar.
//
// The snapshot is staged beside the destination rather than in the system temp
// directory: a workspace-sized archive wants the space where the operator
// pointed it, and a same-filesystem staging area keeps the copy local.
patchClass(() => CLI, "backupArchive", async function (this: CLI, cfg: Config, dest: string): Promise<Error | null> {
  const dbPath = await databasePath(cfg);
  const abs = path.resolve(dest); // filepath.Abs
  try {
    await stat(abs);
    return new Error(`${abs} already exists; write the archive to a new path rather than replacing one`);
  } catch {
    // Go: if _, err := os.Stat(abs); err == nil { … } — any error means "not there"
  }
  const workRoot = cfg.workspace.root;
  if (workRoot === "") {
    return new Error("no workspace is configured ([workspace].root), so there are no files to archive; " +
      "back up the store alone with a .db destination");
  }
  try {
    await stat(workRoot);
  } catch (e) {
    return new Error(`workspace ${workRoot}: ${goErrText(e)}`, { cause: e });
  }

  let stage: string;
  try {
    stage = await mkdtemp(path.join(path.dirname(abs), ".nine-backup-"));
  } catch (e) {
    return new Error(`create staging directory: ${goErrText(e)}`, { cause: e });
  }
  try {
    let store;
    try {
      store = await openReadOnly(dbPath);
    } catch (e) {
      return new Error(`open memory store: ${goErrText(e)}`, { cause: e });
    }
    let staged: string;
    try {
      staged = await store.backupTo(path.join(stage, archiveDBEntry));
    } catch (e) {
      return asError(e); // Go: staged, err := store.BackupTo(…); store.Close(); if err != nil { return err }
    } finally {
      store.close(); //nolint:errcheck
    }

    let counts;
    try {
      counts = await writeArchive(abs, staged, workRoot);
    } catch (e) {
      await rm(abs, { force: true }).catch(() => undefined); // a half-written archive is worse than none
      return asError(e);
    }

    let size = "unknown size";
    let info: Stats | null = null;
    try {
      info = await stat(abs);
      size = humanBytes(info.size);
    } catch {
      //nolint:errcheck
    }
    goFprint(this.out, "archive written: %s (%s)\n", abs, size);
    goFprint(this.out, "  store:     %s\n", dbPath);
    goFprint(this.out, "  workspace: %s (%d files)\n", workRoot, counts.files);
    if (counts.skipped > 0) {
      goFprint(this.out, "  skipped:   %d non-regular entries (symlinks, sockets, devices)\n", counts.skipped);
    }
    return null;
  } finally {
    await rm(stage, { recursive: true, force: true }).catch(() => undefined); // defer os.RemoveAll(stage)
  }
});
