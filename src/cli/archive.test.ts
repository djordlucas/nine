import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { CLI } from "./commands.js";
import "./backup.js"; // installs backup on CLI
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
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), "nine-archive-"));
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

// --- minimal ustar helpers (the repo's own writer lives in src/backup; the
// tests need to build archives a real backup would never produce) ---

function tarHeader(name: string, size: number): Buffer {
  const b = Buffer.alloc(512);
  b.write(name.slice(0, 100), 0, 100, "utf8");
  b.write("0000600\x00", 100, 8);
  b.write("0000000\x00", 108, 8);
  b.write("0000000\x00", 116, 8);
  b.write(size.toString(8).padStart(11, "0") + "\x00", 124, 12);
  b.write("00000000000\x00", 136, 12);
  b.write("        ", 148, 8); // checksum placeholder
  b.write("0", 156, 1); // typeflag: regular file
  b.write("ustar\x0000", 257, 8);
  let sum = 0;
  for (const byte of b) sum += byte;
  b.write(sum.toString(8).padStart(6, "0") + "\x00 ", 148, 8);
  return b;
}

// writeTarGz builds an archive from a name→content map, for the cases a real
// backup would never produce.
function writeTarGz(dest: string, entries: Record<string, string>): void {
  const chunks: Buffer[] = [];
  for (const [name, body] of Object.entries(entries)) {
    chunks.push(tarHeader(name, body.length));
    chunks.push(Buffer.from(body, "utf8"));
    const pad = (512 - (body.length % 512)) % 512;
    if (pad > 0) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024)); // end-of-archive
  writeFileSync(dest, gzipSync(Buffer.concat(chunks)), { mode: 0o600 });
}

// tarNames lists the entry names in a gzipped tar.
function tarNames(p: string): string[] {
  const raw = gunzipSync(readFileSync(p));
  const names: string[] = [];
  let off = 0;
  while (off + 512 <= raw.length) {
    const hdr = raw.subarray(off, off + 512);
    if (hdr.every((b) => b === 0)) break;
    const name = hdr.subarray(0, 100).toString("utf8").replace(/\0+$/, "");
    const size = parseInt(hdr.subarray(124, 136).toString("utf8").replace(/\0.*$/, ""), 8) || 0;
    names.push(name);
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}

describe("nine backup / restore (combined archive)", () => {
  // The whole feature: store and workspace captured together and restored
  // together.
  it("round-trips store and workspace", async () => {
    const dir = tmp();
    const { cfg, db } = cfgAt(dir);
    const work = path.join(dir, "workspace");
    (cfg as { workspace: { root: string } }).workspace.root = work;

    mkdirSync(path.join(work, "notes"), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(work, "notes", "report.md"), "original report", { mode: 0o600 });
    // The trash is archived too: it is always included.
    mkdirSync(path.join(work, ".nine", "trash"), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(work, ".nine", "trash", "gone.txt"), "deleted", { mode: 0o600 });

    const store = await openStore(db);
    store.set("k", "original");
    store.close();

    const { c, out } = newCLI();
    const arc = path.join(dir, "full.tar.gz");
    expect(await c.backup(cfg, arc)).toBeNull();
    expect(out()).toContain("workspace:");

    // Diverge both sides.
    const store2 = await openStore(db);
    store2.set("k", "changed");
    store2.close();
    writeFileSync(path.join(work, "notes", "report.md"), "changed report", { mode: 0o600 });

    expect(await c.restore(cfg, arc)).toBeNull();

    const restored = await openReadOnly(db);
    const [got] = restored.get("k");
    restored.close();
    expect(got).toBe("original");

    expect(readFileSync(path.join(work, "notes", "report.md"), "utf8")).toBe("original report");
    expect(existsSync(path.join(work, ".nine", "trash", "gone.txt"))).toBe(true);
  });

  // A link is a path, not content. Archiving one would recreate a pointer
  // into the host filesystem on extract.
  it("skips symlinks", async () => {
    const dir = tmp();
    const { cfg, db } = cfgAt(dir);
    const work = path.join(dir, "workspace");
    (cfg as { workspace: { root: string } }).workspace.root = work;
    mkdirSync(work, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(work, "real.txt"), "here", { mode: 0o600 });
    try {
      symlinkSync("/etc/passwd", path.join(work, "escape"));
    } catch {
      return; // symlinks unavailable on this filesystem
    }
    const store = await openStore(db);
    store.close();

    const { c, out } = newCLI();
    const arc = path.join(dir, "s.tar.gz");
    expect(await c.backup(cfg, arc)).toBeNull();
    expect(out()).toContain("skipped:");

    for (const n of tarNames(arc)) {
      expect(n.endsWith("escape"), n).toBe(false);
    }
  });

  // The untrusted-input case: an archive is a file someone hands you, and an
  // entry naming ../ must not write outside.
  it("refuses a traversing entry", async () => {
    const dir = tmp();
    const { cfg, db } = cfgAt(dir);
    (cfg as { workspace: { root: string } }).workspace.root = path.join(dir, "workspace");
    mkdirSync((cfg as { workspace: { root: string } }).workspace.root, { recursive: true, mode: 0o700 });
    const store = await openStore(db);
    store.close();

    const arc = path.join(dir, "evil.tar.gz");
    writeTarGz(arc, { "../../pwned.txt": "owned" });

    const { c } = newCLI();
    const err = await c.restore(cfg, arc);
    expect(err).not.toBeNull();
    expect(err!.message).toContain("escapes the destination");
    expect(existsSync(path.join(dir, "pwned.txt"))).toBe(false);
    // Refused before anything moved.
    for (const e of readdirSync(dir)) {
      expect(e.startsWith("nine.db.replaced-"), e).toBe(false);
    }
  });

  it("refuses an archive without a database", async () => {
    const dir = tmp();
    const { cfg, db } = cfgAt(dir);
    (cfg as { workspace: { root: string } }).workspace.root = path.join(dir, "workspace");
    mkdirSync((cfg as { workspace: { root: string } }).workspace.root, { recursive: true, mode: 0o700 });
    const store = await openStore(db);
    store.close();

    const arc = path.join(dir, "nodb.tar.gz");
    writeTarGz(arc, { "workspace/a.txt": "just files" });

    const { c } = newCLI();
    const err = await c.restore(cfg, arc);
    expect(err).not.toBeNull();
    expect(err!.message).toContain("not a nine backup archive");
  });
});
