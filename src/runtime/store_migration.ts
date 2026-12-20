import fs from "node:fs/promises";
import path from "node:path";
import { SpillPathPrefix } from "../agent/spill.js";
import { log } from "../util/logger.js";
import type { Store } from "../memory/db.js";
import { WorkspaceStateDir } from "./workspace_trash.js";

// migratedStoreDir holds a file whose path was already taken in the workspace.
// Under .nine/ so it is out of the operator's version control and out of the
// scan, and named so an operator reading it knows where it came from.
const migratedStoreDir = WorkspaceStateDir + "/migrated-store";

// MigrateStoredFilesToWorkspace moves agent-authored files out of the `files`
// table and into the workspace, once.
//
// Until this change an agent had two places to put a file, and the memory file
// store was one of them. Retiring `file_store` without moving what it holds
// would strand every file an agent saved there: still in the database, no
// longer reachable by any tool.
//
// Same relative path, deliberately. An agent that recorded "notes/x.md" with
// memory_set, or named it in a skill, finds it at that path in the workspace —
// the migration is invisible to anything that remembered where it put a file.
//
// A path already occupied in the workspace is a different file with the same
// name, so it goes to .nine/migrated-store/ and is logged rather than
// overwriting what is there.
//
// It cannot be an R-MEM.10 migration step: those commit atomically with a
// schema version bump, and this writes outside the database. It runs from
// bootstrap, and re-runs safely because a row is deleted only after its file
// exists on disk.
export async function migrateStoredFilesToWorkspace(store: Store | null, root: string): Promise<void> {
  if (store === null || root === "") {
    return;
  }
  let paths: string[] | null;
  try {
    paths = store.fileList("");
  } catch (err) {
    log.warn("store migration: cannot list stored files", "err", err);
    return;
  }
  if (paths === null) return;

  let moved = 0;
  let displaced = 0;
  for (const p of paths) {
    // Spilled output stays where it is: the store is its home, and the
    // retention sweep still owns it (R-MEM.9).
    if (p.startsWith(SpillPathPrefix)) {
      continue;
    }
    let content: string;
    let found: boolean;
    try {
      [content, found] = store.fileFetch(p);
    } catch (err) {
      log.debug("store migration: cannot fetch", "path", p, "err", err);
      continue;
    }
    if (!found) {
      continue;
    }

    const [dest, wasDisplaced] = await migrationDestination(root, p);
    try {
      await fs.mkdir(path.dirname(dest), { recursive: true });
    } catch (err) {
      log.warn("store migration: cannot create directory", "path", p, "err", err);
      continue;
    }
    try {
      // agent-authored content, in the operator's own workspace
      await fs.writeFile(dest, content, { mode: 0o644 });
    } catch (err) {
      log.warn("store migration: cannot write file", "path", p, "err", err);
      continue;
    }
    // Only now: a row deleted before its file exists loses the file.
    try {
      store.fileDelete(p);
    } catch (err) {
      log.warn("store migration: cannot drop row", "path", p, "err", err);
      continue;
    }
    moved++;
    if (wasDisplaced) {
      displaced++;
      log.info("store migration: workspace path was taken", "stored_path", p, "written_to", dest);
    }
  }
  if (moved > 0) {
    log.info("migrated stored files into the workspace", "files", moved, "displaced", displaced, "root", root);
  }
}

// migrationDestination picks where a stored file lands: its own path, or a
// parallel tree when something is already there.
export async function migrationDestination(root: string, stored: string): Promise<[dest: string, displaced: boolean]> {
  const clean = cleanPosix(stored.startsWith("/") ? stored.slice(1) : stored).split("/").join(path.sep);
  const dest = path.join(root, clean);
  try {
    await fs.stat(dest);
    return [path.join(root, migratedStoreDir.split("/").join(path.sep), clean), true];
  } catch {
    return [dest, false];
  }
}

// cleanPosix is Go's path.Clean for slash paths: collapse slashes, resolve "."
// and ".." lexically, drop the trailing slash ("" and "." clean to ".").
// (@types/node's PlatformPath has no clean, hence this.)
function cleanPosix(p: string): string {
  if (p === "") return ".";
  const rooted = p.startsWith("/");
  const out: string[] = [];
  for (const part of p.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else if (!rooted) out.push("..");
      continue;
    }
    out.push(part);
  }
  let s = (rooted ? "/" : "") + out.join("/");
  if (s === "") s = ".";
  return s;
}
