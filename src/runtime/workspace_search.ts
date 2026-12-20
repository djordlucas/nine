import { Buffer } from "node:buffer";
import fs from "node:fs/promises";
import path from "node:path";
import type { WorkspaceBackend, WorkspaceHit } from "../agent/workspace.js";
import type { Store } from "../memory/db.js";
import type { WorkspaceScanner } from "./workspace_scan.js";

// workspaceBackend is the dispatcher's view of the index: search and list, with
// the scanner underneath so an answer reflects the directory as it is now.
export class workspaceBackend implements WorkspaceBackend {
  store: Store;
  scanner: WorkspaceScanner | null;
  root: string;

  constructor(store: Store, scanner: WorkspaceScanner | null, root: string) {
    this.store = store;
    this.scanner = scanner;
    this.root = root;
  }

  async search(
    signal: AbortSignal | undefined,
    query: string,
    pathPrefix: string,
    limit: number,
  ): Promise<[hits: WorkspaceHit[], skipped: number, scanned: boolean]> {
    if (limit <= 0) {
      limit = 10;
    }
    const prefix = normalizeWorkspacePrefix(pathPrefix);

    // Refresh what is about to be searched, so a file written seconds ago by
    // `shell`, a build, or a git pull is already there. Bounded by the subtree.
    await this.scanner?.scanSubtree(signal, prefix);

    let scanned = false;
    try {
      [, scanned] = this.store.workspaceScanTime();
    } catch {
      scanned = false;
    }

    const hits = this.store.workspaceSearch(query, prefix, limit) ?? [];
    const out: WorkspaceHit[] = [];
    for (const h of hits) {
      out.push({
        path: h.path,
        snippet: await this.snippet(h.path, query),
        source: "workspace",
      });
    }

    let skipped = 0;
    try {
      skipped = this.store.workspaceSkipped(prefix);
    } catch {
      skipped = 0;
    }

    // A named file that carries no postings is searched directly. The index
    // ceiling decides what is searchable without being asked, not what is
    // reachable: a 200 MB log dropped in for analysis is still searchable when
    // the model names it.
    if (out.length === 0 && prefix !== "") {
      const [direct, derr] = await this.directScan(prefix, query, limit);
      if (derr === null && direct.length > 0) {
        out.push(...direct);
      }
    }
    return [out, skipped, scanned];
  }

  async list(
    signal: AbortSignal | undefined,
    prefix: string,
    pattern: string,
    changedSince: string,
    limit: number,
  ): Promise<string> {
    const p = normalizeWorkspacePrefix(prefix);
    await this.scanner?.scanSubtree(signal, p);
    return this.store.workspaceListJSON(p, pattern, changedSince, limit);
  }

  // snippet reads the matching region out of the file rather than out of the
  // index. The index is contentless — it holds no text to quote — and reading the
  // file is also what keeps a snippet honest when the file changed after it was
  // indexed.
  async snippet(rel: string, query: string): Promise<string> {
    let f: fs.FileHandle;
    try {
      f = await fs.open(path.join(this.root, rel), "r"); // inside the operator's workspace
    } catch {
      return "";
    }
    try {
      let found = "";
      const terms = searchTerms(query);
      await readLines(f, 1 << 20, (line) => {
        const lower = line.toLowerCase();
        for (const t of terms) {
          const idx = lower.indexOf(t);
          if (idx >= 0) {
            found = clipAround(line, idx, snippetRadius);
            return true; // stop
          }
        }
        return false;
      });
      return found;
    } finally {
      await f.close();
    }
  }

  // directScan searches one file by reading it, for a file the index skipped.
  // Literal matching, no stemming and no ranking — which the caller labels, so a
  // mixed result set never pretends the two kinds are the same.
  async directScan(rel: string, query: string, limit: number): Promise<[WorkspaceHit[], Error | null]> {
    const full = path.join(this.root, rel);
    let st;
    try {
      st = await fs.stat(full);
    } catch (err) {
      return [[], err as Error];
    }
    if (st.isDirectory() || st.size > maxDirectScanBytes) {
      return [[], null];
    }
    let f: fs.FileHandle;
    try {
      f = await fs.open(full, "r"); // inside the operator's workspace
    } catch (err) {
      return [[], err as Error];
    }
    try {
      const terms = searchTerms(query);
      if (terms.length === 0) {
        return [[], null];
      }
      const out: WorkspaceHit[] = [];
      let lineNo = 0;
      const err = await readLines(f, 4 << 20, (line) => {
        lineNo++;
        const lower = line.toLowerCase();
        for (const t of terms) {
          const idx = lower.indexOf(t);
          if (idx >= 0) {
            out.push({
              path: `${rel}:${lineNo}`,
              snippet: clipAround(line, idx, snippetRadius),
              source: "scan",
            });
            break;
          }
        }
        return out.length >= limit; // stop
      });
      return [out, err];
    } finally {
      await f.close();
    }
  }
}

// snippetRadius is how much of a line's surroundings a hit shows.
const snippetRadius = 90;

// maxDirectScanBytes bounds a direct scan of one named file. Large, but finite:
// a scan reads the file, and a tool call has a deadline.
const maxDirectScanBytes = 256 << 20;

// NewWorkspaceBackend wires the index into the tools. Returns null when no
// workspace is configured, which leaves the tools reporting that rather than
// answering from an index of nothing.
export function newWorkspaceBackend(
  store: Store | null,
  scanner: WorkspaceScanner | null,
  root: string,
): WorkspaceBackend | null {
  if (store === null || root === "") {
    return null;
  }
  return new workspaceBackend(store, scanner, root);
}

// readLines is bufio.Scanner with ScanLines over a file handle, streamed in
// chunks: lines split on '\n' with a trailing '\r' dropped, and a line longer
// than maxLineBytes ends the scan with bufio.ErrTooLong. cb returns true to
// stop early.
async function readLines(
  f: fs.FileHandle,
  maxLineBytes: number,
  cb: (line: string, lineNo: number) => boolean,
): Promise<Error | null> {
  const chunk = Buffer.alloc(256 * 1024);
  let buf = "";
  let lineNo = 0;
  for (;;) {
    const { bytesRead } = await f.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) break;
    buf += chunk.toString("utf8", 0, bytesRead);
    let idx: number;
    while ((idx = buf.indexOf("\n")) >= 0) {
      let line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (Buffer.byteLength(line, "utf8") > maxLineBytes) {
        return new Error("bufio.Scanner: token too long");
      }
      lineNo++;
      if (cb(line, lineNo)) return null;
    }
  }
  if (buf !== "") {
    // final line without a trailing newline
    let line = buf;
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (Buffer.byteLength(line, "utf8") > maxLineBytes) {
      return new Error("bufio.Scanner: token too long");
    }
    lineNo++;
    cb(line, lineNo);
  }
  return null;
}

// searchTerms reduces a query to the words a literal scan can look for.
export function searchTerms(query: string): string[] {
  const cutset = "\"'.,:;()[]{}";
  const out: string[] = [];
  for (let f of query.toLowerCase().split(/\s+/)) {
    if (f === "") continue;
    // strings.Trim(f, `"'.,:;()[]{}`)
    while (f.length > 0 && cutset.includes(f[0]!)) f = f.slice(1);
    while (f.length > 0 && cutset.includes(f[f.length - 1]!)) f = f.slice(0, -1);
    if (f.length >= 2) {
      out.push(f);
    }
  }
  return out;
}

// clipAround returns the neighbourhood of a match, with ellipses where it cut.
export function clipAround(line: string, at: number, radius: number): string {
  const r = [...line];
  // `at` is a byte offset; convert once so a multi-byte line is not cut mid-rune.
  at = [...line.slice(0, at)].length;
  let from = at - radius;
  if (from < 0) {
    from = 0;
  }
  let to = at + radius;
  if (to > r.length) {
    to = r.length;
  }
  let s = r.slice(from, to).join("");
  if (from > 0) {
    s = "…" + s;
  }
  if (to < r.length) {
    s += "…";
  }
  return s.trim();
}

// normalizeWorkspacePrefix turns whatever a model passed into a
// workspace-relative path: /work/notes, notes, and /data/workspace/notes all
// mean the same directory.
export function normalizeWorkspacePrefix(p: string): string {
  p = p.trim();
  if (p === "") {
    return "";
  }
  p = p.startsWith("/work/") ? p.slice("/work/".length) : p;
  if (p === "/work") {
    return "";
  }
  p = cleanPosix(p);
  return p.startsWith("./") ? p.slice(2) : p;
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
