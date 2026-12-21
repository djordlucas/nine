// Port of internal/cli/restore.go.
import { mkdtemp, open, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";

import { databasePath, socketPath, type Config } from "../config/index.js";
import { inspectSnapshot, schemaVersion } from "../memory/backup.js";
import { canConnect } from "../protocol/index.js";
import { archiveDBEntry, archiveWorkPrefix, extractArchive, isArchivePath } from "./archive.js";
import { CLI } from "./commands.js";
import { asError, goErrText, goFprint, goFprintln } from "./index.js";
import { patchClass } from "../util/patch.js";

declare module "./commands.js" {
  interface CLI {
    restore(cfg: Config, src: string): Promise<Error | null>;
    restoreArchive(cfg: Config, src: string, dst: string): Promise<Error | null>;
  }
}

// Restore replaces the live database with a snapshot taken by `nine backup`.
//
// Doing this by hand is four steps in a required order, and the one people skip
// — removing the stale `-wal` and `-shm` sidecars — leaves SQLite pairing the
// restored file with the write-ahead log of the database it replaced. That is
// silent: the daemon starts, and the data is wrong. Encoding the order here is
// the point of the command.
//
// Nothing is deleted. The displaced database and its sidecars are renamed with
// a timestamp, so a restore aimed at the wrong file is itself reversible.
patchClass(() => CLI, "restore", async function (this: CLI, cfg: Config, src: string): Promise<Error | null> {
  let dst = await databasePath(cfg);
  // [memory].path may be relative; the self-restore guard below compares
  // paths, so both sides have to be resolved the same way.
  dst = path.resolve(dst); // filepath.Abs

  // A running daemon holds the database open. Swapping the file underneath it
  // corrupts both the restore and the session state still in flight.
  if (await canConnect(socketPath(cfg))) {
    return new Error("the daemon is running and holds " + dst + " open; stop it first " +
      "(`docker stop <container>`, or interrupt a foreground `nine daemon`)");
  }

  const absSrc = path.resolve(src); // filepath.Abs
  if (absSrc === dst) {
    return new Error(`${absSrc} is the live database, not a snapshot of one`);
  }

  if (isArchivePath(absSrc)) {
    return this.restoreArchive(cfg, absSrc, dst);
  }

  // Check the snapshot before touching anything. A file that is not a Nine
  // database, or one written by a newer Nine, should be refused while the
  // current database is still in place.
  let version: number;
  try {
    version = await inspectSnapshot(absSrc);
  } catch (e) {
    return new Error(`read snapshot ${absSrc}: ${goErrText(e)}`, { cause: e });
  }
  const known = schemaVersion();
  if (version > known) {
    return new Error(`snapshot ${absSrc} is at schema version ${version}; this binary understands ${known} — ` +
      "restore it with the version of nine that wrote it");
  }

  const stamp = utcStamp(new Date());
  let displaced: string[];
  try {
    displaced = await displace(dst, stamp);
  } catch (e) {
    return asError(e);
  }

  try {
    await copyFile(absSrc, dst);
  } catch (e) {
    return new Error(`copy snapshot into place: ${goErrText(e)}`, { cause: e });
  }

  goFprint(this.out, "restored: %s\nfrom:     %s (schema version %d)\n", dst, absSrc, version);
  if (displaced.length === 0) {
    goFprintln(this.out, "nothing was displaced; there was no database at that path");
  } else {
    goFprint(this.out, "displaced: %s\n", displaced[0]);
    for (const p of displaced.slice(1)) {
      goFprint(this.out, "           %s\n", p);
    }
    goFprint(this.out, "undo with: mv %s %s\n", displaced[0], dst);
  }
  if (version < known) {
    goFprint(this.out, "note: schema %d will migrate to %d when the daemon next opens it\n", version, known);
  }
  return null;
});

// displace renames the database and its WAL sidecars out of the way, returning
// the new paths in the order they were moved. The sidecars must go with it: a
// restored database paired with the previous one's write-ahead log is the
// failure this command exists to prevent.
async function displace(dst: string, stamp: string): Promise<string[]> {
  const moved: string[] = [];
  for (const p of [dst, dst + "-wal", dst + "-shm"]) {
    if (!(await exists(p))) {
      continue; // not present; nothing to move
    }
    const to = `${p}.replaced-${stamp}`;
    try {
      await rename(p, to);
    } catch (e) {
      throw new Error(`move ${p} aside: ${goErrText(e)}`, { cause: e });
    }
    moved.push(to);
  }
  return moved;
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

// copyFile writes src to dst, syncing before it returns so the restored
// database is on disk rather than in the page cache when the daemon starts.
async function copyFile(src: string, dst: string): Promise<void> {
  // Path-based streams, not FileHandle.create{Read,Write}Stream: a FileHandle
  // that a stream is still attached to never settles its close() promise, so
  // the deferred close below would hang the whole restore after a successful
  // copy. The path streams own and close their own descriptors; the sync
  // happens on a short-lived handle that no stream ever touched.
  await pipeline(createReadStream(src), createWriteStream(dst, { flags: "wx", mode: 0o600 }));
  let h: FileHandle | null = null;
  try {
    h = await open(dst, "r+");
    await h.sync();
  } finally {
    await h?.close().catch(() => undefined);
  }
}

// utcStamp renders time.Now().UTC().Format("20060102T150405Z").
function utcStamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}` +
    `T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

// restoreArchive unpacks a combined backup: the database and the workspace,
// restored together because they were captured together.
//
// Everything is staged and checked before anything in place is touched, so a
// corrupt or foreign archive fails with the live state untouched. Staging sits
// beside the workspace rather than in the system temp directory, which keeps
// the workspace move a rename on one filesystem instead of a copy of every
// file.
patchClass(() => CLI, "restoreArchive", async function (this: CLI, cfg: Config, src: string, dst: string): Promise<Error | null> {
  const workRoot = cfg.workspace.root;
  if (workRoot === "") {
    return new Error("no workspace is configured ([workspace].root); " +
      "an archive restores the workspace as well and needs somewhere to put it");
  }
  const absWork = path.resolve(workRoot); // filepath.Abs

  let stage: string;
  try {
    stage = await mkdtemp(path.join(path.dirname(absWork), ".nine-restore-"));
  } catch (e) {
    return new Error(`create staging directory: ${goErrText(e)}`, { cause: e });
  }
  try {
    let workFiles: number;
    try {
      workFiles = await extractArchive(src, stage);
    } catch (e) {
      return new Error(`unpack ${src}: ${goErrText(e)}`, { cause: e });
    }

    const stagedDB = path.join(stage, archiveDBEntry);
    if (!(await exists(stagedDB))) {
      return new Error(`${src} holds no ${archiveDBEntry}; it is not a nine backup archive`);
    }
    let version: number;
    try {
      version = await inspectSnapshot(stagedDB);
    } catch (e) {
      return new Error(`read snapshot from ${src}: ${goErrText(e)}`, { cause: e });
    }
    const known = schemaVersion();
    if (version > known) {
      return new Error(`archive ${src} holds schema version ${version}; this binary understands ${known} — ` +
        "restore it with the version of nine that wrote it");
    }

    const stamp = utcStamp(new Date());
    let displacedDB: string[];
    try {
      displacedDB = await displace(dst, stamp);
    } catch (e) {
      return asError(e);
    }
    try {
      await copyFile(stagedDB, dst);
    } catch (e) {
      return new Error(`copy snapshot into place: ${goErrText(e)}`, { cause: e });
    }

    let displacedWork = "";
    const stagedWork = path.join(stage, archiveWorkPrefix.replace(/\/$/, ""));
    if (await exists(stagedWork)) {
      if (await exists(absWork)) {
        displacedWork = `${absWork}.replaced-${stamp}`;
        try {
          await rename(absWork, displacedWork);
        } catch (e) {
          return new Error(`move workspace aside: ${goErrText(e)}`, { cause: e });
        }
      }
      try {
        await rename(stagedWork, absWork);
      } catch (e) {
        return new Error(`install workspace: ${goErrText(e)}`, { cause: e });
      }
    }

    goFprint(this.out, "restored from: %s\n", src);
    goFprint(this.out, "  store:     %s (schema version %d)\n", dst, version);
    goFprint(this.out, "  workspace: %s (%d files)\n", absWork, workFiles);
    for (const p of displacedDB) {
      goFprint(this.out, "  displaced: %s\n", p);
    }
    if (displacedWork !== "") {
      goFprint(this.out, "  displaced: %s\n", displacedWork);
    }
    if (displacedDB.length > 0) {
      goFprint(this.out, "undo with: mv %s %s\n", displacedDB[0], dst);
      if (displacedWork !== "") {
        goFprint(this.out, "           rm -rf %s && mv %s %s\n", absWork, displacedWork, absWork);
      }
    }
    if (version < known) {
      goFprint(this.out, "note: schema %d will migrate to %d when the daemon next opens it\n", version, known);
    }
    return null;
  } finally {
    await rm(stage, { recursive: true, force: true }).catch(() => undefined); // defer os.RemoveAll(stage)
  }
});
