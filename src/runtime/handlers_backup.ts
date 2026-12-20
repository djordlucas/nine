import fs from "node:fs/promises";
import path from "node:path";
import * as backup from "../backup/backup.js";
import * as protocol from "../protocol/index.js";
import { Daemon, type MsgEncoder } from "./daemon.js";

// handleBackup writes a snapshot of the store, and with r.workspace the
// workspace beside it, into a temporary file for the API server to stream as a
// download (adr/web-ui.md §4). The API server may not open the database
// (spec/contracts/api.md API-A-1), so the daemon writes it; both run on one
// machine, as the socket between them requires.
export async function handleBackup(d: Daemon, enc: MsgEncoder, r: protocol.BackupReq): Promise<void> {
  if (d.store === null) {
    enc.encode(protocol.newErrorMsg("no store to back up"));
    return;
  }
  if (r.workspace && d.workspaceRoot === "") {
    enc.encode(protocol.newErrorMsg("no workspace is configured ([workspace].root); back up the store alone"));
    return;
  }
  let res: protocol.BackupResult;
  try {
    res = await writeBackup(d, r.workspace, new Date());
  } catch (err) {
    enc.encode(protocol.newErrorMsg("backup: " + (err as Error).message));
    return;
  }
  enc.encode(protocol.newTextMsg(protocol.TypeBackup, JSON.stringify(res)));
}

export async function writeBackup(d: Daemon, withWorkspace: boolean, now: Date): Promise<protocol.BackupResult> {
  const dir = await backup.newTempDir();
  let err: Error | null = null;
  try {
    const stamp = utcStamp(now);
    // Per-agent layout (adr/agents-concept.md A4): the snapshot is a tar of the
    // registry db plus every agents/<id>.db, each VACUUM INTO its own file so
    // each is consistent by construction (Q33).
    let res: protocol.BackupResult;
    const bd = d.store as unknown as { backupDBs?: (dir: string) => Promise<backup.DBFile[]> };
    if (typeof bd.backupDBs === "function") {
      const dbs = await bd.backupDBs(dir);
      const workRoot = withWorkspace ? d.workspaceRoot : "";
      const archive = path.join(dir, "nine-" + stamp + ".tar.gz");
      const counts = await backup.writeArchiveDBs(archive, dbs, workRoot);
      res = { path: archive, name: path.basename(archive), bytes: 0, files: counts.files, skipped: counts.skipped };
    } else {
      const db = await d.store!.backupTo(path.join(dir, backup.DBEntry));
      res = { path: db, name: "nine-" + stamp + ".db", bytes: 0 };
      if (withWorkspace) {
        const archive = path.join(dir, "nine-" + stamp + ".tar.gz");
        const counts = await backup.writeArchive(archive, db, d.workspaceRoot);
        await fs.rm(db, { force: true }); // it is inside the archive now
        res = { path: archive, name: path.basename(archive), bytes: 0, files: counts.files, skipped: counts.skipped };
      }
    }
    const info = await fs.stat(res.path);
    res.bytes = info.size;
    return res;
  } catch (e) {
    err = e as Error;
    throw err;
  } finally {
    if (err !== null) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

// utcStamp renders now as Go's now.UTC().Format("20060102-150405").
function utcStamp(d: Date): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}
