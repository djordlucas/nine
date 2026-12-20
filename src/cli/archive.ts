// Port of internal/cli/archive.go.
//
// A combined backup is a gzipped tar holding the database snapshot and the
// workspace tree. The two travel together because they reference each other: a
// spill path or a workspace index row in the store names a file on disk, and a
// database restored beside a workspace from a different moment describes files
// that are not there.
//
// Node has no archive/tar, so TarReader below parses the 512-byte ustar
// headers the same way Go's archive/tar Reader does for the entries our own
// backup.WriteArchive emits (regular files, prefix-split names, PAX path
// records), plus the GNU longname record for foreign archives. gzip comes
// from node:zlib.
import { open, mkdir, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";

import { DBEntry, WorkPrefix } from "../backup/backup.js";
import { asError, goErrText } from "./index.js";

export const archiveDBEntry = DBEntry;
export const archiveWorkPrefix = WorkPrefix;

// archiveSuffix is the extension that selects the combined format. The
// destination names the shape: `.db` is the store alone, `.tar.gz` is the store
// and the workspace.
export const archiveSuffix = ".tar.gz";

// isArchivePath reports whether path asks for the combined format.
export function isArchivePath(p: string): boolean {
  return p.toLowerCase().endsWith(archiveSuffix);
}

// TarHeader is one parsed tar entry header.
export interface TarHeader {
  name: string;
  typeflag: number; // '0' (0x30) for regular files; 0 is normalized to '0'
  size: number;
  mode: number;
}

function cstr(h: Buffer, off: number, len: number): string {
  const end = Math.min(off + len, h.length);
  let e = end;
  for (let i = off; i < end; i++) {
    if (h[i] === 0) {
      e = i;
      break;
    }
  }
  return h.subarray(off, e).toString("utf8");
}

function parseOctal(h: Buffer, off: number, len: number): number {
  const s = cstr(h, off, len).trim();
  if (s === "") return 0;
  return parseInt(s, 8) || 0;
}

function trimNul(b: Buffer): string {
  let e = b.length;
  while (e > 0 && b[e - 1] === 0) e--;
  return b.subarray(0, e).toString("utf8");
}

// paxRecord extracts one key from a PAX extended-header record block
// ("<len> <key>=<value>\n" records).
function paxRecord(data: Buffer, key: string): string | null {
  const text = data.toString("utf8");
  let pos = 0;
  while (pos < text.length) {
    const sp = text.indexOf(" ", pos);
    if (sp < 0) break;
    const len = parseInt(text.slice(pos, sp), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const rec = text.slice(pos, pos + len);
    const eq = rec.indexOf("=");
    if (eq > sp - pos) {
      const k = rec.slice(sp - pos + 1, eq);
      if (k === key) return rec.slice(eq + 1).replace(/\n$/, "");
    }
    pos += len;
  }
  return null;
}

/**
 * TarReader reads entries from a (decompressed) tar stream. PAX 'x' and GNU
 * 'L' records are consumed transparently and applied to the next header, the
 * way Go's Reader does.
 */
export class TarReader {
  private it: AsyncGenerator<Buffer>;
  private buf: Buffer = Buffer.alloc(0);
  private eof = false;
  private paxPath: string | null = null;
  private longName: string | null = null;

  constructor(src: Readable) {
    this.it = (async function* () {
      for await (const c of src) yield c as Buffer;
    })();
  }

  private async fill(n: number): Promise<void> {
    while (this.buf.length < n && !this.eof) {
      const { value, done } = await this.it.next();
      if (done) {
        this.eof = true;
        break;
      }
      this.buf = this.buf.length === 0 ? value : Buffer.concat([this.buf, value]);
    }
  }

  private async readExactly(n: number): Promise<Buffer | null> {
    await this.fill(n);
    if (this.buf.length < n) return null;
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }

  /** Next returns the next entry header, or null at end of archive. */
  async next(): Promise<TarHeader | null> {
    for (;;) {
      const h = await this.readExactly(512);
      if (h === null) return null;
      if (h.every((b) => b === 0)) return null; // zero block: end of archive
      let name = cstr(h, 0, 100);
      const mode = parseOctal(h, 100, 8);
      const size = parseOctal(h, 124, 12);
      let typeflag = h[156]!;
      if (typeflag === 0) typeflag = 0x30; // V7 header: NUL typeflag means regular
      const prefix = cstr(h, 345, 155);
      if (prefix !== "" && cstr(h, 257, 6).startsWith("ustar")) name = prefix + "/" + name;
      if (typeflag === 0x78) {
        // 'x' PAX extended header: applies to the next entry.
        const data = await this.readData(size);
        const p = paxRecord(data, "path");
        if (p !== null) this.paxPath = p;
        continue;
      }
      if (typeflag === 0x4c) {
        // 'L' GNU long name.
        const data = await this.readData(size);
        this.longName = trimNul(data);
        continue;
      }
      if (typeflag === 0x67) {
        // 'g' PAX global header: not produced by our writer; skip.
        await this.readData(size);
        continue;
      }
      if (this.paxPath !== null) {
        name = this.paxPath;
        this.paxPath = null;
      }
      if (this.longName !== null) {
        name = this.longName;
        this.longName = null;
      }
      return { name, typeflag, size, mode };
    }
  }

  /** readData reads exactly size bytes plus the block padding, as one buffer. */
  async readData(size: number): Promise<Buffer> {
    await this.fill(size);
    const out = Buffer.from(this.buf.subarray(0, size));
    this.buf = this.buf.subarray(size);
    await this.skipPadding(size);
    return out;
  }

  /** data streams one entry's content in chunks, consuming padding after. */
  async *data(hdr: TarHeader): AsyncGenerator<Buffer> {
    let remaining = hdr.size;
    while (remaining > 0) {
      await this.fill(Math.min(remaining, 32 * 1024)); // io.Copy's buffer size
      if (this.buf.length === 0) break; // truncated archive
      const n = Math.min(remaining, this.buf.length);
      yield this.buf.subarray(0, n);
      this.buf = this.buf.subarray(n);
      remaining -= n;
    }
    await this.skipPadding(hdr.size);
  }

  private async skipPadding(size: number): Promise<void> {
    const pad = (512 - (size % 512)) % 512;
    if (pad > 0) await this.readExactly(pad);
  }
}

// extractArchive unpacks src into dir, returning the number of workspace files
// written. It is the untrusted half: an archive is a file someone hands you, so
// every entry's destination is checked to be inside dir before anything is
// created.
export async function extractArchive(src: string, dir: string): Promise<number> {
  let fh: FileHandle;
  try {
    fh = await open(src, "r");
  } catch (e) {
    throw asError(e);
  }
  const gz = fh.createReadStream().pipe(createGunzip());
  try {
    const tr = new TarReader(gz as Readable);
    let workFiles = 0;
    let first = true;
    for (;;) {
      let hdr: TarHeader | null;
      try {
        hdr = await tr.next();
      } catch (e) {
        // Go's gzip.NewReader reads the header eagerly, so a non-gzip file
        // fails before the first tar read; map that case to the same message.
        const code = (e as { code?: string }).code;
        if (first && typeof code === "string" && code.startsWith("Z_")) {
          throw new Error(`${src} is not a gzip archive: ${goErrText(e)}`, { cause: e });
        }
        throw new Error(`read archive: ${goErrText(e)}`, { cause: e });
      }
      first = false;
      if (hdr === null) break;
      if (hdr.typeflag !== 0x30) continue; // directories are implied; nothing else is archived
      const dest = safeJoin(dir, hdr.name);
      await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
      try {
        await writeEntry(tr, hdr, dest);
      } catch (e) {
        throw new Error(`write ${hdr.name}: ${goErrText(e)}`, { cause: e });
      }
      if (hdr.name.startsWith(archiveWorkPrefix)) workFiles++;
    }
    return workFiles;
  } finally {
    gz.destroy();
    await fh.close().catch(() => undefined); // defer f.Close() //nolint:errcheck
  }
}

// safeJoin resolves name under dir and refuses anything that escapes it. An
// archive entry is attacker-controlled input: "../../etc/cron.d/x" and an
// absolute path are both ways to write outside the directory the operator
// named, and neither is a thing a backup of ours ever contains.
export function safeJoin(dir: string, name: string): string {
  const clean = path.normalize(name); // filepath.Clean(filepath.FromSlash(name)) on unix
  if (path.isAbsolute(clean) || clean === ".." || clean.startsWith(".." + path.sep)) {
    throw new Error(`archive entry ${JSON.stringify(name)} escapes the destination directory`);
  }
  const dest = path.join(dir, clean);
  // Join cleans, so compare the result rather than trusting the check above
  // to have covered every spelling.
  const rel = path.relative(dir, dest);
  if (rel === ".." || rel.startsWith(".." + path.sep)) {
    throw new Error(`archive entry ${JSON.stringify(name)} escapes the destination directory`);
  }
  return dest;
}

async function writeEntry(tr: TarReader, hdr: TarHeader, dest: string): Promise<void> {
  // O_WRONLY|O_CREATE|O_TRUNC with the archived permission bits.
  const out = await open(dest, "w", hdr.mode & 0o777);
  try {
    for await (const chunk of tr.data(hdr)) {
      await out.write(chunk);
    }
  } finally {
    await out.close().catch(() => undefined);
  }
}
