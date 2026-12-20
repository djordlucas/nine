// Package backup writes the combined backup archive: a database snapshot and
// the workspace tree in one gzipped tar. The CLI's `nine backup` and the
// daemon's `backup` message, behind `GET /api/v1/backup`, both write it.
//
// Ported from internal/backup/backup.go. Node has no archive/tar, so the
// 512-byte ustar headers are built here the same way Go's archive/tar Writer
// builds them for plain regular files; gzip comes from node:zlib.
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { open, readdir, lstat, stat, mkdtemp, rm } from "node:fs/promises";
import type { Dirent, Stats } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import type { Writable } from "node:stream";
import { createGzip } from "node:zlib";

// A combined backup is a gzipped tar holding the database snapshot and the
// workspace tree. The two travel together because they reference each other: a
// spill path or a workspace index row in the store names a file on disk, and a
// database restored beside a workspace from a different moment describes files
// that are not there.
export const DBEntry = "nine.db";
export const WorkPrefix = "workspace/";

// DBFile is one database file in an archive: name is its path inside the tar
// ("nine.db" for the registry, "agents/<id>.db" for a per-agent db), path the
// file on disk (adr/agents-concept.md A4).
export interface DBFile {
  name: string;
  path: string;
}

// ArchiveCounts is the result of a write: how many workspace files went into
// the archive and how many non-regular entries were left out.
export interface ArchiveCounts {
  files: number;
  skipped: number;
}

// writeArchive builds the combined backup: dbSrc becomes nine.db, and every
// regular file under workRoot lands beneath workspace/.
//
// Symlinks are skipped rather than stored. A link is a path, not content: one
// pointing outside the workspace would either break on extract or, worse,
// recreate a pointer into the host filesystem somewhere it did not exist
// before. The count is returned so the caller can say what was left out.
export async function writeArchive(dst: string, dbSrc: string, workRoot: string): Promise<ArchiveCounts> {
  return writeArchiveDBs(dst, [{ name: DBEntry, path: dbSrc }], workRoot);
}

// writeArchiveDBs is writeArchive with several database files — the per-agent
// layout: the registry db plus every agents/<id>.db.
export async function writeArchiveDBs(dst: string, dbs: DBFile[], workRoot: string): Promise<ArchiveCounts> {
  // O_WRONLY|O_CREATE|O_EXCL with mode 0600: fail rather than clobber an
  // existing archive.
  const out = await open(dst, "wx", 0o600);
  const gz = createGzip();
  const ws = out.createWriteStream({ autoClose: false });
  const done = pipeline(gz, ws);
  done.catch(() => undefined); // the error path reports via the throw below; awaited on success
  const tw = new TarWriter(gz);
  const counts: ArchiveCounts = { files: 0, skipped: 0 };
  try {
    for (const db of dbs) {
      try {
        await tw.addFile(db.path, db.name);
      } catch (err) {
        throw new Error(`add ${db.name}: ${errorMessage(err)}`, { cause: err });
      }
    }

    if (workRoot !== "") {
      try {
        await walkWorkspace(workRoot, tw, counts);
      } catch (err) {
        throw new Error(`walk workspace: ${errorMessage(err)}`, { cause: err });
      }
    }

    await tw.close();
    gz.end();
    await done;
    await out.sync();
    return counts;
  } finally {
    // defer out.Close(): the handle is always closed and close errors are
    // ignored — a partial archive is left behind on failure, as in Go.
    gz.destroy();
    ws.destroy();
    await out.close().catch(() => undefined);
  }
}

// DirEntryLike is the slice of fs.DirEntry/fs.FileInfo behavior the walk needs:
// Go's WalkDir reports IsDir and Type().IsRegular from the same dirent type.
interface DirEntryLike {
  isDir(): boolean;
  isRegular(): boolean;
}

type WalkFn = (p: string, d: DirEntryLike | null, err: unknown) => Promise<void>;

// walkWorkspace mirrors filepath.WalkDir over workRoot: lexical order, the
// root itself reported first, and a read error delivered to fn for that path.
async function walkWorkspace(root: string, tw: TarWriter, counts: ArchiveCounts): Promise<void> {
  const fn: WalkFn = async (p, d, err) => {
    if (err != null) throw asError(err);
    const entry = d as DirEntryLike;
    const rel = path.relative(root, p);
    if (rel === "" || rel === ".") return; // the root itself
    if (entry.isDir()) return; // directories are implied by the files inside them
    if (!entry.isRegular()) {
      counts.skipped++;
      return;
    }
    counts.files++;
    // filepath.ToSlash: archive names always use forward slashes.
    await tw.addFile(p, WorkPrefix + rel.split(path.sep).join("/"));
  };

  let rootEntry: DirEntryLike;
  try {
    rootEntry = statsEntry(await lstat(root));
  } catch (err) {
    await fn(root, null, err); // WalkDir reports the lstat error through fn
    return;
  }
  await walkDir(root, rootEntry, fn);
}

async function walkDir(p: string, d: DirEntryLike, fn: WalkFn): Promise<void> {
  await fn(p, d, null);
  if (!d.isDir()) return;
  let entries: Dirent[];
  try {
    entries = await readdir(p, { withFileTypes: true });
  } catch (err) {
    await fn(p, d, err); // WalkDir reports the read error through fn
    return;
  }
  // os.ReadDir returns entries sorted by filename; readdir does not, so sort
  // byte-wise to keep the archive order identical to Go's.
  entries.sort((a, b) => Buffer.compare(Buffer.from(a.name, "utf8"), Buffer.from(b.name, "utf8")));
  for (const e of entries) {
    await walkDir(path.join(p, e.name), direntEntry(e), fn);
  }
}

function statsEntry(st: Stats): DirEntryLike {
  return { isDir: () => st.isDirectory(), isRegular: () => st.isFile() };
}

function direntEntry(d: Dirent): DirEntryLike {
  return { isDir: () => d.isDirectory(), isRegular: () => d.isFile() };
}

// TarWriter writes a tar archive into out, making the same choices Go's
// archive/tar Writer makes for plain regular files: USTAR headers (splitting
// long ASCII names into prefix+name), and a PAX path record only when a name
// cannot be split.
class TarWriter {
  constructor(private readonly out: Writable) {}

  private async write(buf: Buffer): Promise<void> {
    if (!this.out.write(buf)) await once(this.out, "drain");
  }

  // addFile copies one file into the archive under name.
  async addFile(filePath: string, name: string): Promise<void> {
    const st = await stat(filePath);
    await this.writeHeader(name, st);
    const fh = await open(filePath, "r");
    let written = 0;
    try {
      for (;;) {
        const buf = Buffer.allocUnsafe(32 * 1024); // io.Copy's buffer size
        const { bytesRead } = await fh.read(buf, 0, buf.length, null);
        if (bytesRead === 0) break;
        written += bytesRead;
        if (written > st.size) throw new Error("tar: write too long");
        await this.write(buf.subarray(0, bytesRead));
      }
    } finally {
      await fh.close();
    }
    const pad = (512 - (written % 512)) % 512;
    if (pad > 0) await this.write(Buffer.alloc(pad));
  }

  // close writes the two zero blocks that end the archive.
  async close(): Promise<void> {
    await this.write(Buffer.alloc(1024));
  }

  private async writeHeader(name: string, st: Stats): Promise<void> {
    // USTAR needs an ASCII name: non-ASCII always takes a PAX path record.
    if (isASCII(name)) {
      if (Buffer.byteLength(name, "utf8") <= 100) {
        await this.write(ustarHeader(name, "", st));
        return;
      }
      const split = splitUSTARPath(name);
      if (split !== null) {
        await this.write(ustarHeader(split.suffix, split.prefix, st));
        return;
      }
    }
    // PAX extended header carrying the full path, then the real header with an
    // ASCII-fied, truncated name (readers take the path from the PAX record).
    const rec = paxRecord("path", name);
    await this.write(ustarHeader(paxHeaderName(name), "", st, { typeflag: 0x78 /* 'x' */, size: rec.length, mode: 0, uid: 0, gid: 0, mtimeMs: 0, uname: "", gname: "", zeroDevFields: true }));
    await this.write(rec);
    await this.write(Buffer.alloc((512 - (rec.length % 512)) % 512));
    await this.write(ustarHeader(toASCII(name).slice(0, 100), "", st));
  }
}

interface HeaderOpts {
  typeflag?: number;
  size?: number;
  mode?: number;
  uid?: number;
  gid?: number;
  mtimeMs?: number;
  uname?: string;
  gname?: string;
  // The PAX pseudo-header Go writes leaves devmajor/devminor as raw zeros
  // instead of octal-formatted fields.
  zeroDevFields?: boolean;
}

// ustarHeader builds one 512-byte ustar header block the way Go's archive/tar
// writes it for a regular file: magic "ustar\0" + "00", octal fields
// zero-padded and NUL-terminated, checksum as 6 octal digits + NUL + space
// (the field counts as spaces while summing). ModTime is rounded to the
// nearest second, as Writer.WriteHeader does.
function ustarHeader(name: string, prefix: string, st: Stats, opts: HeaderOpts = {}): Buffer {
  const hdr = Buffer.alloc(512);
  writeString(hdr, 0, 100, name);
  writeNumeric(hdr, 100, 8, opts.mode ?? st.mode & 0o7777);
  writeNumeric(hdr, 108, 8, opts.uid ?? st.uid);
  writeNumeric(hdr, 116, 8, opts.gid ?? st.gid);
  writeNumeric(hdr, 124, 12, opts.size ?? st.size);
  writeNumeric(hdr, 136, 12, roundToSeconds(opts.mtimeMs ?? st.mtimeMs));
  hdr.fill(0x20, 148, 156); // checksum field counts as spaces
  hdr[156] = opts.typeflag ?? 0x30; // '0' = regular file
  hdr.write("ustar\0", 257, "latin1");
  hdr.write("00", 263, "latin1");
  writeString(hdr, 265, 32, opts.uname ?? lookupUser(st.uid));
  writeString(hdr, 297, 32, opts.gname ?? lookupGroup(st.gid));
  if (!opts.zeroDevFields) {
    writeNumeric(hdr, 329, 8, 0);
    writeNumeric(hdr, 337, 8, 0);
  }
  writeString(hdr, 345, 155, prefix);
  const sum = hdr.reduce((acc, b) => acc + b, 0);
  hdr.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "latin1");
  return hdr;
}

// roundToSeconds ports Go's Time.Round(time.Second): nearest second, half
// away from zero.
function roundToSeconds(ms: number): number {
  const s = ms / 1000;
  return s >= 0 ? Math.floor(s + 0.5) : Math.ceil(s - 0.5);
}

// writeString copies s into a NUL-padded header field (Go's formatString).
function writeString(hdr: Buffer, off: number, size: number, s: string): void {
  const b = Buffer.from(s, "utf8");
  if (b.length > size) throw new Error("tar: field too long"); // callers pre-check
  b.copy(hdr, off);
}

// writeNumeric writes an octal field like Go's formatOctal (zero-padded,
// NUL-terminated), falling back to base-256 for values that don't fit.
function writeNumeric(hdr: Buffer, off: number, size: number, value: number): void {
  const v = BigInt(value);
  const maxOctal = (1n << BigInt((size - 1) * 3)) - 1n;
  if (v >= 0n && v <= maxOctal) {
    hdr.write(v.toString(8).padStart(size - 1, "0") + "\0", off, "latin1");
    return;
  }
  // base-256: high bit of the first byte set, two's complement big-endian.
  let x = v < 0n ? (1n << BigInt(size * 8)) + v : v;
  hdr[off] = 0x80;
  for (let i = size - 1; i >= 1; i--) {
    hdr[off + i] = Number(x & 0xffn);
    x >>= 8n;
  }
}

// splitUSTARPath ports archive/tar's splitUSTARPath: a >100-byte ASCII name
// split at the last slash that leaves ≤155 prefix bytes and a non-empty ≤100
// byte suffix.
function splitUSTARPath(name: string): { prefix: string; suffix: string } | null {
  const length = Buffer.byteLength(name, "utf8");
  if (length <= 100 || !isASCII(name)) return null;
  let lim = length;
  if (lim > 156) lim = 156;
  else if (name.charCodeAt(lim - 1) === 0x2f /* / */) lim--;
  const i = name.lastIndexOf("/", lim - 1);
  const nlen = length - i - 1; // suffix length
  const plen = i; // prefix length
  if (i <= 0 || nlen > 100 || nlen === 0 || plen > 155) return null;
  return { prefix: name.slice(0, i), suffix: name.slice(i + 1) };
}

function isASCII(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x7f) return false;
  return true;
}

// toASCII ports archive/tar's toASCII: non-ASCII runes and NULs are dropped.
function toASCII(s: string): string {
  if (isASCII(s)) return s;
  let out = "";
  for (const c of s) if (c < "\x80" && c !== "\x00") out += c;
  return out;
}

// userMap/groupMap cache uid/gid → name lookups, mirroring archive/tar's
// best-effort os/user lookups (the pure-Go os/user reads /etc/passwd and
// /etc/group; any failure leaves the name empty and is not cached).
const userMap = new Map<number, string>();
const groupMap = new Map<number, string>();

function lookupUser(uid: number): string {
  const hit = userMap.get(uid);
  if (hit !== undefined) return hit;
  let name = lookupName("/etc/passwd", uid);
  // /etc/passwd only has local accounts (e.g. not on macOS); for the current
  // uid, os.userInfo() does the full getpwuid lookup like cgo Go does.
  if (name === "" && typeof process.getuid === "function" && uid === process.getuid()) {
    try {
      name = os.userInfo().username;
    } catch {
      // leave empty, like an os/user error
    }
  }
  if (name !== "") userMap.set(uid, name);
  return name;
}

function lookupGroup(gid: number): string {
  const hit = groupMap.get(gid);
  if (hit !== undefined) return hit;
  const name = lookupName("/etc/group", gid);
  if (name !== "") groupMap.set(gid, name);
  return name;
}

// lookupName finds the name whose id field (third colon-separated field) in
// file matches id, the way pure-Go os/user does.
function lookupName(file: string, id: number): string {
  try {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const fields = line.split(":");
      if (fields.length > 2 && fields[2] === String(id)) return fields[0] ?? "";
    }
  } catch {
    // lookup failed — leave the name empty, like an os/user error
  }
  return "";
}

// paxRecord formats one "<len> <key>=<value>\n" PAX record, where len is the
// record's total byte length (Go's formatPAXRecord).
function paxRecord(key: string, value: string): Buffer {
  const kv = `${key}=${value}\n`;
  let n = Buffer.byteLength(kv, "utf8") + 2;
  for (;;) {
    const rec = `${n} ${kv}`;
    const len = Buffer.byteLength(rec, "utf8");
    if (len === n) return Buffer.from(rec, "utf8");
    n = len;
  }
}

// paxHeaderName names the PAX extended header pseudo-file the way Go does
// ("<dir>/PaxHeaders.0/<file>", ASCII-fied and truncated to 100 bytes).
function paxHeaderName(name: string): string {
  let ext = path.posix.join(path.posix.dirname(name), "PaxHeaders.0", path.posix.basename(name));
  ext = toASCII(ext);
  if (Buffer.byteLength(ext, "utf8") > 100) ext = ext.slice(0, 100);
  return ext.replace(/\/+$/, "");
}

// TempPrefix names the temporary directories a snapshot for download is
// written into (the daemon's `backup` message). The API server streams the
// file and removes the directory; one it never removed is swept by the next
// backup once it is older than TempMaxAgeMs.
export const TempPrefix = "nine-backup-";
// TempMaxAgeMs is Go's TempMaxAge (time.Hour) expressed in milliseconds.
export const TempMaxAgeMs = 60 * 60 * 1000;

// newTempDir creates a directory for one snapshot, first removing any left
// over from a download that never finished.
export async function newTempDir(): Promise<string> {
  await sweepTemp(new Date());
  return mkdtemp(path.join(os.tmpdir(), TempPrefix));
}

// sweepTemp removes leftover snapshot directories older than TempMaxAgeMs.
async function sweepTemp(now: Date): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(os.tmpdir(), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.startsWith(TempPrefix)) continue;
    let info: Stats;
    try {
      info = await lstat(path.join(os.tmpdir(), e.name));
    } catch {
      continue;
    }
    if (now.getTime() - info.mtimeMs > TempMaxAgeMs) {
      await rm(path.join(os.tmpdir(), e.name), { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

// removeTemp removes the temporary directory holding path. It refuses any path
// that is not a file directly inside a directory newTempDir made, so a reply
// naming some other path cannot make the caller delete it.
export async function removeTemp(p: string): Promise<void> {
  const dir = path.dirname(cleanPath(p));
  if (path.dirname(dir) !== cleanPath(os.tmpdir()) || !path.basename(dir).startsWith(TempPrefix)) {
    throw new Error(`${p} is not a backup's temporary file`);
  }
  await rm(dir, { recursive: true, force: true });
}

// cleanPath mirrors filepath.Clean (path.normalize keeps a trailing slash).
function cleanPath(p: string): string {
  const n = path.normalize(p);
  if (n.length > 1 && n.endsWith("/")) return n.slice(0, -1);
  return n;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}
