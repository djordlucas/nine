import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLI } from "./commands.js";
import "./restore.js"; // installs restore on CLI
import type { Config } from "../config/index.js";
import { open as openStore, openReadOnly } from "../memory/db.js";
import "../memory/kv.js"; // installs get/set on Store
import "../memory/backup.js"; // installs backupTo on Store

// cfgAt points the CLI at a database path in dir, with a socket path nothing
// listens on so canConnect reports the daemon down.
function cfgAt(dir: string): { cfg: Config; db: string } {
  const db = path.join(dir, "nine.db");
  const cfg = {
    memory: { path: db },
    daemon: { socket_path: path.join(dir, "absent.sock") },
    workspace: { root: "" },
  } as unknown as Config;
  return { cfg, db };
}

const dirs: string[] = [];
const sockets: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const s of sockets.splice(0)) rmSync(s, { force: true });
});
function tmp(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), "nine-restore-"));
  dirs.push(d);
  return d;
}

function newCLI(): { c: CLI; out: () => string } {
  let s = "";
  const c = new CLI({
    out: { write: (x: string | Uint8Array) => { s += x; } },
    err: { write: (x: string | Uint8Array) => { s += x; } },
  });
  return { c, out: () => s };
}

describe("nine restore", () => {
  // The whole point: what backup wrote, restore brings back.
  it("round-trips a snapshot", async () => {
    const dir = tmp();
    const { cfg, db } = cfgAt(dir);

    const store = await openStore(db);
    store.set("k", "original");
    const snap = path.join(dir, "snap.db");
    await store.backupTo(snap);
    // Diverge from the snapshot, then close so the file is not held open.
    store.set("k", "changed");
    store.close();

    const { c } = newCLI();
    expect(await c.restore(cfg, snap)).toBeNull();

    const restored = await openReadOnly(db);
    const [got, found] = restored.get("k");
    restored.close();
    expect(found).toBe(true);
    expect(got).toBe("original");
  });

  // A restored database left paired with the previous one's write-ahead log
  // is the failure the command exists to prevent.
  it("displaces stale sidecars", async () => {
    const dir = tmp();
    const { cfg, db } = cfgAt(dir);

    const store = await openStore(db);
    store.set("k", "v");
    const snap = path.join(dir, "snap.db");
    await store.backupTo(snap);
    store.close();
    // Whether close leaves sidecars is SQLite's business; plant them so the
    // test asserts on displacement regardless.
    for (const sc of [db + "-wal", db + "-shm"]) {
      writeFileSync(sc, "stale", { mode: 0o600 });
    }

    const { c, out } = newCLI();
    expect(await c.restore(cfg, snap)).toBeNull();

    for (const sc of [db + "-wal", db + "-shm"]) {
      expect(existsSync(sc), sc).toBe(false);
    }
    // Nothing destroyed: the displaced originals are still on disk.
    const matches = readdirSync(dir).filter((e) => e.startsWith("nine.db.replaced-"));
    expect(matches.length).toBeGreaterThan(0);
    expect(out()).toContain("undo with:");
  });

  it("refuses a file that is not a database", async () => {
    const dir = tmp();
    const { cfg, db } = cfgAt(dir);
    writeFileSync(db, "live", { mode: 0o600 });
    const junk = path.join(dir, "notadb.db");
    writeFileSync(junk, "certainly not sqlite", { mode: 0o600 });

    const { c } = newCLI();
    const err = await c.restore(cfg, junk);
    expect(err).not.toBeNull();
    // The live database is untouched, because the check runs before the move.
    expect(readFileSync(db, "utf8")).toBe("live");
  });

  it("refuses the live database", async () => {
    const dir = tmp();
    const { cfg, db } = cfgAt(dir);
    const store = await openStore(db);
    store.close();

    const { c } = newCLI();
    const err = await c.restore(cfg, db);
    expect(err).not.toBeNull();
    expect(err!.message).toContain("live database");
  });

  // The guard that matters most: the daemon holds the database open, so
  // swapping the file underneath it corrupts the restore and the sessions in
  // flight. Sockets go in /tmp rather than the temp dir because macOS caps
  // Unix-socket paths at 104 bytes.
  it("refuses while the daemon is running", async () => {
    const dir = tmp();
    const { cfg, db } = cfgAt(dir);

    const sock = path.join("/tmp", `nine-restore-test-${process.pid}.sock`);
    rmSync(sock, { force: true });
    const l = net.createServer(() => {});
    await new Promise<void>((r) => l.listen(sock, () => r()));
    sockets.push(sock);
    const closeServer = () => new Promise<void>((r) => l.close(() => r()));

    (cfg as { daemon: { socket_path: string } }).daemon.socket_path = sock;

    const store = await openStore(db);
    const snap = path.join(dir, "snap.db");
    await store.backupTo(snap);
    store.close();

    const { c } = newCLI();
    try {
      const err = await c.restore(cfg, snap);
      expect(err).not.toBeNull();
      expect(err!.message).toContain("daemon is running");
    } finally {
      await closeServer();
    }
    // Refused before anything moved.
    for (const e of readdirSync(dir)) {
      expect(e.startsWith("nine.db.replaced-"), e).toBe(false);
    }
  });
});


