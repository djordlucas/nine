import fs from "node:fs/promises";
import type { Dirent, Stats } from "node:fs";
import path from "node:path";
import { log } from "../util/logger.js";
import type { Store } from "../memory/db.js";
import { WorkspaceStateDir } from "./workspace_trash.js";

// The workspace scan is what makes a file Nine never wrote findable. A bind
// mount arrives full, a `git pull` adds a thousand files, an operator drops a
// PDF in for analysis — none of that goes through a tool, so an index fed by
// Nine's own writes would never see any of it. The filesystem is the record;
// the index is a cache over it.

// DefaultScanIntervalMs is how often the workspace is rescanned (time.Minute in Go).
export const DefaultScanIntervalMs = 60_000;
// DefaultIndexMaxFileBytes is the largest file whose text is indexed.
//
// The bound is about churn, not storage: FTS5 indexes a row as one document
// with no way to append, so a file that grows retracts and retokenizes its
// whole contents every time the scan sees it change. A 40 MiB log gaining a
// line a minute costs 40 MiB of tokenization a minute, for ever. 8 MiB
// covers source, documentation and configuration — the files where searching
// the whole workspace pays — while text above it is almost always data that
// both churns and ranks poorly.
export const DefaultIndexMaxFileBytes = 8 << 20;
// DefaultIndexMaxFiles bounds one scan. Beyond it the scan stops and says so
// rather than presenting a partial index as a complete one.
export const DefaultIndexMaxFiles = 50_000;

// Reasons a known file carries no postings. They are reported to the agent, so
// "no matches" is never mistaken for "not there".
export const SkipTooLarge = "larger than the index limit";
export const SkipBinary = "not valid UTF-8";
export const SkipUnread = "could not be read";

// WorkspaceScanner keeps the index in step with the directory.
export class WorkspaceScanner {
  store: Store;
  root: string;
  maxFileBytes: number;
  maxFiles: number;
  intervalMs: number;
  ignore: gitIgnore | null = null;

  constructor(store: Store, root: string, maxFileBytes: number, maxFiles: number, intervalMs: number) {
    this.store = store;
    this.root = root;
    this.maxFileBytes = maxFileBytes;
    this.maxFiles = maxFiles;
    this.intervalMs = intervalMs;
  }

  // Run scans at startup and then on every tick until the signal aborts. The first
  // scan happens in the background: a large workspace must not hold up the daemon,
  // and a search issued before it finishes says so rather than reporting an empty
  // index as an empty workspace.
  async run(signal: AbortSignal | undefined): Promise<void> {
    await this.scanAll(signal);
    const timer = setInterval(() => {
      void this.scanAll(signal);
    }, this.intervalMs);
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

  // ScanAll walks the whole workspace and records what changed.
  async scanAll(signal: AbortSignal | undefined): Promise<void> {
    const [n, truncated, err] = await this.scan(signal, "");
    if (err !== null) {
      log.warn("workspace scan failed", "root", this.root, "err", err);
      return;
    }
    try {
      this.store.setWorkspaceScanTime(new Date());
    } catch (e) {
      log.warn("workspace scan: cannot record completion", "err", e);
    }
    if (truncated) {
      log.warn("workspace scan stopped at the file limit", "root", this.root, "limit", this.maxFiles, "indexed", n);
    }
  }

  // ScanSubtree refreshes one subtree before a search or a listing answers, so a
  // file written seconds ago — by `shell`, by a build, by a `git pull` — is
  // already there. Bounded work: the subtree, not the workspace.
  //
  // prefix is a workspace-relative path; an empty one rescans everything.
  scanSubtree(signal: AbortSignal | undefined, prefix: string): Promise<void> {
    return this.scan(signal, prefix).then(([, , err]) => {
      if (err !== null) {
        log.debug("workspace subtree scan failed", "prefix", prefix, "err", err);
      }
    });
  }

  // scan walks `prefix` under the root, upserting changed files and dropping rows
  // whose files are gone. Returns how many files it saw and whether it stopped at
  // the file limit.
  async scan(signal: AbortSignal | undefined, prefix: string): Promise<[count: number, truncated: boolean, err: Error | null]> {
    this.ignore = await loadGitIgnore(this.root);

    const start = path.join(this.root, prefix.split("/").join(path.sep));
    let info;
    try {
      info = await fs.stat(start);
    } catch (err) {
      if (typeof err === "object" && err !== null && (err as NodeJS.ErrnoException).code === "ENOENT") {
        // The subtree is gone: drop what the index still claims is there.
        void this.dropMissing(prefix, new Map<string, boolean>());
        return [0, false, null];
      }
      return [0, false, err as Error];
    }

    const seen = new Map<string, boolean>();
    let count = 0;
    let truncated = false;

    let walkRoot = start;
    if (!info.isDirectory()) {
      walkRoot = path.dirname(start);
    }

    const abortErr = () => (signal?.aborted ? (signal.reason instanceof Error ? signal.reason : new Error("context canceled")) : null);

    const err = await walkDir(walkRoot, async (p, d) => {
      const aerr = abortErr();
      if (aerr !== null) return aerr;
      const rel = path.relative(this.root, p).split(path.sep).join("/");

      if (d.isDirectory()) {
        if (skipDir(rel) || (this.ignore !== null && this.ignore.match(rel + "/"))) {
          return SKIP_DIR;
        }
        return null;
      }
      if (this.ignore !== null && this.ignore.match(rel)) {
        return null;
      }
      if (count >= this.maxFiles) {
        truncated = true;
        return SKIP_ALL;
      }
      count++;
      seen.set(rel, true);
      await this.indexFile(p, rel);
      return null;
    });
    if (err !== null && !signal?.aborted) {
      return [count, truncated, err];
    }

    // A scan that stopped early has not seen the rest of the tree, so it cannot
    // conclude anything about what is missing from it.
    if (!truncated) {
      await this.dropMissing(prefix, seen);
    }
    return [count, truncated, null];
  }

  // indexFile records one file, with its text when the file is indexable.
  async indexFile(full: string, rel: string): Promise<void> {
    let st;
    try {
      st = await fs.stat(full);
    } catch {
      return;
    }
    const size = st.size;
    const mtime = Math.trunc(st.mtimeMs);

    // Unchanged since the last scan: (size, mtime) is the same pair a rewrite
    // would change, and re-reading every file every minute is what makes a scan
    // too expensive to run often.
    try {
      const [oldSize, oldMTime, found] = this.store.workspaceIndexState(rel);
      if (found && oldSize === size && oldMTime === mtime) {
        return;
      }
    } catch {
      // fall through to upsert
    }

    if (size > this.maxFileBytes) {
      this.upsert(rel, size, mtime, null, SkipTooLarge);
      return;
    }
    let body: Uint8Array;
    try {
      body = await fs.readFile(full); // a path inside the operator's own workspace
    } catch {
      this.upsert(rel, size, mtime, null, SkipUnread);
      return;
    }
    let text: string;
    try {
      // utf8.Valid equivalent: fatal decode throws on invalid UTF-8.
      text = new TextDecoder("utf-8", { fatal: true }).decode(body);
    } catch {
      this.upsert(rel, size, mtime, null, SkipBinary);
      return;
    }
    this.upsert(rel, size, mtime, text, "");
  }

  upsert(rel: string, size: number, mtime: number, content: string | null, reason: string): void {
    try {
      this.store.workspaceIndexUpsert(rel, size, mtime, content, reason);
    } catch (e) {
      log.debug("workspace index upsert failed", "path", rel, "err", e);
    }
  }

  // dropMissing removes index rows under prefix whose files are no longer there.
  async dropMissing(prefix: string, seen: Map<string, boolean>): Promise<void> {
    let known: string[] | null;
    try {
      known = this.store.workspaceIndexPaths(prefix);
    } catch {
      return;
    }
    if (known === null) return;
    for (const p of known) {
      if (seen.get(p)) {
        continue;
      }
      try {
        await fs.stat(path.join(this.root, p));
        continue; // still there; this scan simply did not reach it
      } catch {
        // gone
      }
      try {
        this.store.workspaceIndexDelete(p);
      } catch (e) {
        log.debug("workspace index delete failed", "path", p, "err", e);
      }
    }
  }
}

// NewWorkspaceScanner builds a scanner, or null when there is nothing to scan.
export function newWorkspaceScanner(
  store: Store | null,
  root: string,
  maxFileBytes: number,
  maxFiles: number,
  intervalMs: number,
): WorkspaceScanner | null {
  if (store === null || root === "") {
    return null;
  }
  if (maxFileBytes <= 0) {
    maxFileBytes = DefaultIndexMaxFileBytes;
  }
  if (maxFiles <= 0) {
    maxFiles = DefaultIndexMaxFiles;
  }
  if (intervalMs <= 0) {
    intervalMs = DefaultScanIntervalMs;
  }
  return new WorkspaceScanner(store, root, maxFileBytes, maxFiles, intervalMs);
}

// Sentinels matching filepath.SkipDir / filepath.SkipAll.
const SKIP_DIR = Symbol("skipDir");
const SKIP_ALL = Symbol("skipAll");
type walkResult = Error | typeof SKIP_DIR | typeof SKIP_ALL | null;

// walkDir is filepath.WalkDir: lexical order, fn's error propagates except the
// skip sentinels (SkipAll unwinds and is reported as null, like Go's WalkDir).
interface dirEnt {
  name: string;
  isDirectory(): boolean;
}
const SKIP_ALL_MARKER = new Error("filepath.SkipAll");
async function walkDir(
  root: string,
  fn: (p: string, d: dirEnt, err: Error | null) => walkResult | Promise<walkResult>,
): Promise<Error | null> {
  const toEnt = (st: Stats): dirEnt => ({ name: path.basename(root), isDirectory: () => st.isDirectory() });
  let rootEnt: dirEnt;
  try {
    rootEnt = toEnt(await fs.stat(root));
  } catch (err) {
    const r = await fn(root, null as unknown as dirEnt, err as Error);
    return r instanceof Error ? r : null;
  }
  const walk = async (p: string, d: dirEnt): Promise<Error | null> => {
    const r = await fn(p, d, null);
    if (r === SKIP_ALL) return SKIP_ALL_MARKER;
    if (d.isDirectory()) {
      if (r === SKIP_DIR) return null;
      let dirents: Dirent[];
      try {
        dirents = await fs.readdir(p, { withFileTypes: true });
      } catch (err) {
        const r2 = await fn(p, d, err as Error);
        return r2 instanceof Error ? r2 : null;
      }
      dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const ent of dirents) {
        const child = path.join(p, ent.name);
        const cerr = await walk(child, ent);
        if (cerr !== null) return cerr;
      }
    }
    return r instanceof Error ? r : null;
  };
  const out = await walk(root, rootEnt);
  if (out === SKIP_ALL_MARKER) return null; // filepath.SkipAll → WalkDir returns nil
  return out;
}

// skipDir reports directories the scan never enters: the operator's version
// control, and Nine's own bookkeeping.
export function skipDir(rel: string): boolean {
  if (rel === ".") {
    return false;
  }
  const base = path.posix.basename(rel);
  return base === ".git" || rel === WorkspaceStateDir || rel.startsWith(WorkspaceStateDir + "/");
}

// goMatch is filepath.Match: `*` and `?` never match a separator, `[...]` is a
// character class (`^` negates), `\` escapes.
function goMatch(pattern: string, name: string): boolean {
  let re = "^";
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i]!;
    if (c === "*") {
      re += "[^/]*";
      i++;
    } else if (c === "?") {
      re += "[^/]";
      i++;
    } else if (c === "\\" && i + 1 < pattern.length) {
      re += "\\" + escapeRe(pattern[i + 1]!);
      i += 2;
    } else if (c === "[") {
      let j = i + 1;
      let cls = "";
      let neg = false;
      if (j < pattern.length && pattern[j] === "^") {
        neg = true;
        j++;
      }
      let closed = false;
      while (j < pattern.length) {
        if (pattern[j] === "]" && j > i + 1 + (neg ? 1 : 0)) {
          closed = true;
          break;
        }
        const ch = pattern[j]!;
        if (ch === "\\" && j + 1 < pattern.length) {
          cls += "\\" + escapeRe(pattern[j + 1]!);
          j += 2;
        } else if (ch === "-" && cls !== "" && j + 1 < pattern.length && pattern[j + 1] !== "]") {
          cls += "-";
          j++;
        } else {
          cls += escapeRe(ch);
          j++;
        }
      }
      if (!closed) {
        // unterminated class: literal '['
        re += "\\[";
        i++;
      } else {
        re += "[" + (neg ? "^" : "") + cls + "]";
        i = j + 1;
      }
    } else {
      re += escapeRe(c);
      i++;
    }
  }
  re += "$";
  return new RegExp(re).test(name);
}

function escapeRe(c: string): string {
  return c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// gitIgnore is a deliberately small matcher over the root .gitignore: literal
// names, directory entries, and `*` globs. Nested ignore files and negation are
// not implemented — the effect of missing a rule is an extra indexed file, not
// a missing one, which is the safe direction for a search index.
export class gitIgnore {
  patterns: string[];
  constructor(patterns: string[]) {
    this.patterns = patterns;
  }

  match(rel: string): boolean {
    const base = path.posix.basename(rel.replace(/\/$/, ""));
    for (const p of this.patterns) {
      const dirOnly = p.endsWith("/");
      const pat = p.endsWith("/") ? p.slice(0, -1) : p;
      if (dirOnly && !rel.endsWith("/")) {
        continue;
      }
      if (goMatch(pat, base)) {
        return true;
      }
      if (goMatch(pat, rel.replace(/\/$/, ""))) {
        return true;
      }
      // A bare directory name ignores everything beneath it.
      if (!/[*?[]/.test(pat) && rel.startsWith(pat + "/")) {
        return true;
      }
    }
    return false;
  }
}

export async function loadGitIgnore(root: string): Promise<gitIgnore | null> {
  let body: string;
  try {
    body = await fs.readFile(path.join(root, ".gitignore"), "utf8");
  } catch {
    return null;
  }
  const pats: string[] = [];
  for (let line of body.split("\n")) {
    line = line.trim();
    if (line === "" || line.startsWith("#") || line.startsWith("!")) {
      continue;
    }
    pats.push(line.startsWith("/") ? line.slice(1) : line);
  }
  pats.sort();
  return new gitIgnore(pats);
}
