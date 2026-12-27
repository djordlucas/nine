// Ported from internal/memory/agent_bundle.go.
//
// Agent export/import bundles (adr/agents-concept.md A3, Q6): a bundle is a tar
// holding one file, agent.json — the manifest with the agent's name, role,
// skills, self-model and reflection config. Phase 2 carries the manifest only;
// phase 3 (A4) adds the agent's database as agent.db in the same tar.
//
// The tar is written/read by a minimal USTAR codec below instead of an npm
// package, so the bytes match Go's archive/tar exactly: WriteHeader with an
// unknown format rounds ModTime to the second and picks USTAR (no PAX), so
// every entry is one 512-byte USTAR header + data padded to 512, and the
// archive ends with two zero blocks.
import { createHash } from "node:crypto";

import { errorMessage } from "./db.js";
import { nowText } from "./time.js";
import type { Agent } from "./agents.js";

export const AgentBundleFormat = "nine-agent";
// AgentBundleVersion is the manifest schema version. Version 2 adds
// db_sha256/db_size: the recorded hash and size of the agent.db entry,
// validated at import (adr/agent-db-consolidation.md §8). Version 1 bundles
// (no recorded hash) still parse.
export const AgentBundleVersion = 2;
// AgentBundleMaxVersion is the highest manifest version this build reads.
const AgentBundleMaxVersion = 2;
// AgentManifestFile is the manifest's name inside the tar.
export const AgentManifestFile = "agent.json";
// AgentDBFile is the agent's database inside the tar (phase 3+, Q6).
export const AgentDBFile = "agent.db";

// AgentManifest is the agent.json inside an export bundle.
//
// Wire type: property names are the json tag names. The Go RawMessage fields
// (skills, self_model, reflection) are unknown here, holding the parsed JSON
// value, which JSON.stringify re-embeds raw, same as Go; omitempty fields are
// undefined when empty.
export interface AgentManifest {
  format: string;
  version: number;
  name: string;
  role?: string;
  skills?: unknown;
  self_model?: unknown;
  reflection?: unknown;
  source_agent_id?: string;
  source_version?: number;
  // db_sha256/db_size record the agent.db entry's content hash (hex sha256)
  // and byte size, so import validates what it loads (§8). Omitted by version 1
  // bundles and by manifest-only exports.
  db_sha256?: string;
  db_size?: number;
  exported_at: string;
}

// goMarshalIndent renders v the way json.MarshalIndent(v, "", "  ") does,
// including Go's default HTML escaping of <, > and & inside strings (those
// characters only occur inside string values in JSON output, so the global
// replace is exact).
function goMarshalIndent(v: unknown): string {
  return JSON.stringify(v, null, "  ")
    .replace(/&/g, "\\u0026")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
}

// rawJSONField models json.RawMessage(s): the parsed JSON value, or undefined
// when s is empty — Go's omitempty drops an empty RawMessage, and
// JSON.stringify drops undefined.
function rawJSONField(s: string): unknown {
  if (s === "") return undefined;
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

// --- minimal Go archive/tar-compatible USTAR codec ---

const blockSize = 512;

// formatString is Go's formatter.formatString: copy s into the field,
// NUL-terminating when it fits; too long is an error.
function formatString(b: Uint8Array, off: number, len: number, s: string): void {
  const bytes = Buffer.from(s, "utf8");
  if (bytes.length > len) throw new Error("archive/tar: field too long");
  b.set(bytes, off);
  if (bytes.length < len) b[off + bytes.length] = 0;
}

// fitsInOctal is Go's fitsInOctal: octal with a NUL terminator.
function fitsInOctal(n: number, x: number): boolean {
  if (x < 0) return false;
  if (n >= 22) return true;
  return BigInt(x) < 1n << BigInt((n - 1) * 3);
}

// formatOctal is Go's formatter.formatOctal: zero-padded octal, NUL-terminated.
function formatOctal(b: Uint8Array, off: number, len: number, x: number): void {
  if (!fitsInOctal(len, x)) throw new Error("archive/tar: field too long");
  let s = x.toString(8);
  const n = len - s.length - 1;
  if (n > 0) s = "0".repeat(n) + s;
  formatString(b, off, len, s);
}

// formatNumeric is Go's formatter.formatNumeric: octal when it fits, else
// base-256 (binary) with the high bit of the first byte set.
function formatNumeric(b: Uint8Array, off: number, len: number, x: number): void {
  if (fitsInOctal(len, x)) {
    formatOctal(b, off, len, x);
    return;
  }
  let v = BigInt(x);
  for (let i = len - 1; i >= 0; i--) {
    b[off + i] = Number(v & 0xffn);
    v >>= 8n;
  }
  b[off]! |= 0x80;
}

// goRoundSecond is Go's hdr.ModTime.Round(time.Second) (half away from zero)
// applied by WriteHeader when the format is unknown. Date carries only
// milliseconds, so the sub-millisecond half-boundary is approximated.
function goRoundSecond(t: Date): number {
  return Math.round(t.getTime() / 1000);
}

// ustarHeader builds one 512-byte USTAR header block exactly as Go's
// writeUSTARHeader does for a regular file (TypeRegA '\0' promoted to '0'),
// with empty linkname/uname/gname, zero uid/gid/devmajor/devminor and an empty
// prefix (the bundle's names never need USTAR prefix splitting).
function ustarHeader(name: string, mode: number, size: number, modTimeSec: number): Uint8Array {
  const blk = new Uint8Array(blockSize);
  formatString(blk, 0, 100, name); // name
  formatOctal(blk, 100, 8, mode); // mode
  formatOctal(blk, 108, 8, 0); // uid
  formatOctal(blk, 116, 8, 0); // gid
  formatNumeric(blk, 124, 12, size); // size
  formatOctal(blk, 136, 12, modTimeSec); // modTime
  // chksum (148..155) is left zero for the checksum computation, which treats
  // those bytes as spaces.
  blk[156] = 0x30; // typeflag '0' (TypeReg)
  formatString(blk, 157, 100, ""); // linkname
  // setFormat(FormatUSTAR): magic + version, then the checksum.
  blk.set(Buffer.from("ustar\0", "latin1"), 257);
  blk.set(Buffer.from("00", "latin1"), 263);
  formatString(blk, 265, 32, ""); // uname
  formatString(blk, 297, 32, ""); // gname
  formatOctal(blk, 329, 8, 0); // devmajor
  formatOctal(blk, 337, 8, 0); // devminor
  formatString(blk, 345, 155, ""); // prefix
  let chksum = 0;
  for (let i = 0; i < blockSize; i++) chksum += i >= 148 && i < 156 ? 0x20 : blk[i]!;
  formatOctal(blk, 148, 7, chksum); // Go: f.formatOctal(field[:7], chksum)
  blk[155] = 0x20; // field[7] = ' '
  return blk;
}

// tarWriteFile appends one file entry (header + data + block padding).
function tarWriteFile(parts: Uint8Array[], name: string, mode: number, data: Uint8Array): void {
  parts.push(ustarHeader(name, mode, data.length, goRoundSecond(new Date())));
  parts.push(data);
  const pad = -data.length & (blockSize - 1);
  if (pad > 0) parts.push(new Uint8Array(pad));
}

// cstring reads a NUL-terminated field.
function cstring(b: Uint8Array, off: number, len: number): string {
  let end = off + len;
  for (let i = off; i < off + len; i++) {
    if (b[i] === 0) {
      end = i;
      break;
    }
  }
  return Buffer.from(b.subarray(off, end)).toString("latin1");
}

// parseNumericField is Go's parser.parseNumeric: base-256 when the high bit of
// the first byte is set, else octal with space/NUL padding.
function parseNumericField(b: Uint8Array, off: number, len: number): number {
  if ((b[off]! & 0x80) !== 0) {
    let x = 0n;
    for (let i = 0; i < len; i++) {
      let c = b[off + i]!;
      if (i === 0) c &= 0x7f;
      x = (x << 8n) | BigInt(c);
    }
    return Number(x);
  }
  let s = Buffer.from(b.subarray(off, off + len)).toString("latin1").replace(/[ \0]/g, "");
  if (s === "") return 0;
  return parseInt(s, 8);
}

// parsePAXRecords parses the "<len> <key>=<value>\n" records of a PAX
// extended header ('x' typeflag).
function parsePAXRecords(content: Uint8Array): Record<string, string> {
  const s = Buffer.from(content).toString("utf8");
  const recs: Record<string, string> = {};
  let i = 0;
  while (i < s.length) {
    const sp = s.indexOf(" ", i);
    if (sp === -1) break;
    const len = parseInt(s.slice(i, sp), 10);
    if (!Number.isFinite(len) || len <= 0 || i + len > s.length) break;
    const rec = s.slice(i + (sp - i) + 1, i + len).replace(/\n$/, "");
    const eq = rec.indexOf("=");
    if (eq !== -1) recs[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return recs;
}

// readContent returns size bytes at off, Go's io.ReadAll(tr) behaviour on a
// truncated archive included (partial read → ErrUnexpectedEOF, which the
// caller wraps as "agent bundle: read manifest: …").
function readContent(data: Uint8Array, off: number, size: number): Uint8Array {
  if (off + size > data.length) {
    throw new Error("agent bundle: read manifest: unexpected EOF");
  }
  return data.subarray(off, off + size);
}

// AgentBundleTar renders an agent row as a bundle tar: the agent.json manifest,
// plus agent.db (the agent's database file) when db is non-empty (Q6 — phase 3
// onward carries the data; earlier phases exported the manifest only).
export function agentBundleTar(a: Agent): Uint8Array {
  return agentBundleTarWithDB(a, null);
}

// AgentBundleTarWithDB is AgentBundleTar with the agent's database bytes
// included as agent.db.
export function agentBundleTarWithDB(a: Agent, db: Uint8Array | null): Uint8Array {
  const manifest: AgentManifest = {
    format: AgentBundleFormat,
    version: AgentBundleVersion,
    name: a.name,
    role: a.role === "" ? undefined : a.role, // omitempty
    skills: rawJSONField(a.skills),
    self_model: rawJSONField(a.self_model),
    reflection: rawJSONField(a.reflection),
    source_agent_id: a.id === "" ? undefined : a.id, // omitempty
    source_version: a.version === 0 ? undefined : a.version, // omitempty
    exported_at: nowText(),
  };
  if (db !== null && db.length > 0) {
    manifest.db_sha256 = createHash("sha256").update(db).digest("hex");
    manifest.db_size = db.length;
  }
  // Go: `if manifest.Skills == nil { manifest.Skills = json.RawMessage("[]") }`.
  // Converting the string a.Skills to a RawMessage is never nil (even for ""),
  // so the default never fires; an empty skills string is dropped by omitempty
  // instead (undefined here, which JSON.stringify also drops).
  const raw = new TextEncoder().encode(goMarshalIndent(manifest));
  const parts: Uint8Array[] = [];
  tarWriteFile(parts, AgentManifestFile, 0o644, raw);
  if (db !== null && db.length > 0) {
    tarWriteFile(parts, AgentDBFile, 0o600, db);
  }
  // Close: trailer of two zero blocks (the per-file padding was already
  // written by tarWriteFile).
  parts.push(new Uint8Array(blockSize), new Uint8Array(blockSize));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

// ParseAgentBundleTar reads a bundle tar and validates its manifest. It returns
// the manifest; the caller decides what to do with it. Use
// parseAgentBundleTarWithDB when the database bytes are wanted too.
export function parseAgentBundleTar(data: Uint8Array): AgentManifest {
  return parseAgentBundleTarWithDB(data).manifest;
}

// AgentBundle holds a parsed bundle: the validated manifest and the agent's
// database bytes, null when the bundle is manifest-only.
export interface AgentBundle {
  manifest: AgentManifest;
  db: Uint8Array | null;
}

// ParseAgentBundleTarWithDB reads a bundle tar and validates both of its
// entries: the manifest, and — when present — the agent.db blob against the
// hash and size the manifest records (adr/agent-db-consolidation.md §8:
// importing a database imports code, so what loads must be what was exported).
// A version 2+ bundle that carries agent.db without a recorded hash is
// refused: an unverified blob never loads.
export function parseAgentBundleTarWithDB(data: Uint8Array): AgentBundle {
  let off = 0;
  let pendingPath: string | null = null; // from a PAX 'x' "path" record or GNU 'L' longname
  let manifest: AgentManifest | null = null;
  let db: Uint8Array | null = null;
  for (;;) {
    // Go's tr.Next(): a clean end of stream (or a zero block) is io.EOF, which
    // the caller turns into "no agent.json in tar"; a partial block is
    // ErrUnexpectedEOF, wrapped as "agent bundle: …".
    if (off >= data.length) {
      if (manifest === null) {
        throw new Error(`agent bundle: no ${AgentManifestFile} in tar`);
      }
      break;
    }
    if (off + blockSize > data.length) {
      throw new Error("agent bundle: unexpected EOF");
    }
    const blk = data.subarray(off, off + blockSize);
    off += blockSize;
    let zero = true;
    for (let i = 0; i < blockSize; i++) {
      if (blk[i] !== 0) {
        zero = false;
        break;
      }
    }
    if (zero) {
      if (manifest === null) {
        throw new Error(`agent bundle: no ${AgentManifestFile} in tar`); // io.EOF at the trailer
      }
      break;
    }
    const stored = parseNumericField(blk, 148, 8);
    let sum = 0;
    for (let i = 0; i < blockSize; i++) sum += i >= 148 && i < 156 ? 0x20 : blk[i]!;
    if (stored !== sum) {
      throw new Error("agent bundle: archive/tar: invalid tar header");
    }
    let name = cstring(blk, 0, 100);
    if (Buffer.from(blk.subarray(257, 263)).toString("latin1") === "ustar\0") {
      const prefix = cstring(blk, 345, 155);
      if (prefix !== "") name = prefix + "/" + name;
    }
    const typeflag = blk[156]!;
    const size = parseNumericField(blk, 124, 12);
    const contentOff = off;
    const padded = size + (-size & (blockSize - 1));
    if (typeflag === 0x78 || typeflag === 0x67) {
      // 'x' PAX extended header / 'g' global header: apply "path", skip the rest.
      const content = readContent(data, contentOff, size);
      off += padded;
      if (typeflag === 0x78) {
        const recs = parsePAXRecords(content);
        if (recs["path"] !== undefined) pendingPath = recs["path"];
      }
      continue;
    }
    if (typeflag === 0x4c) {
      // 'L' GNU long name: the next header's name.
      const content = readContent(data, contentOff, size);
      off += padded;
      pendingPath = Buffer.from(content).toString("utf8").replace(/\0+$/, "");
      continue;
    }
    const fname = pendingPath ?? name;
    pendingPath = null;
    if (fname === AgentDBFile) {
      // The agent's database: capture its bytes; import validates them against
      // the manifest's recorded hash and size (§8).
      db = readContent(data, contentOff, size);
      off += padded;
      continue;
    }
    if (fname !== AgentManifestFile) {
      // Anything else is data for the importer, not the manifest; skip its
      // content (Go's tr.Next() skips it the same way).
      off += padded;
      continue;
    }
    const raw = readContent(data, contentOff, size);
    let m: AgentManifest;
    try {
      m = JSON.parse(new TextDecoder().decode(raw)) as AgentManifest;
    } catch (e) {
      throw new Error(`agent bundle: manifest is not JSON: ${errorMessage(e)}`);
    }
    if ((m.format ?? "") !== AgentBundleFormat) {
      throw new Error(
        `agent bundle: format ${JSON.stringify(m.format ?? "")}, want ${JSON.stringify(AgentBundleFormat)}`,
      );
    }
    if ((m.version ?? 0) < 1 || (m.version ?? 0) > AgentBundleMaxVersion) {
      throw new Error(`agent bundle: version ${m.version ?? 0}, want 1 through ${AgentBundleMaxVersion}`);
    }
    if ((m.name ?? "") === "") {
      throw new Error("agent bundle: manifest has no name");
    }
    manifest = m;
    off += padded;
  }
  // §8: a bundle that carries a database must record its hash and size (version
  // 2+), and the bytes must match — import loads what executes as the agent's
  // state, so an unverified or altered blob never loads.
  if (db !== null) {
    const hash = manifest.db_sha256 ?? "";
    const size = manifest.db_size ?? 0;
    if (manifest.version >= 2 && hash === "") {
      throw new Error("agent bundle: agent.db has no recorded hash (§8: unverified blob)");
    }
    if (hash !== "") {
      const got = createHash("sha256").update(db).digest("hex");
      if (got !== hash) {
        throw new Error("agent bundle: agent.db hash mismatch");
      }
    }
    if (size !== 0 && db.length !== size) {
      throw new Error(`agent bundle: agent.db size ${db.length}, want ${size}`);
    }
  }
  return { manifest, db };
}
