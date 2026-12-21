// Ported from internal/runtime/handlers_workspace.go.
//
// The operator's workspace files (adr/web-ui.md §10): list a directory, read a
// file, write one, delete one. The workspace is the operator's directory, so
// they reach all of it but Nine's own bookkeeping in .nine/, which stays
// private. An overwrite or a delete moves the old file to the trash, as the
// file tools do, so the agent's trash_list and restore_file can bring it back.
//
// Go opens the workspace with os.OpenRoot, which Node has no equivalent of:
// workspaceRoot below emulates it — every path is resolved against the root and
// a resolved path (or symlink target) that escapes the root is refused, so no
// path, and no symbolic link inside the workspace, resolves outside it.
//
// Workspace-relative paths are slash-based (Go's path package), so they use
// path.posix; filesystem paths use path (Go's filepath).
//
// The Go handler is a method on *Daemon; in TS it is an exported function
// taking the daemon as its first argument — the shape daemon.ts's dispatch
// calls it in: await handleWorkspace(d, enc, r).

import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import * as fsp from "node:fs/promises";
import path from "node:path";

import * as protocol from "../protocol/index.js";
import { Daemon, type MsgEncoder } from "./daemon.js";
import { errMsg } from "./handlers_operator.js";
import { WorkspaceStateDir, WorkspaceTrashDir } from "./workspace_trash.js";
import { patchClass } from "../util/patch.js";

// The workspace verb is also attached to the Daemon class (augmentation +
// prototype assignment) for daemon.ts's method-style dispatch; the standalone
// function below is the same handler with the daemon as first argument.
declare module "./daemon.js" {
  interface Daemon {
    handleWorkspace(enc: MsgEncoder, r: protocol.WorkspaceReq): Promise<void>;
  }
}

// errVersion is a write or delete whose file changed since the caller read it.
const errVersion = new Error("the file changed since it was read");

// fileInfo is the fs.FileInfo subset entryOf needs. mtimeNs/size are bigint
// because Go formats them with %x from the int64 stat fields.
interface fileInfo {
  name: string;
  isDir: boolean;
  size: bigint;
  mtime: Date;
  mtimeNs: bigint;
}

// workspaceRoot emulates Go's os.Root over the workspace root.
class workspaceRoot {
  private constructor(private readonly rootPath: string) {}

  static async open(p: string): Promise<workspaceRoot> {
    // Go's os.OpenRoot resolves the root itself once.
    return new workspaceRoot(await fsp.realpath(p));
  }

  // resolve confines p lexically: ".." may not climb out of the root. A leading
  // slash is treated as relative to the root (chroot semantics), as os.Root does.
  private resolve(p: string): string {
    const abs = path.resolve(this.rootPath, p.replace(/^\/+/, ""));
    if (abs !== this.rootPath && !abs.startsWith(this.rootPath + path.sep)) {
      throw new Error(`path outside root: ${p}`);
    }
    return abs;
  }

  // real resolves p and refuses when the path — or a symlink it passes
  // through — leaves the root. For a not-yet-existing path the parent is
  // resolved instead and the base appended.
  private async real(p: string): Promise<string> {
    const abs = this.resolve(p);
    let rp: string;
    try {
      rp = await fsp.realpath(abs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      // Walk up to the nearest existing ancestor and rejoin the missing tail:
      // a mkdirAll target can be arbitrarily deep (a fresh trash entry is two
      // levels the moment it is named), and Go's os.Root.MkdirAll reaches
      // through every missing parent.
      let dir = path.dirname(abs);
      const tail = [path.basename(abs)];
      for (;;) {
        try {
          dir = await fsp.realpath(dir);
          break;
        } catch (err2) {
          if ((err2 as NodeJS.ErrnoException).code !== "ENOENT") throw err2;
          tail.unshift(path.basename(dir));
          const parent = path.dirname(dir);
          if (parent === dir) throw err;
          dir = parent;
        }
      }
      rp = path.join(dir, ...tail);
    }
    if (rp !== this.rootPath && !rp.startsWith(this.rootPath + path.sep)) {
      throw new Error(`path outside root: ${p}`);
    }
    return rp;
  }

  // realNoFollow confines p like real but resolves only the parent, so the
  // final component (a possible symlink) is not followed — for rename/remove,
  // which in Go operate on the link itself.
  private async realNoFollow(p: string): Promise<string> {
    const abs = this.resolve(p);
    const parent = await fsp.realpath(path.dirname(abs));
    const rp = path.join(parent, path.basename(abs));
    if (rp !== this.rootPath && !rp.startsWith(this.rootPath + path.sep)) {
      throw new Error(`path outside root: ${p}`);
    }
    return rp;
  }

  async openDir(p: string): Promise<string[]> {
    return await fsp.readdir(await this.real(p));
  }

  // stat follows symlinks (like os.Root.Stat) and refuses an escaping target.
  async stat(p: string): Promise<fileInfo> {
    const abs = await this.real(p);
    const st = await fsp.stat(abs, { bigint: true });
    return {
      name: path.posix.basename(p),
      isDir: st.isDirectory(),
      size: st.size,
      mtime: st.mtime,
      mtimeNs: st.mtimeNs,
    };
  }

  async readFile(p: string): Promise<Uint8Array> {
    return new Uint8Array(await fsp.readFile(await this.real(p)));
  }

  async writeFile(p: string, content: Uint8Array, mode: number): Promise<void> {
    await fsp.writeFile(await this.real(p), content, { mode });
  }

  async mkdirAll(p: string, mode: number): Promise<void> {
    await fsp.mkdir(await this.real(p), { recursive: true, mode });
  }

  async rename(oldP: string, newP: string): Promise<void> {
    await fsp.rename(await this.realNoFollow(oldP), await this.realNoFollow(newP));
  }

  async remove(p: string): Promise<void> {
    // Go's os.Remove: unlink a file, rmdir an empty directory. Node's fs.rm
    // without recursive refuses every directory, empty included, so an empty
    // one is removed with rmdir the way the Go original could.
    const t = await this.realNoFollow(p);
    try {
      await fsp.unlink(t);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EISDIR" && code !== "EPERM") throw err;
      await fsp.rmdir(t);
    }
  }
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
      else if (!rooted) out.push(".."); // rooted: ".." at the root is dropped
    } else {
      out.push(part);
    }
  }
  const r = (rooted ? "/" : "") + out.join("/");
  return r === "" ? "." : r;
}

// rfc3339UTC renders d the way Go's t.UTC().Format(time.RFC3339) does:
// second precision, Z suffix.
function rfc3339UTC(d: Date): string {
  return d.toISOString().replace(/\.\d+Z$/, "Z");
}

// goTimestampUTC renders d with the Go layout "20060102T150405Z" (UTC).
function goTimestampUTC(d: Date): string {
  const p2 = (n: number): string => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}T${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}${p2(d.getUTCSeconds())}Z`;
}

// decodeBase64Strict is Go's base64.StdEncoding.DecodeString for the workspace
// args' content: strict alphabet/padding, "illegal base64 data at input byte N".
function decodeBase64Strict(s: string): Uint8Array {
  const len = s.length;
  if (len % 4 !== 0) {
    throw new Error(`illegal base64 data at input byte ${len - (len % 4)}`);
  }
  for (let i = 0; i < len; i++) {
    const c = s.charAt(i);
    if (c === "=") {
      if (i < len - 2 || (i === len - 2 && s.charAt(len - 1) !== "=")) {
        throw new Error(`illegal base64 data at input byte ${i}`);
      }
    } else if (!/[A-Za-z0-9+/]/.test(c)) {
      throw new Error(`illegal base64 data at input byte ${i}`);
    }
  }
  return new Uint8Array(Buffer.from(s, "base64"));
}

export async function handleWorkspace(d: Daemon, enc: MsgEncoder, r: protocol.WorkspaceReq): Promise<void> {
  const reply = (v: unknown, err: unknown): void => {
    if (err != null) {
      enc.encode(protocol.newErrorMsg(errMsg(err)));
      return;
    }
    enc.encode(protocol.newTextMsg(protocol.TypeWorkspace, JSON.stringify(v)));
  };
  if (d.workspaceRoot === "") {
    reply(null, new Error("no workspace is configured ([workspace].root)"));
    return;
  }
  let args: protocol.WorkspaceArgs = {};
  let content: Uint8Array = new Uint8Array(0);
  if (r.args != null) {
    // Go: json.Unmarshal(r.Args, &args) — Args is the raw JSON of WorkspaceArgs,
    // whose Content is []byte, so invalid base64 fails the unmarshal here.
    if (typeof r.args !== "object" || Array.isArray(r.args)) {
      reply(null, new Error(`workspace: json: cannot unmarshal ${Array.isArray(r.args) ? "array" : typeof r.args} into Go value of type protocol.WorkspaceArgs`));
      return;
    }
    args = r.args as protocol.WorkspaceArgs;
    if (args.content !== undefined) {
      if (typeof args.content !== "string") {
        reply(null, new Error(`workspace: json: cannot unmarshal ${typeof args.content} into Go struct field WorkspaceArgs.content of type []byte`));
        return;
      }
      try {
        content = decodeBase64Strict(args.content);
      } catch (err) {
        reply(null, new Error(`workspace: ${errMsg(err)}`, { cause: err }));
        return;
      }
    }
  }
  let root: workspaceRoot;
  try {
    root = await workspaceRoot.open(d.workspaceRoot);
  } catch (err) {
    reply(null, new Error(`workspace: ${errMsg(err)}`, { cause: err }));
    return;
  }
  const ws = new workspaceFiles(root);
  try {
    switch (r.action) {
      case protocol.WorkspaceList:
        reply(await ws.list(args.path ?? ""), null);
        break;
      case protocol.WorkspaceRead:
        reply(await ws.read(args.path ?? ""), null);
        break;
      case protocol.WorkspaceWrite:
        reply(await ws.write(args.path ?? "", content, args.if_version ?? "", new Date()), null);
        break;
      case protocol.WorkspaceDelete:
        reply(await ws.remove(args.path ?? "", args.if_version ?? "", new Date()), null);
        break;
      default:
        reply(
          null,
          new Error(`unknown workspace action ${JSON.stringify(r.action)} (want one of ${protocol.WorkspaceActions.join(", ")})`),
        );
    }
  } catch (err) {
    reply(null, err);
  }
};

// workspaceFiles is the workspace opened as a root: no path, and no
// symbolic link inside it, resolves outside the root.
class workspaceFiles {
  constructor(readonly root: workspaceRoot) {}

  // rel cleans a path relative to the root and refuses Nine's own state; "" and
  // "." are the root itself.
  rel(p: string): string {
    p = cleanPosix(p.trim().replace(/^\//, "")); // Go: TrimSpace, TrimPrefix "/", path.Clean
    if (p === ".." || p.startsWith("../")) {
      throw new Error(`${p} is outside the workspace`);
    }
    const first = p.split("/")[0] ?? "";
    if (first.toLowerCase() === WorkspaceStateDir.toLowerCase()) {
      // Go: strings.EqualFold(first, WorkspaceStateDir)
      throw new Error(`${p} is Nine's own state and is not reachable here`);
    }
    return p;
  }

  async list(dir: string): Promise<protocol.WorkspaceListing> {
    const p = this.rel(dir);
    let names: string[];
    try {
      names = await this.root.openDir(p);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") throw notFound(p, err);
      if (code === "ENOTDIR") throw new Error(`${p} is not a directory`);
      throw err;
    }
    const out: protocol.WorkspaceListing = { path: "", entries: [] };
    if (p !== ".") {
      out.path = p;
    }
    for (const name of names) {
      const child = path.posix.join(p, name);
      try {
        this.rel(child);
      } catch {
        continue; // .nine at the root
      }
      // Stat follows a link inside the root; one that leaves it is not listed.
      let info: fileInfo;
      try {
        info = await this.root.stat(child);
      } catch {
        continue;
      }
      out.entries.push(entryOf(child, info));
    }
    // Directories first, then by case-insensitive name (Go: slices.SortFunc with
    // strings.Compare on the lowercased names; JS sort is stable where Go's
    // pdqsort is not, which only matters for names equal after lowercasing).
    out.entries.sort((a, b) => {
      if (a.dir !== b.dir) {
        return a.dir ? -1 : 1;
      }
      const x = a.name.toLowerCase();
      const y = b.name.toLowerCase();
      return x < y ? -1 : x > y ? 1 : 0;
    });
    return out;
  }

  async read(file: string): Promise<protocol.WorkspaceFile> {
    const [p, info] = await this.file(file);
    if (info.size > BigInt(protocol.MaxWorkspaceFileBytes)) {
      throw new Error(
        `${p} is ${info.size} bytes, over the ${protocol.MaxWorkspaceFileBytes >> 20} MB this reads; use a backup to take it`,
      );
    }
    const content = await this.root.readFile(p);
    return { ...entryOf(p, info), content: Buffer.from(content).toString("base64") };
  }

  async write(file: string, content: Uint8Array, ifVersion: string, now: Date): Promise<protocol.WorkspaceEntry> {
    const p = this.rel(file);
    if (p === ".") {
      throw new Error("path is required");
    }
    const first = p.split("/")[0] ?? "";
    if (first === "spill") {
      throw new Error(`${p} is reserved: spill/ names truncated tool output, which only Nine writes`);
    }
    if (content.length > protocol.MaxWorkspaceFileBytes) {
      throw new Error(`the file is over the ${protocol.MaxWorkspaceFileBytes >> 20} MB this writes`);
    }
    let trashed = "";
    let info: fileInfo | null = null;
    try {
      info = await this.root.stat(p);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      if (ifVersion !== "") {
        throw new Error(`${p}: ${errVersion.message}`, { cause: errVersion });
      }
    }
    if (info !== null) {
      if (info.isDir) {
        throw new Error(`${p} is a directory`);
      }
      if (ifVersion !== "" && ifVersion !== entryOf(p, info).version) {
        throw new Error(`${p}: ${errVersion.message}`, { cause: errVersion });
      }
      trashed = await this.trash(p, now);
    }
    const dir = path.posix.dirname(p);
    if (dir !== ".") {
      await this.root.mkdirAll(dir, 0o755);
    }
    try {
      await this.root.writeFile(p, content, 0o644);
    } catch (err) {
      if (trashed !== "") {
        // put the old file back
        await this.root.rename(path.posix.join(WorkspaceTrashDir, trashed, p), p).catch(() => {});
      }
      throw err;
    }
    const info2 = await this.root.stat(p);
    const e = entryOf(p, info2);
    if (trashed !== "") {
      e.trashed = trashed;
    }
    return e;
  }

  // remove moves a file to the trash, or removes an empty directory.
  async remove(file: string, ifVersion: string, now: Date): Promise<protocol.WorkspaceEntry> {
    const p = this.rel(file);
    if (p === ".") {
      throw new Error("the workspace root cannot be deleted");
    }
    let info: fileInfo;
    try {
      info = await this.root.stat(p);
    } catch (err) {
      throw notFound(p, err);
    }
    const e = entryOf(p, info);
    if (info.isDir) {
      try {
        await this.root.remove(p);
      } catch {
        throw new Error(`${p} is not empty: delete what it holds first`);
      }
      return e;
    }
    if (ifVersion !== "" && ifVersion !== e.version) {
      throw new Error(`${p}: ${errVersion.message}`, { cause: errVersion });
    }
    e.trashed = await this.trash(p, now);
    return e;
  }

  // file resolves a path that must name a file.
  async file(file: string): Promise<[string, fileInfo]> {
    const p = this.rel(file);
    let info: fileInfo;
    try {
      info = await this.root.stat(p);
    } catch (err) {
      throw notFound(p, err);
    }
    if (info.isDir) {
      throw new Error(`${p} is a directory`);
    }
    return [p, info];
  }

  // trash moves a file to .nine/trash/<entry>/<path>, the layout the file tools
  // and the trash sweeper share, and returns the entry's name.
  async trash(p: string, now: Date): Promise<string> {
    const b = randomBytes(4); // Go: crypto/rand.Read — never fails
    const entry = goTimestampUTC(now) + "-" + b.toString("hex");
    const dest = path.posix.join(WorkspaceTrashDir, entry, p);
    try {
      await this.root.mkdirAll(path.posix.dirname(dest), 0o755);
    } catch (err) {
      throw new Error(`trash ${p}: ${errMsg(err)}`, { cause: err });
    }
    try {
      await this.root.rename(p, dest);
    } catch (err) {
      throw new Error(`trash ${p}: ${errMsg(err)}`, { cause: err });
    }
    return entry;
  }
}

function entryOf(p: string, info: fileInfo): protocol.WorkspaceEntry {
  const e: protocol.WorkspaceEntry = {
    name: info.name,
    path: p,
    bytes: Number(info.size),
    modified: rfc3339UTC(info.mtime),
  };
  if (info.isDir) {
    e.dir = true; // Go: Dir bool `json:"dir,omitempty"` — false is omitted
  } else {
    // Go: fmt.Sprintf("%x-%x", info.ModTime().UnixNano(), info.Size())
    e.version = `${info.mtimeNs.toString(16)}-${info.size.toString(16)}`;
  }
  return e;
}

function notFound(p: string, err: unknown): Error {
  // Go: errors.Is(err, fs.ErrNotExist) → "not found: %s"
  if ((err as NodeJS.ErrnoException).code === "ENOENT") {
    return new Error(`not found: ${p}`);
  }
  return err instanceof Error ? err : new Error(String(err));
}

// Method-style attachment on Daemon, delegating to the standalone function.
patchClass(() => Daemon, "handleWorkspace", function (this: Daemon, enc: MsgEncoder, r: protocol.WorkspaceReq): Promise<void> {
  return handleWorkspace(this, enc, r);
});
