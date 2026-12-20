// Port of internal/agent/shipped_fs.go.
//
// shippedFS implements the file half of the built-in tier, confined to the
// workspace at root. The guest sees the workspace as /work; the host path is
// root. Ported from the removed wasm sandbox (adr/modular_nine.md §9.10) —
// the semantics, including the trash and the error messages, are carried over
// so a model sees the same behavior.
//
// Go's synchronous os calls map to node:fs/promises here, so every method is
// async (the async-I/O rule); the dispatcher awaits handlers.

import { randomBytes } from "node:crypto";
import { Buffer } from "node:buffer";
import fs from "node:fs/promises";
import path from "node:path";

import { diffHunks } from "./shipped_diff.js";
import { decodeArgs } from "./workspace.js";

/** guestRoot is the path the workspace appears under in tool arguments. */
export const guestRoot = "/work";

export class shippedFS {
  constructor(readonly root: string) {}

  /** stateDir and trashDir are Nine's own bookkeeping inside the workspace. */
  stateDir(): string {
    return path.join(this.root, ".nine");
  }
  trashDir(): string {
    return path.join(this.root, ".nine", "trash");
  }

  /**
   * resolveErr maps a tool-supplied path onto the workspace, refusing anything
   * outside it. "/work/..." and relative paths are workspace paths; any other
   * absolute path is refused with the same message the sandboxed tool gave.
   */
  resolveErr(p: string, label: string): string {
    p = p.trim();
    if (p === "") {
      if (label === "") {
        label = "path";
      }
      throw new Error(`${label} is required`);
    }
    if (p === guestRoot || p.startsWith(guestRoot + "/")) {
      const rel = p.slice(guestRoot.length).replace(/^\//, "");
      return path.join(this.root, rel);
    }
    if (p.startsWith("/")) {
      throw new Error(
        `${p} is outside this tool's workspace. Paths resolve under ${guestRoot} — use a relative path, or a ${guestRoot}/... path`,
      );
    }
    return path.join(this.root, p);
  }

  /** guestPath renders a host path back as the /work/... name the tools report. */
  guestPath(host: string): string {
    const rel = path.relative(this.root, host);
    if (rel.startsWith("..")) {
      return host;
    }
    return guestRoot + "/" + rel.split(path.sep).join("/");
  }

  /** refuseState keeps Nine's own bookkeeping out of reach of the file tools. */
  refuseState(host: string): void {
    if (host === this.stateDir() || host.startsWith(this.stateDir() + path.sep)) {
      throw new Error(
        `${this.guestPath(host)} is Nine's own bookkeeping and is not writable. Use trash_list and restore_file to reach a deleted file`,
      );
    }
  }

  /** refuseSpill keeps the reserved prefix out of the workspace. */
  refuseSpill(host: string): void {
    const rel = path.relative(this.root, host);
    if (rel === "spill" || rel.startsWith("spill" + path.sep)) {
      throw new Error(
        `${this.guestPath(host)} is reserved: spill/ holds truncated tool output, which only Nine writes. Choose another path`,
      );
    }
  }

  /** trashTo moves a workspace path into a fresh trash entry, keeping its relative path so an operator reading the trash can see where a file came from. */
  async trashTo(host: string): Promise<void> {
    const rel = path.relative(this.root, host);
    const dest = path.join(this.trashDir(), entryName(), rel);
    await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
    await fs.rename(host, dest);
  }

  /** refuseBinary stops a file that is not text from being decoded into replacement characters. */
  async refuseBinary(host: string, size: number): Promise<void> {
    const fh = await fs.open(host, "r");
    try {
      const head = Buffer.alloc(Math.min(sniffBytes, size));
      const { bytesRead } = await fh.read(head, 0, head.length, 0);
      for (let i = 0; i < bytesRead; i++) {
        if (head[i] === 0) {
          throw new Error(
            `${this.guestPath(host)} is not a text file (${size} bytes, contains NUL). read_file returns text; use a tool that understands the format`,
          );
        }
      }
    } finally {
      await fh.close();
    }
  }

  /** readFile implements read_file. */
  async readFile(_signal: AbortSignal | undefined, args: unknown): Promise<string> {
    const req = decodeArgs<{ path: string; offset?: number; limit?: number; lines?: string; line_numbers?: boolean }>(args);
    if (req === null) {
      throw new Error("read_file: json: cannot unmarshal value into Go value of type struct");
    }
    const target = this.resolveErr(req.path ?? "", "path");
    const guest = this.guestPath(target);

    let info: { size: number; isDirectory: boolean; mtimeMs: number };
    try {
      const st = await fs.stat(target);
      info = { size: st.size, isDirectory: st.isDirectory(), mtimeMs: st.mtimeMs };
    } catch (err) {
      if (isNotExist(err)) {
        throw new Error(`no file at ${guest}`);
      }
      throw err;
    }
    if (info.isDirectory) {
      throw new Error(`${guest} is a directory`);
    }
    await this.refuseBinary(target, info.size);
    const version = versionToken(info);

    if ((req.lines ?? "").trim() !== "") {
      return await this.readLines(target, info, req.lines!, version, req.line_numbers === true);
    }

    const off = Math.max(req.offset ?? 0, 0);
    const lim = Math.max(req.limit ?? 0, 0);

    // A plain whole-file read stays a plain string.
    if (off === 0 && lim === 0) {
      const b = await fs.readFile(target);
      const text = decodeOrExplain(b, guest);
      if (req.line_numbers === true) {
        return numberFrom(text, 1);
      }
      return text;
    }

    const data = await readRange(target, off, lim, info.size);
    const text = decodeOrExplain(trimPartialRunes(data, off > 0), guest);
    let content = text;
    if (req.line_numbers === true) {
      content = numberFrom(text, 1);
    }
    return JSON.stringify({
      content,
      offset: off,
      bytes: data.length,
      total: info.size,
      version,
    });
  }

  /** readLines serves a 1-based inclusive line range ("120-180", or "120"). */
  async readLines(
    target: string,
    info: { size: number; isDirectory: boolean; mtimeMs: number },
    spec: string,
    version: string,
    numbered: boolean,
  ): Promise<string> {
    const m = /^(\d+)-(\d+)$/.exec(spec.trim());
    let first: number;
    let last: number;
    if (m !== null) {
      first = parseInt(m[1]!, 10);
      last = parseInt(m[2]!, 10);
    } else {
      const m2 = /^(\d+)$/.exec(spec.trim());
      if (m2 === null) {
        throw new Error(`lines must look like "120-180" or "120", got ${JSON.stringify(spec)}`);
      }
      first = parseInt(m2[1]!, 10);
      last = first;
    }
    if (first < 1) {
      throw new Error("lines are 1-based; the first line is 1");
    }
    if (last < first) {
      throw new Error(`lines range ends before it starts (${spec})`);
    }

    const data = await fs.readFile(target);
    const guest = this.guestPath(target);
    const text = decodeOrExplain(data, guest);
    let all = text.split("\n");
    if (all.length > 0 && all[all.length - 1] === "" && all.length > 1) {
      // trailing newline: the final empty piece is not a line
      all = all.slice(0, all.length - 1);
    }
    const totalLines = all.length;
    if (first > totalLines) {
      throw new Error(`${guest} has no lines in range ${spec} (it has ${totalLines} line(s))`);
    }
    last = Math.min(last, totalLines);
    const picked = all.slice(first - 1, last);
    let content = picked.join("\n");
    if (numbered) {
      content = numberFrom(content, first);
    }
    return JSON.stringify({
      content,
      first_line: first,
      lines: picked.length,
      version,
    });
  }

  /**
   * writeFile implements write_file. content_ref arrives already expanded by the
   * dispatcher's ref resolver.
   */
  async writeFile(_signal: AbortSignal | undefined, args: unknown): Promise<string> {
    const req = decodeArgs<{
      path: string;
      content?: string;
      content_ref?: string;
      mode?: string;
      if_unchanged?: string;
      preview?: boolean;
    }>(args);
    if (req === null) {
      throw new Error("write_file: json: cannot unmarshal value into Go value of type struct");
    }
    const target = this.resolveErr(req.path ?? "", "path");
    const guest = this.guestPath(target);
    let body = req.content ?? "";
    if (body === "" && (req.content_ref ?? "") !== "") {
      body = req.content_ref!; // already expanded to the payload by the ref resolver
    }
    const appendMode = req.mode === "append";

    this.refuseState(target);
    this.refuseSpill(target);

    let info: { size: number; isDirectory: boolean; mtimeMs: number } | null = null;
    try {
      const st = await fs.stat(target);
      info = { size: st.size, isDirectory: st.isDirectory(), mtimeMs: st.mtimeMs };
    } catch (err) {
      if (!isNotExist(err)) {
        throw err;
      }
    }
    if (info !== null && info.isDirectory) {
      throw new Error(`${guest} is a directory`);
    }

    if ((req.if_unchanged ?? "") !== "") {
      const now = info === null ? "absent" : versionToken(info);
      if (now !== req.if_unchanged) {
        throw new Error(
          `${guest} changed since you read it (version ${now}, you passed ${req.if_unchanged}). Read it again and redo the change against the current contents`,
        );
      }
    }

    if (req.preview === true) {
      let before = "";
      if (info !== null) {
        // Go: before = string(b) — no UTF-8 validation on the preview path.
        before = (await fs.readFile(target)).toString("utf8");
      }
      let after = body;
      if (appendMode) {
        after = before + body;
      }
      const h = diffHunks(before, after);
      return JSON.stringify({
        preview: true,
        path: guest,
        exists: info !== null,
        added_lines: h.added,
        removed_lines: h.removed,
        diff: h.text,
        truncated: h.truncated,
        note: "Nothing was written. Call again without preview to apply this.",
      });
    }

    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });

    if (appendMode) {
      await fs.appendFile(target, body, { mode: 0o600, flag: "a" });
      return `appended ${body.length} character(s) to ${guest}`;
    }

    // The previous contents go to the trash first, unless identical.
    let trashed = false;
    if (info !== null) {
      const same = await sameContent(target, info.size, body);
      if (!same) {
        await this.trashTo(target);
        trashed = true;
      }
    }
    await fs.writeFile(target, body, { mode: 0o600 });
    if (trashed) {
      return `wrote ${guest} (previous version is in the trash)`;
    }
    return `wrote ${guest}`;
  }

  /**
   * editFile implements edit_file: exact-text replacement via a temp file and
   * rename, with the previous version trashed.
   */
  async editFile(_signal: AbortSignal | undefined, args: unknown): Promise<string> {
    const req = decodeArgs<{
      path: string;
      old_text: string;
      new_text: string;
      expect?: unknown;
      preview?: boolean;
    }>(args);
    if (req === null) {
      throw new Error("edit_file: json: cannot unmarshal value into Go value of type struct");
    }
    const target = this.resolveErr(req.path ?? "", "path");
    const guest = this.guestPath(target);
    this.refuseState(target);
    if ((req.old_text ?? "") === "") {
      throw new Error("old_text is required and cannot be empty");
    }

    let info: { size: number; isDirectory: boolean; mtimeMs: number };
    try {
      const st = await fs.stat(target);
      info = { size: st.size, isDirectory: st.isDirectory(), mtimeMs: st.mtimeMs };
    } catch (err) {
      if (isNotExist(err)) {
        throw new Error(`no file at ${guest}`);
      }
      throw err;
    }
    if (info.isDirectory) {
      throw new Error(`${guest} is a directory`);
    }

    let all = false;
    let want = 1;
    const e = req.expect;
    if (e === undefined || e === null) {
      // want stays 1
    } else if (typeof e === "string") {
      if (e === "all") {
        all = true;
      } else {
        throw new Error(`expect must be a positive integer or "all", got ${JSON.stringify(e)}`);
      }
    } else if (typeof e === "number") {
      if (!isInt(e) || e < 1) {
        throw new Error(`expect must be a positive integer or "all", got ${e}`);
      }
      want = e;
    } else {
      throw new Error(`expect must be a positive integer or "all", got ${String(e)}`);
    }

    const data = await fs.readFile(target);
    const hits = findAllOffsets(data, Buffer.from(req.old_text!, "utf8"), all, want);
    if (hits.length === 0) {
      throw new Error(
        `old_text was not found in ${guest}. It must match the file exactly, including indentation and line breaks — read the region first`,
      );
    }
    if (!all && hits.length !== want) {
      let msg: string;
      if (hits.length > want) {
        msg = `old_text occurs more than ${want} time(s) in ${guest}, but expect is ${want}. Include more surrounding text to make it unique, or pass expect to match the count you intend.`;
      } else {
        msg = `old_text occurs ${hits.length} time(s) in ${guest}, but expect is ${want}. Include more surrounding text to make it unique, or pass expect to match the count you intend.`;
      }
      throw new Error(msg);
    }

    if (req.preview === true) {
      return await this.editPreview(target, info, data, hits, req.old_text!, req.new_text ?? "");
    }

    // Rebuild via temp + rename; the original is trashed first.
    const tmp = `${target}.nine-edit-${process.hrtime.bigint()}`; // Go: time.Now().UnixNano()
    const oldB = Buffer.from(req.old_text!, "utf8");
    const parts: Buffer[] = [];
    let cursor = 0;
    for (const at of hits) {
      parts.push(data.subarray(cursor, at));
      parts.push(Buffer.from(req.new_text ?? "", "utf8"));
      cursor = at + oldB.length;
    }
    parts.push(data.subarray(cursor));
    const out = Buffer.concat(parts);
    await fs.writeFile(tmp, out, { mode: 0o600 });
    try {
      await this.trashTo(target);
    } catch (err) {
      await fs.rm(tmp, { force: true });
      throw err;
    }
    try {
      await fs.rename(tmp, target);
    } catch (err) {
      await fs.rm(tmp, { force: true });
      throw err;
    }

    const newInfo = await fs.stat(target);
    const firstLine = 1 + countByte(data.subarray(0, hits[0]!), 0x0a);
    return `replaced ${hits.length} occurrence(s) in ${guest}; first at line ${firstLine}, file is now ${newInfo.size} bytes`;
  }

  /** editPreview renders the diff of each replacement in context without writing. */
  async editPreview(
    target: string,
    _info: { size: number; isDirectory: boolean; mtimeMs: number },
    data: Buffer,
    hits: number[],
    oldText: string,
    newText: string,
  ): Promise<string> {
    const pad = 2000;
    const parts: string[] = [];
    let added = 0;
    let removed = 0;
    const oldB = Buffer.from(oldText, "utf8");
    const newB = Buffer.from(newText, "utf8");
    for (const at of hits) {
      const from = Math.max(0, at - pad);
      const to = Math.min(data.length, at + oldB.length + pad);
      const region = data.subarray(from, to).toString("utf8");
      const idx = region.indexOf(oldText);
      if (idx < 0) {
        continue;
      }
      const after = region.slice(0, idx) + newText + region.slice(idx + oldText.length);
      const h = diffHunks(trimToLines(region, from > 0, to < data.length), trimToLines(after, from > 0, to < data.length));
      if (h.text === "") {
        continue;
      }
      parts.push(h.text);
      added += h.added;
      removed += h.removed;
    }
    return JSON.stringify({
      preview: true,
      path: this.guestPath(target),
      occurrences: hits.length,
      added_lines: added,
      removed_lines: removed,
      diff: parts.join("\n"),
      note: "Nothing was written. Call again without preview to apply this.",
    });
  }

  /** moveFile implements move_file (a rename; refuses an existing destination unless overwrite). */
  async moveFile(_signal: AbortSignal | undefined, args: unknown): Promise<string> {
    const req = decodeArgs<{ from: string; to: string; overwrite?: boolean }>(args);
    if (req === null) {
      throw new Error("move_file: json: cannot unmarshal value into Go value of type struct");
    }
    const src = this.resolveErr(req.from ?? "", "from");
    const dst = this.resolveErr(req.to ?? "", "to");
    if (src === dst) {
      throw new Error(`from and to are the same path (${this.guestPath(src)})`);
    }
    try {
      await fs.stat(src);
    } catch (err) {
      if (isNotExist(err)) {
        throw new Error(`no file at ${this.guestPath(src)}`);
      }
      throw err;
    }
    let existing: { isDirectory: boolean } | null = null;
    try {
      const st = await fs.stat(dst);
      existing = { isDirectory: st.isDirectory() };
    } catch (err) {
      if (!isNotExist(err)) {
        throw err;
      }
    }
    if (existing !== null && req.overwrite !== true) {
      throw new Error(`${this.guestPath(dst)} already exists. Pass overwrite: true to replace it, or choose another path`);
    }
    if (existing !== null && existing.isDirectory) {
      throw new Error(`${this.guestPath(dst)} is a directory; name the destination file itself`);
    }
    await fs.mkdir(path.dirname(dst), { recursive: true, mode: 0o700 });
    await fs.rename(src, dst);
    if (existing !== null) {
      return `moved ${this.guestPath(src)} to ${this.guestPath(dst)} (replaced)`;
    }
    return `moved ${this.guestPath(src)} to ${this.guestPath(dst)}`;
  }

  /** copyFile implements copy_file (streams; refuses an existing destination unless overwrite). */
  async copyFile(_signal: AbortSignal | undefined, args: unknown): Promise<string> {
    const req = decodeArgs<{ from: string; to: string; overwrite?: boolean }>(args);
    if (req === null) {
      throw new Error("copy_file: json: cannot unmarshal value into Go value of type struct");
    }
    const src = this.resolveErr(req.from ?? "", "from");
    const dst = this.resolveErr(req.to ?? "", "to");
    if (src === dst) {
      throw new Error(`from and to are the same path (${this.guestPath(src)})`);
    }
    let info: { size: number; isDirectory: boolean };
    try {
      const st = await fs.stat(src);
      info = { size: st.size, isDirectory: st.isDirectory() };
    } catch (err) {
      if (isNotExist(err)) {
        throw new Error(`no file at ${this.guestPath(src)}`);
      }
      throw err;
    }
    if (info.isDirectory) {
      throw new Error(`${this.guestPath(src)} is a directory; copy_file copies one file`);
    }
    try {
      await fs.stat(dst);
      if (req.overwrite !== true) {
        throw new Error(`${this.guestPath(dst)} already exists. Pass overwrite: true to replace it, or choose another path`);
      }
    } catch (err) {
      if (!isNotExist(err)) {
        throw err;
      }
    }
    await fs.mkdir(path.dirname(dst), { recursive: true, mode: 0o700 });
    const n = await copyFileBytes(src, dst);
    return `copied ${this.guestPath(src)} to ${this.guestPath(dst)} (${n} bytes)`;
  }

  /** deleteFile implements delete_file: move to trash, never recursive, never .git. */
  async deleteFile(_signal: AbortSignal | undefined, args: unknown): Promise<string> {
    const req = decodeArgs<{ path: string }>(args);
    if (req === null) {
      throw new Error("delete_file: json: cannot unmarshal value into Go value of type struct");
    }
    const target = this.resolveErr(req.path ?? "", "path");
    const guest = this.guestPath(target);
    if (target === this.root) {
      throw new Error("refusing to delete the workspace root");
    }
    if (target === this.stateDir() || target.startsWith(this.stateDir() + path.sep)) {
      throw new Error(
        `${guest} is Nine's own bookkeeping (the trash lives there). Use restore_file to recover a deleted file`,
      );
    }
    const rel0 = path.relative(this.root, target);
    for (const part of rel0.split("/")) {
      if (part === ".git") {
        throw new Error(`refusing to delete ${guest}: it is inside a git directory`);
      }
    }
    let info: { size: number; isDirectory: boolean };
    try {
      const st = await fs.stat(target);
      info = { size: st.size, isDirectory: st.isDirectory() };
    } catch (err) {
      if (isNotExist(err)) {
        throw new Error(`no file at ${guest}`);
      }
      throw err;
    }
    if (info.isDirectory) {
      const entries = await fs.readdir(target);
      if (entries.length > 0) {
        throw new Error(`${guest} is a directory and is not empty. Delete its contents first — there is no recursive delete`);
      }
    }
    await this.trashTo(target);
    if (info.isDirectory) {
      return `deleted ${guest} (empty directory). It is recoverable with trash_list and restore_file until the trash is swept.`;
    }
    return `deleted ${guest} (${info.size} bytes). It is recoverable with trash_list and restore_file until the trash is swept.`;
  }

  /** trashList implements trash_list: newest first. */
  async trashList(_signal: AbortSignal | undefined, args: unknown): Promise<string> {
    const req = decodeArgs<{ path?: string; limit?: number }>(args);
    if (req === null) {
      throw new Error("trash_list: json: cannot unmarshal value into Go value of type struct");
    }
    try {
      await fs.stat(this.trashDir());
    } catch {
      return JSON.stringify({ entries: [], note: "the trash is empty" });
    }
    const filter = (req.path ?? "").trim();
    let cap = req.limit ?? 0;
    if (cap <= 0) {
      cap = 50;
    }
    const names = await fs.readdir(this.trashDir());
    const valid: string[] = [];
    for (const e of names) {
      if (trashEntryTime(e) !== "") {
        valid.push(e);
      }
    }
    valid.sort().reverse(); // sort.Sort(sort.Reverse(StringSlice)) — newest first

    const entries: Record<string, unknown>[] = [];
    for (const name of valid) {
      const files: trashFile[] = [];
      await this.walkTrash(path.join(this.trashDir(), name), "", files);
      const matched: Record<string, unknown>[] = [];
      for (const tf of files) {
        if (filter !== "" && !tf.original.includes(filter)) {
          continue;
        }
        matched.push({ original_path: tf.original, size: tf.size });
      }
      if (matched.length === 0) {
        continue;
      }
      entries.push({ entry: name, deleted_at: trashEntryTime(name), files: matched });
      if (entries.length >= cap) {
        break;
      }
    }
    if (entries.length === 0) {
      const note = filter !== "" ? `nothing in the trash matches ${filter}` : "the trash is empty";
      return JSON.stringify({ entries: [], note });
    }
    return JSON.stringify({ entries });
  }

  /** walkTrash lists the files an entry holds, as workspace-relative paths. */
  async walkTrash(dir: string, prefix: string, out: trashFile[]): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const rel = prefix === "" ? e.name : prefix + "/" + e.name;
      let st;
      try {
        st = await fs.stat(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        await this.walkTrash(full, rel, out);
        continue;
      }
      out.push({ trashed: full, original: guestRoot + "/" + rel.split(path.sep).join("/"), size: st.size });
    }
  }

  /** restoreFile implements restore_file: never overwrites. */
  async restoreFile(_signal: AbortSignal | undefined, args: unknown): Promise<string> {
    const req = decodeArgs<{ entry: string; path?: string; to?: string }>(args);
    if (req === null) {
      throw new Error("restore_file: json: cannot unmarshal value into Go value of type struct");
    }
    const name = (req.entry ?? "").trim();
    if (name === "") {
      throw new Error("entry is required — list them with trash_list");
    }
    if (name.includes("/")) {
      throw new Error(`entry must be a trash entry name, not a path (got ${name})`);
    }
    const dir = path.join(this.trashDir(), name);
    try {
      await fs.stat(dir);
    } catch {
      throw new Error(`no trash entry named ${name}. It may have been swept; list what remains with trash_list`);
    }
    const files: trashFile[] = [];
    await this.walkTrash(dir, "", files);
    if (files.length === 0) {
      throw new Error(`trash entry ${name} holds no files`);
    }
    const want = (req.path ?? "").trim();
    let chosen: trashFile[];
    if (want !== "") {
      chosen = files.filter((tf) => tf.original.includes(want));
    } else {
      chosen = files;
    }
    if (chosen.length === 0) {
      throw new Error(`trash entry ${name} has no file matching ${want}`);
    }
    if (chosen.length > 1) {
      const names = chosen.map((tf) => tf.original);
      throw new Error(`trash entry ${name} holds ${chosen.length} files; pass path to choose one of: ${names.join(", ")}`);
    }
    const file = chosen[0]!;
    let dest = file.original;
    if ((req.to ?? "").trim() !== "") {
      const d = this.resolveErr(req.to!, "to");
      dest = this.guestPath(d);
    }
    const destHost = this.resolveErr(dest, "to");
    let destExists = true;
    try {
      await fs.stat(destHost);
    } catch (err) {
      if (!isNotExist(err)) {
        throw err;
      }
      destExists = false;
    }
    if (destExists) {
      throw new Error(
        `${dest} already exists. Restoring over it would destroy the current file — pass to with a free path if you want both`,
      );
    }
    await fs.mkdir(path.dirname(destHost), { recursive: true, mode: 0o700 });
    await fs.rename(file.trashed, destHost);
    if (dest === file.original) {
      return `restored ${dest}`;
    }
    return `restored ${dest} (originally ${file.original})`;
  }

  /** diffFile implements diff_file: unified diff against the most recent trashed version (or a named trash entry). */
  async diffFile(_signal: AbortSignal | undefined, args: unknown): Promise<string> {
    const req = decodeArgs<{ path: string; against?: string }>(args);
    if (req === null) {
      throw new Error("diff_file: json: cannot unmarshal value into Go value of type struct");
    }
    const target = this.resolveErr(req.path ?? "", "path");
    const guest = this.guestPath(target);
    const rel = path.relative(this.root, target);

    let currentText = "";
    let currentTruncated = false;
    let currentErr: unknown = null;
    try {
      const st = await fs.stat(target);
      [currentText, currentTruncated] = await readWholeCapped(target, st.size);
    } catch (err) {
      currentErr = err;
    }

    let entry = (req.against ?? "").trim();
    entry = entry.startsWith("trash:") ? entry.slice("trash:".length) : entry;

    let prevPath = "";
    let prevSize = 0;
    let prevAt = "";
    if (entry !== "") {
      const cand = path.join(this.trashDir(), entry, rel);
      let st;
      try {
        st = await fs.stat(cand);
      } catch {
        st = null;
      }
      if (st === null || st.isDirectory()) {
        throw new Error(`trash entry ${entry} does not hold ${guest}`);
      }
      prevPath = cand;
      prevSize = st.size;
      prevAt = trashEntryTime(entry);
    } else {
      try {
        await fs.stat(this.trashDir());
      } catch {
        throw new Error(`nothing is in the trash, so ${guest} has no previous version to compare`);
      }
      const names = await fs.readdir(this.trashDir());
      const valid: string[] = [];
      for (const e of names) {
        if (trashEntryTime(e) !== "") {
          valid.push(e);
        }
      }
      valid.sort().reverse();
      for (const name of valid) {
        const cand = path.join(this.trashDir(), name, rel);
        try {
          const st = await fs.stat(cand);
          if (!st.isDirectory()) {
            prevPath = cand;
            prevSize = st.size;
            prevAt = trashEntryTime(name);
            entry = name;
            break;
          }
        } catch {
          // not in this entry; try the next
        }
      }
      if (prevPath === "") {
        throw new Error(
          `no previous version of ${guest} is in the trash. Only a file that write_file, edit_file or delete_file has changed has one`,
        );
      }
    }

    const [prevText, prevTrunc] = await readWholeCapped(prevPath, prevSize);
    const h = diffHunks(prevText, currentText);

    const note = h.added === 0 && h.removed === 0 ? "No line-level difference between the two versions." : "";
    return JSON.stringify({
      path: guest,
      against: entry,
      previous_at: prevAt,
      deleted: currentErr !== null,
      added_lines: h.added,
      removed_lines: h.removed,
      diff: h.text,
      truncated: h.truncated || prevTrunc || currentTruncated,
      note,
    });
  }
}

/** entryName is the trash entry name the daemon's sweeper parses for age: <UTC>-<random hex>. */
export function entryName(): string {
  const now = new Date();
  const b = randomBytes(4);
  return (
    `${now.getUTCFullYear()}${pad2(now.getUTCMonth() + 1)}${pad2(now.getUTCDate())}` +
    `T${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}${pad2(now.getUTCSeconds())}Z-` +
    b.toString("hex")
  );
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** versionToken identifies a file as it was read: mtime-size. */
function versionToken(info: { mtimeMs: number; size: number }): string {
  return `${Math.trunc(info.mtimeMs)}-${info.size}`;
}

const sniffBytes = 8192;

/** isNotExist mirrors os.IsNotExist. */
function isNotExist(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "ENOENT";
}

/** decodeOrExplain decodes bytes as strict UTF-8 or explains why it cannot. */
function decodeOrExplain(b: Buffer, guest: string): string {
  // Go utf8.Valid: Node strings from Buffer.toString always "decode", so check
  // the bytes directly for validity.
  if (!isValidUTF8(b)) {
    throw new Error(
      `${guest} is not valid UTF-8, so it cannot be returned as text. Read a byte range with offset and limit if you need part of it`,
    );
  }
  return b.toString("utf8");
}

function isValidUTF8(b: Buffer): boolean {
  // TextDecoder with fatal:true is the strict check.
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(b);
    return true;
  } catch {
    return false;
  }
}

/**
 * trimPartialRunes drops a continuation-byte run at the start of a window and an
 * incomplete sequence at its end, so a window landing mid-character decodes
 * cleanly instead of failing.
 */
function trimPartialRunes(b: Buffer, trimHead: boolean): Buffer {
  let from = 0;
  let to = b.length;
  if (trimHead) {
    while (from < to && (b[from]! & 0xc0) === 0x80) {
      from++;
    }
  }
  let back = to - 1;
  let seen = 0;
  while (back >= from && (b[back]! & 0xc0) === 0x80 && seen < 3) {
    back--;
    seen++;
  }
  if (back >= from) {
    const lead = b[back]!;
    let need = 1;
    if (lead >= 0xf0) need = 4;
    else if (lead >= 0xe0) need = 3;
    else if (lead >= 0xc0) need = 2;
    if (need > 1 && seen < need - 1) {
      to = back;
    }
  }
  return b.subarray(from, to);
}

/** numberFrom prefixes each line with its number. */
function numberFrom(text: string, start: number): string {
  const lines = text.split("\n");
  let b = "";
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) {
      b += "\n";
    }
    b += `${start + i}\t${lines[i]}`;
  }
  return b;
}

/** readRange reads up to limit bytes from offset; limit 0 means the rest. */
async function readRange(p: string, off: number, lim: number, size: number): Promise<Buffer> {
  if (off >= size) {
    return Buffer.alloc(0);
  }
  if (lim <= 0 || off + lim > size) {
    lim = size - off;
  }
  const fh = await fs.open(p, "r");
  try {
    const buf = Buffer.alloc(lim);
    const { bytesRead } = await fh.read(buf, 0, lim, off);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** sameContent reports whether the file already holds exactly body. */
async function sameContent(p: string, size: number, body: string): Promise<boolean> {
  const bodyB = Buffer.from(body, "utf8");
  if (bodyB.length !== size) {
    return false;
  }
  const fh = await fs.open(p, "r");
  try {
    const buf = Buffer.alloc(1 << 20);
    let at = 0;
    while (at < bodyB.length) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, bodyB.length - at), at);
      if (bytesRead === 0) {
        return false;
      }
      if (!buf.subarray(0, bytesRead).equals(bodyB.subarray(at, at + bytesRead))) {
        return false;
      }
      at += bytesRead;
    }
    return true;
  } finally {
    await fh.close();
  }
}

function isInt(f: number): boolean {
  return f === Math.trunc(f);
}

/**
 * findAllOffsets returns byte offsets of every occurrence of needle, stopping
 * once want+1 have been found (to detect "more than want").
 */
function findAllOffsets(hay: Buffer, needle: Buffer, all: boolean, want: number): number[] {
  const limit = all ? hay.length + 1 : want + 1;
  const out: number[] = [];
  let from = 0;
  while (from <= hay.length - needle.length && out.length < limit) {
    const at = hay.indexOf(needle, from);
    if (at < 0) {
      break;
    }
    out.push(at);
    from = at + 1;
  }
  return out;
}

/** trimToLines drops the partial first and last lines of a byte window. */
function trimToLines(text: string, cutHead: boolean, cutTail: boolean): string {
  if (cutHead) {
    const nl = text.indexOf("\n");
    if (nl >= 0) {
      text = text.slice(nl + 1);
    }
  }
  if (cutTail) {
    const nl = text.lastIndexOf("\n");
    if (nl >= 0) {
      text = text.slice(0, nl);
    }
  }
  return text;
}

async function copyFileBytes(src: string, dst: string): Promise<number> {
  const inFh = await fs.open(src, "r");
  try {
    const outFh = await fs.open(dst, "w", 0o600);
    try {
      const buf = Buffer.alloc(1 << 20);
      let total = 0;
      for (;;) {
        const { bytesRead } = await inFh.read(buf, 0, buf.length, null);
        if (bytesRead === 0) break;
        await outFh.write(buf.subarray(0, bytesRead));
        total += bytesRead;
      }
      return total;
    } finally {
      await outFh.close();
    }
  } finally {
    await inFh.close();
  }
}

/** trashEntryTime parses an entry name's UTC timestamp, or "" if malformed. */
export function trashEntryTime(name: string): string {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-/.exec(name);
  if (m === null) {
    return "";
  }
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`;
}

interface trashFile {
  trashed: string;
  original: string;
  size: number;
}

const maxDiffSide = 1 << 20;

/** readWholeCapped reads a file up to maxDiffSide bytes; reports truncation. */
async function readWholeCapped(p: string, size: number): Promise<[string, boolean]> {
  const take = Math.min(size, maxDiffSide);
  const fh = await fs.open(p, "r");
  try {
    const buf = Buffer.alloc(take);
    const { bytesRead } = await fh.read(buf, 0, take, 0);
    return [buf.subarray(0, bytesRead).toString("utf8"), take < size];
  } finally {
    await fh.close();
  }
}

function countByte(b: Buffer, c: number): number {
  let n = 0;
  for (let i = 0; i < b.length; i++) {
    if (b[i] === c) n++;
  }
  return n;
}
