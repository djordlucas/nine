/**
 * Port of docindex.go. Addresses the Markdown bundles shipped with the binary —
 * the documentation (docs/) and the specification (spec/) — both as whole
 * topics and as section-level chunks.
 *
 * It is the single source of truth for how a bundled document is named and
 * addressed. The CLI (`nine docs <topic>`) and the agent's doc_search/doc_read
 * tools both resolve through here, so an address Nine reports in an answer is
 * one a human can paste straight into the CLI.
 *
 * Go embeds the trees at build time (embed.FS over nine/docs and nine/spec);
 * the port reads the same trees as plain directories rooted at the repo root
 * (../../docs, ../../spec relative to this module — the same layout whether
 * running from src/ or dist/), via the Fs interface below.
 */
import { promises as fsp } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// SectionMaxBytes is the size above which an H2 section is split further at its
// H3 headings. Oversized chunks retrieve badly in both directions: one vector
// averaged over several unrelated subtopics ranks poorly for all of them, and a
// hit reads back as far more text than the caller asked for.
export const SectionMaxBytes = 6000;

const decoder = new TextDecoder();

/** Byte length of s in UTF-8 — Go's len(s) on a string, used wherever Go counts bytes. */
function byteLen(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

/**
 * Fs is the port of Go's fs.FS as used here: a read-only tree of Markdown
 * files addressed by slash-separated paths relative to the root ("."). All
 * operations are async because Node fs is.
 */
export interface Fs {
  readFile(path: string): Promise<Uint8Array>;
  /** Stats path; null when it does not exist (Go: fs.Stat returning an error). */
  stat(path: string): Promise<{ isDir: boolean } | null>;
  /**
   * Pre-order walk from the root ".", entries within a directory in lexical
   * order (Go: fs.WalkDir). fn is called for the directory itself before its
   * contents.
   */
  walkDir(fn: (path: string, isDir: boolean) => void): Promise<void>;
}

/** fs.ValidPath: unrooted, no empty/"."/".." elements. embed.FS rejects anything else. */
function validPath(p: string): boolean {
  if (p === ".") return true;
  if (p.startsWith("/")) return false;
  for (const el of p.split("/")) {
    if (el === "" || el === "." || el === "..") return false;
  }
  return true;
}

/** DirFs is an Fs over a real directory (the port of the embedded bundles). */
export class DirFs implements Fs {
  constructor(private root: string) {}

  private abs(p: string): string {
    if (!validPath(p)) throw new Error(`invalid path: ${JSON.stringify(p)}`);
    return path.join(this.root, p);
  }

  async readFile(p: string): Promise<Uint8Array> {
    return new Uint8Array(await fsp.readFile(this.abs(p)));
  }

  async stat(p: string): Promise<{ isDir: boolean } | null> {
    if (!validPath(p)) return null;
    try {
      const s = await fsp.stat(this.abs(p));
      return { isDir: s.isDirectory() };
    } catch {
      return null;
    }
  }

  async walkDir(fn: (path: string, isDir: boolean) => void): Promise<void> {
    await this.walk(".", fn);
  }

  private async walk(dir: string, fn: (path: string, isDir: boolean) => void): Promise<void> {
    fn(dir, true);
    const entries = await fsp.readdir(this.abs(dir), { withFileTypes: true });
    // fs.WalkDir visits entries within a directory sorted by name.
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const p = dir === "." ? e.name : dir + "/" + e.name;
      if (e.isDirectory()) await this.walk(p, fn);
      else fn(p, false);
    }
  }
}

/**
 * MapFs is an in-memory Fs, the port of testing/fstest.MapFS: it lets tests
 * point a Bundle at synthetic documents instead of the real corpus.
 */
export class MapFs implements Fs {
  private files = new Map<string, Uint8Array>();

  constructor(files: Record<string, string | Uint8Array>) {
    for (const [p, data] of Object.entries(files)) {
      this.files.set(p, typeof data === "string" ? new TextEncoder().encode(data) : data);
    }
  }

  async readFile(p: string): Promise<Uint8Array> {
    const d = this.files.get(p);
    if (d === undefined) throw new Error(`open ${p}: file does not exist`);
    return d;
  }

  private isDir(p: string): boolean {
    if (p === ".") return true;
    const prefix = p + "/";
    for (const k of this.files.keys()) if (k.startsWith(prefix)) return true;
    return false;
  }

  async stat(p: string): Promise<{ isDir: boolean } | null> {
    if (this.files.has(p)) return { isDir: false };
    if (this.isDir(p)) return { isDir: true };
    return null;
  }

  async walkDir(fn: (path: string, isDir: boolean) => void): Promise<void> {
    await this.walk(".", fn);
  }

  private async walk(dir: string, fn: (path: string, isDir: boolean) => void): Promise<void> {
    fn(dir, true);
    const prefix = dir === "." ? "" : dir + "/";
    const names = new Set<string>();
    for (const k of this.files.keys()) {
      if (!k.startsWith(prefix)) continue;
      const rest = k.slice(prefix.length);
      const slash = rest.indexOf("/");
      names.add(slash >= 0 ? rest.slice(0, slash) : rest);
    }
    const sorted = [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of sorted) {
      const p = prefix + name;
      if (this.files.has(p)) fn(p, false);
      else await this.walk(p, fn);
    }
  }
}

// The bundled trees live at the repo root, next to web2/ (the Go repo embeds
// docs/*.md and spec/*.md + spec/contracts/*.md). Rooted relative to this
// module so the same path works from src/ (vitest) and dist/ (build).
const docsDir = fileURLToPath(new URL("../../docs/", import.meta.url));
const specDir = fileURLToPath(new URL("../../spec/", import.meta.url));

/**
 * Bundle is an embedded Markdown tree exposed as `nine <cmd> <topic>`. Both
 * `nine docs` and `nine spec` are the same machinery over a different FS.
 */
export class Bundle {
  constructor(
    public fs: Fs,
    public cmd: string, // subcommand and address prefix, e.g. "docs" or "spec"
    public desc: string, // one-line header shown when listing topics
    public hidden: Record<string, boolean> = {}, // base names to omit from the bundle (keyed without .md)
  ) {}

  /**
   * Topics returns every Markdown document in the bundle, sorted by name. A
   * base name that collides across subdirectories keeps the shallower entry
   * under its short name; the deeper one is addressed by its full relative
   * path.
   */
  async topics(): Promise<Topic[]> {
    const entries: { name: string; path: string }[] = [];
    const seen = new Set<string>();
    await this.fs.walkDir((p, isDir) => {
      if (isDir || !p.endsWith(".md")) return;
      let name = path.posix.basename(p).replace(/\.md$/, "");
      if (this.hidden[name]) return;
      if (seen.has(name)) {
        name = p.replace(/\.md$/, "");
      }
      seen.add(name);
      entries.push({ name, path: p });
    });
    const topics: Topic[] = [];
    for (const e of entries) {
      topics.push({ name: e.name, path: e.path, title: await firstHeading(this.fs, e.path) });
    }
    topics.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return topics;
  }

  /**
   * Resolve maps a topic name to a path within the bundle. It accepts the
   * short name (base filename) or an explicit relative path such as
   * "contracts/event-journal", with or without the .md suffix.
   */
  async resolve(name: string): Promise<[path: string, ok: boolean]> {
    let topics: Topic[];
    try {
      topics = await this.topics();
    } catch {
      return ["", false];
    }
    for (const t of topics) {
      if (t.name === name) return [t.path, true];
    }
    let cand = name;
    if (!cand.endsWith(".md")) cand += ".md";
    const base = path.posix.basename(cand).replace(/\.md$/, "");
    if (this.hidden[base]) return ["", false];
    const info = await this.fs.stat(cand);
    if (info !== null && !info.isDir) return [cand, true];
    return ["", false];
  }

  /**
   * Sections splits one document into chunks at its H2 headings, further
   * splitting any oversized section at its H3s. Text before the first H2 (the
   * title and any preamble) becomes a leading section with no heading.
   */
  async sections(t: Topic): Promise<Section[]> {
    let data: Uint8Array;
    try {
      data = await this.fs.readFile(t.path);
    } catch (err) {
      throw new Error(`read ${t.path}: ${(err as Error).message}`);
    }
    const lines = decoder.decode(data).split("\n");

    const base: Section = { addr: "", bundle: this.cmd, path: t.path, topic: t.name, title: t.title, heading: "", body: "" };
    const out: Section[] = [];
    const used = new Set<string>();
    for (const blk of splitHeadings(lines, 2)) {
      // An oversized H2 is re-split at its H3s; its own preamble stays under
      // the H2 anchor so the section is never silently dropped.
      let blocks = [blk];
      if (byteLen(blk.body) > SectionMaxBytes) {
        blocks = splitHeadings(blk.lines, 3);
        for (const b of blocks) {
          if (b.heading === "") b.heading = blk.heading;
        }
      }
      for (const sub of blocks) {
        if (sub.body.trim() === "") continue;
        const s: Section = { ...base, heading: sub.heading, body: sub.body.trim() };
        // The leading section has no H2 of its own, but it still needs an
        // anchor: an unanchored address is the address of the *whole*
        // document, so leaving it bare would make a hit on the intro read
        // back as the entire file. Fall back to the document title, which
        // is the H1 that section actually opens with.
        let head = sub.heading;
        if (head === "") head = t.title;
        if (head === "") head = "intro";
        s.addr = this.cmd + "/" + t.path + anchor(head, used);
        out.push(s);
      }
    }
    return out;
  }
}

/** Docs is the user-facing documentation bundle. */
export function docs(): Bundle {
  // ROADMAP is an internal planning doc, not user-facing reference material.
  return new Bundle(new DirFs(docsDir), "docs", "Bundled documentation", { ROADMAP: true });
}

/** Spec is the project specification bundle. */
export function spec(): Bundle {
  return new Bundle(new DirFs(specDir), "spec", "Bundled specification");
}

/**
 * Bundles returns every addressable bundle, in the order they are searched
 * when a reference does not name one.
 */
export function bundles(): Bundle[] {
  return [docs(), spec()];
}

/** Topic is one addressable Markdown document within a bundle. */
export interface Topic {
  name: string; // command-line address: base filename without .md
  path: string; // path within the embedded FS
  title: string; // first Markdown heading, shown in listings
}

/**
 * Section is one addressable slice of a bundled document: the unit that gets
 * embedded, ranked, and read back. Addr is its stable identity — the bundle
 * path plus a heading anchor, e.g. "docs/skills.md#tools".
 *
 * Field names are the wire names (the Go json tags); `heading` is omitempty
 * there, hence optional here.
 */
export interface Section {
  addr: string;
  bundle: string;
  path: string; // path within the bundle FS
  topic: string; // short CLI-addressable name
  title: string; // document title (first heading)
  heading?: string;
  body: string;
}

/**
 * EmbedText is the text indexed for s. The document title and section heading
 * are prepended because a section rarely repeats its own context: the "Tools"
 * section of skills.md never says "skill", so indexing the body alone makes it
 * unfindable by the words someone would actually ask with.
 */
export function embedText(s: Section): string {
  let b = s.title;
  if (s.heading) {
    b += " — " + s.heading;
  }
  b += "\n" + s.body;
  return b;
}

/**
 * Sections splits every document in every bundle into addressable chunks. It
 * is what the boot-time indexer walks.
 */
export async function sections(): Promise<Section[]> {
  const all: Section[] = [];
  for (const b of bundles()) {
    const topics = await b.topics();
    for (const t of topics) {
      all.push(...(await b.sections(t)));
    }
  }
  return all;
}

// block is a heading and the lines beneath it, before addressing.
interface Block {
  heading: string;
  lines: string[];
  body: string;
}

/**
 * splitHeadings cuts lines at ATX headings of exactly the given level,
 * ignoring headings inside fenced code blocks — the bundled docs quote
 * Markdown samples (skills.md carries a whole skill file, headings and all),
 * and splitting on those would shred a document into fragments that address
 * nothing.
 */
function splitHeadings(lines: string[], level: number): Block[] {
  const prefix = "#".repeat(level) + " ";
  const blocks: Block[] = [];
  let cur: Block = { heading: "", lines: [], body: "" };
  let fenced = false;
  for (const line of lines) {
    if (isFence(line)) {
      fenced = !fenced;
    }
    if (!fenced && line.startsWith(prefix)) {
      blocks.push(cur);
      cur = { heading: line.slice(prefix.length).trim(), lines: [], body: "" };
    }
    cur.lines.push(line);
  }
  blocks.push(cur);
  for (const b of blocks) {
    b.body = b.lines.join("\n");
  }
  return blocks;
}

function isFence(line: string): boolean {
  const t = line.trim();
  return t.startsWith("```") || t.startsWith("~~~");
}

/**
 * anchor renders a heading as a URL-style fragment, disambiguating repeats
 * within one document so every address resolves to exactly one section.
 */
function anchor(heading: string, used: Set<string>): string {
  if (heading === "") return "";
  const s = slug(heading);
  if (s === "") return "";
  let cand = s;
  for (let n = 2; used.has(cand); n++) {
    cand = `${s}-${n}`;
  }
  used.add(cand);
  return "#" + cand;
}

function slug(h: string): string {
  let b = "";
  let dash = false;
  for (const r of h.toLowerCase()) {
    const c = r.codePointAt(0)!;
    if ((c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39)) {
      // 'a'..'z', '0'..'9'
      b += r;
      dash = false;
    } else {
      if (!dash && b.length > 0) {
        b += "-";
        dash = true;
      }
    }
  }
  return b.replace(/^-+|-+$/g, "");
}

/**
 * firstHeading returns the text of the first Markdown ATX heading in the
 * file, used as a human-readable title in topic listings.
 */
async function firstHeading(fsys: Fs, p: string): Promise<string> {
  let data: Uint8Array;
  try {
    data = await fsys.readFile(p);
  } catch {
    return "";
  }
  for (const line of decoder.decode(data).split("\n")) {
    // bufio.Scanner caps a token at 64 KiB; a longer line ends the scan.
    if (byteLen(line) >= 64 * 1024) break;
    const trimmed = line.trim();
    if (trimmed.startsWith("#")) {
      return trimmed.replace(/^[# ]+/, "").trim();
    }
  }
  return "";
}

/**
 * Fetch resolves a reference and returns the text it names. ref accepts every
 * address a caller might plausibly hold: a short topic name ("agent-loop"), a
 * bundle-qualified path ("docs/agent-loop.md"), a path inside a bundle
 * ("contracts/event-journal"), any of those with or without .md, and any of
 * those with a "#section" anchor. Without an anchor the whole document comes
 * back with an empty Heading.
 *
 * Returns [section, found, err]; err is set only when a resolved document
 * fails to read.
 */
export async function fetch(ref: string): Promise<[Section, boolean, Error | null]> {
  const zero: Section = { addr: "", bundle: "", path: "", topic: "", title: "", heading: "", body: "" };
  ref = ref.trim();
  const hashIdx = ref.indexOf("#");
  const hasFrag = hashIdx >= 0;
  const docRef = hasFrag ? ref.slice(0, hashIdx) : ref;
  const frag = hasFrag ? ref.slice(hashIdx + 1) : "";
  const [b, p, ok] = await resolveRef(docRef);
  if (!ok || b === null) return [zero, false, null];
  const title = await firstHeading(b.fs, p);
  const topic = path.posix.basename(p).replace(/\.md$/, "");
  if (!hasFrag) {
    let data: Uint8Array;
    try {
      data = await b.fs.readFile(p);
    } catch (err) {
      return [zero, false, new Error(`read ${p}: ${(err as Error).message}`)];
    }
    return [
      {
        addr: b.cmd + "/" + p,
        bundle: b.cmd,
        path: p,
        topic,
        title,
        body: decoder.decode(data).trim(),
      },
      true,
      null,
    ];
  }
  const secs = await b.sections({ name: topic, path: p, title });
  const want = b.cmd + "/" + p + "#" + frag;
  for (const s of secs) {
    if (s.addr === want) return [s, true, null];
  }
  return [zero, false, null];
}

/**
 * resolveRef maps a document reference to its bundle and path. A reference may
 * name its bundle up front ("spec/overview"); otherwise every bundle is tried
 * in order, so short names keep working the way they do on the CLI.
 */
async function resolveRef(ref: string): Promise<[Bundle | null, string, boolean]> {
  ref = ref.trim();
  if (ref.startsWith("./")) ref = ref.slice(2);
  for (const b of bundles()) {
    const prefix = b.cmd + "/";
    if (ref.startsWith(prefix)) {
      const [p, found] = await b.resolve(ref.slice(prefix.length));
      if (found) return [b, p, true];
    }
  }
  for (const b of bundles()) {
    const [p, found] = await b.resolve(ref);
    if (found) return [b, p, true];
  }
  return [null, "", false];
}

/**
 * TopicLines renders every addressable topic as "bundle/name — Title" lines.
 * It backs the "unknown reference" error, which is the agent's enumeration
 * path: a wrong guess answers itself with the full catalog instead of costing
 * a second tool call.
 */
export async function topicLines(): Promise<string[]> {
  const out: string[] = [];
  for (const b of bundles()) {
    let topics: Topic[];
    try {
      topics = await b.topics();
    } catch {
      continue;
    }
    for (const t of topics) {
      let line = b.cmd + "/" + t.name;
      if (t.title !== "") line += " — " + t.title;
      out.push(line);
    }
  }
  return out;
}
