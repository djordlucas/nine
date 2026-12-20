import fs from "node:fs/promises";
import path from "node:path";
import { log } from "../util/logger.js";

// Nine's own bookkeeping inside the workspace. The workspace is the operator's
// directory — frequently a bind mount of one that already holds their data — so
// everything Nine keeps there is confined to one dotted directory that the file
// tools refuse to write and the scan ignores.
export const WorkspaceStateDir = ".nine";
// WorkspaceTrashDir is where a deleted or overwritten file goes instead of
// being destroyed. Inside the workspace, because a path outside the root is
// one the operator never offered — and because a rename within the mount
// costs nothing while a copy across volumes costs the whole file.
export const WorkspaceTrashDir = WorkspaceStateDir + "/trash";

// trashSweepIntervalMs matches the spill sweeper's: both clear debris from work
// that has already finished. (Durations are milliseconds in this port.)
const trashSweepIntervalMs = 3_600_000; // time.Hour

// isNotExist mirrors os.IsNotExist for the fs/promises errors.
function isNotExist(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as NodeJS.ErrnoException).code === "ENOENT";
}

// PrepareWorkspaceState creates the workspace's state directory and keeps it out
// of the operator's version control.
//
// The `.gitignore` is not a courtesy. A workspace is routinely a git repository
// the operator mounted, and a trash directory appearing in `git status` after
// every edit would be noise they cannot turn off — and, worse, something they
// might commit. `*` covers the file itself, so the directory is invisible whole.
export async function prepareWorkspaceState(root: string): Promise<void> {
  if (root === "") {
    return;
  }
  await fs.mkdir(path.join(root, WorkspaceTrashDir), { recursive: true });
  const ignore = path.join(root, WorkspaceStateDir, ".gitignore");
  try {
    await fs.stat(ignore);
    return;
  } catch (err) {
    if (!isNotExist(err)) throw err;
  }
  await fs.writeFile(ignore, "*\n", { mode: 0o644 });
}

// trashEntry is one deletion or overwrite: the directory holding the file, when
// it was trashed, and how much disk it holds.
export interface trashEntry {
  dir: string;
  at: Date;
  bytes: number;
}

// RunTrashSweeper bounds the workspace trash, once at startup and then on every
// tick until the signal aborts.
//
// Two bounds, because one is not enough. Age alone lets a week of large
// deletions outgrow the volume; size alone would keep a single stale file
// forever on a quiet system. Production-only housekeeping, like the spill
// sweeper: a harness that throws its workspace away never starts one.
export async function runTrashSweeper(
  signal: AbortSignal | undefined,
  root: string,
  retentionMs: number,
  maxBytes: number,
): Promise<void> {
  if (root === "") {
    return;
  }
  await sweepTrash(root, retentionMs, maxBytes);
  const timer = setInterval(() => {
    void sweepTrash(root, retentionMs, maxBytes);
  }, trashSweepIntervalMs);
  try {
    await new Promise<void>((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      signal?.addEventListener("abort", () => resolve(), { once: true });
    });
  } finally {
    clearInterval(timer);
  }
}

// sweepTrash removes expired entries, then the oldest remaining entries until
// the trash fits its size bound. Errors are logged rather than returned:
// housekeeping must never take the daemon down.
export async function sweepTrash(root: string, retentionMs: number, maxBytes: number): Promise<void> {
  const trash = path.join(root, WorkspaceTrashDir);
  let entries: trashEntry[];
  try {
    entries = await readTrashEntries(trash);
  } catch (err) {
    if (!isNotExist(err)) {
      log.warn("trash sweep: cannot read the trash", "path", trash, "err", err);
    }
    return;
  }

  let removed = 0;
  let freed = 0;
  const kept: trashEntry[] = [];
  const cutoff = Date.now() - retentionMs;
  for (const e of entries) {
    // A non-positive retention disables the age bound; the size bound below
    // still applies, so "keep everything" is never what this means.
    if (retentionMs > 0 && e.at.getTime() < cutoff) {
      try {
        await fs.rm(e.dir, { recursive: true, force: true });
      } catch (err) {
        log.warn("trash sweep: cannot remove entry", "dir", e.dir, "err", err);
        continue;
      }
      removed++;
      freed += e.bytes;
      continue;
    }
    kept.push(e);
  }

  // Oldest first, so what survives a size sweep is what was deleted most
  // recently — the entries someone is most likely to want back.
  kept.sort((a, b) => a.at.getTime() - b.at.getTime());
  let total = 0;
  for (const e of kept) {
    total += e.bytes;
  }
  for (let i = 0; i < kept.length && maxBytes > 0 && total > maxBytes; i++) {
    const e = kept[i]!;
    try {
      await fs.rm(e.dir, { recursive: true, force: true });
    } catch (err) {
      log.warn("trash sweep: cannot remove entry", "dir", e.dir, "err", err);
      continue;
    }
    total -= e.bytes;
    removed++;
    freed += e.bytes;
  }

  if (removed > 0) {
    log.info("swept workspace trash", "entries", removed, "bytes", freed);
  }
}

// readTrashEntries lists the trash's top-level entries with their age and size.
//
// Age comes from the timestamp in the entry's name, never from the file's own
// mtime: a rename preserves mtime, so a trashed file still reports when it was
// last written, which may be months before anyone deleted it.
export async function readTrashEntries(trash: string): Promise<trashEntry[]> {
  const dirents = await fs.readdir(trash, { withFileTypes: true });
  const out: trashEntry[] = [];
  for (const d of dirents) {
    if (!d.isDirectory()) {
      continue;
    }
    const at = trashEntryTime(d.name);
    if (at === null) {
      // A directory nobody here created. Left alone rather than swept:
      // deleting an unrecognized directory in the operator's workspace is
      // not a housekeeping decision to make quietly.
      continue;
    }
    const dir = path.join(trash, d.name);
    out.push({ dir, at, bytes: await dirSize(dir) });
  }
  return out;
}

// trashEntryTime parses the timestamp prefix of an entry name, which the tools
// write as <RFC3339-ish UTC>-<hex>: 20260920T143015Z-1f2e3d4c.
// Returns null when the name carries no parseable timestamp.
export function trashEntryTime(name: string): Date | null {
  const cut = name.lastIndexOf("-");
  if (cut <= 0) {
    return null;
  }
  const s = name.slice(0, cut);
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(s);
  if (!m) {
    return null;
  }
  const [, y, mo, d, h, mi, se] = m;
  const ms = Date.UTC(+y!, +mo! - 1, +d!, +h!, +mi!, +se!);
  // time.Parse rejects out-of-range fields (month 13, day 32…); Date.UTC
  // rolls them over instead, so verify the round trip.
  const dt = new Date(ms);
  if (
    dt.getUTCFullYear() !== +y! ||
    dt.getUTCMonth() !== +mo! - 1 ||
    dt.getUTCDate() !== +d! ||
    dt.getUTCHours() !== +h! ||
    dt.getUTCMinutes() !== +mi! ||
    dt.getUTCSeconds() !== +se!
  ) {
    return null;
  }
  return dt;
}

export async function dirSize(dir: string): Promise<number> {
  let total = 0;
  // filepath.WalkDir: lexical order, an unreadable entry is skipped (a size
  // estimate must not fail the sweep).
  const walk = async (d: string): Promise<void> => {
    let dirents;
    try {
      dirents = await fs.readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of dirents) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) {
        await walk(p);
      } else {
        try {
          const info = await fs.stat(p);
          total += info.size;
        } catch {
          //nolint:nilerr // a size estimate must not fail the sweep
        }
      }
    }
  };
  await walk(dir);
  return total;
}
