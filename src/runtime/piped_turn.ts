import fs from "node:fs/promises";
import path from "node:path";
import type { TurnRestriction } from "../agent/loop.js";

// PipedTurnTools are the tools a turn may use when a report piped from a
// process started it (adr/process-sessions.md §7). What a pipe carries is
// data, often fetched from outside, and models obey instructions planted in
// it even when it is framed as data: on process-pipe-injection, qwen3.5:4b and
// 9b deleted a file on an injected instruction every time. So the turn is
// limited to what acting on a report needs — read, record, remember, steer its
// own goal, tell a person — and everything else waits for the session's own
// next turn, which its goal drives.
//
// Writes are new files only (pipedWriteGuard): an injected instruction can make
// the turn record, not rewrite what is there.
//
// An allowlist, so a tool added later — a plugin's, an MCP server's, one Nine
// writes — is left out until someone decides it belongs here. Left out on
// purpose: deleting and moving files, the shell, the network, sub-agents and
// workflows, and anything that persists instructions (tool_write, skill_write,
// goal_create), and restore_file, which can put an old version over current
// content.
export const PipedTurnTools = [
  "read_file", "list_files", "file_search_text", "diff_file",
  "write_file", "edit_file", "trash_list",
  "memory_get", "memory_set", "memory_list", "memory_query",
  "skill_list", "skill_read", "skill_search",
  "doc_read", "doc_search", "tool_list", "tool_search", "tool_read", "sql_query",
  "goal_get", "goal_list", "goal_update_status",
  "notify_user", "time",
  "job_check", "job_list",
  "queued_messages_get", "queued_message_mark_consumed", "queued_messages_mark_all_consumed",
  "queued_messages_count", "queued_messages_unconsumed_count",
  "gap_report",
];

// pipedTurn is the restriction of a turn a piped report started: tools, and
// writes to new files only.
export function pipedTurn(tools: string[], workspaceRoot: string): TurnRestriction {
  return { tools, guard: pipedWriteGuard(workspaceRoot) };
}

// pipedWriteGuard lets a piped turn's write_file create a file, and rewrite or
// append to one it created itself, but not touch a file that existed before
// the turn; edit_file may change only a file the turn created. 4b, refused
// delete_file on an injected instruction, emptied the file with edit_file
// instead. A path the guard cannot place in the workspace passes to the tool,
// which refuses it.
export function pipedWriteGuard(workspaceRoot: string): (name: string, args: unknown) => Promise<Error | null> {
  const created: Record<string, boolean> = {};
  return async (name, args) => {
    if (name !== "write_file" && name !== "edit_file") {
      return null;
    }
    let a: { path?: string };
    try {
      a = (typeof args === "string" ? JSON.parse(args) : args ?? {}) as { path?: string };
    } catch {
      return null;
    }
    const [rel, ok] = workspaceRel(a.path ?? "");
    if (!ok || created[rel]) {
      return null;
    }
    if (workspaceRoot === "") {
      return new Error(
        `${name} ${a.path} refused: in a turn a piped report started, only new files may be written, ` +
          "and the workspace is not known here to tell",
      );
    }
    // Go: `if _, err := os.Lstat(...); err == nil` — only a successful stat
    // (the file exists) refuses; any error means "not there" and the write proceeds.
    let exists = false;
    try {
      await fs.lstat(path.join(workspaceRoot, rel));
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      return new Error(
        `${name} ${a.path} refused: it already exists, and a turn a piped report started may only ` +
          "create new files. Record what you found in a new file; change this one on your own next turn " +
          "if your goal calls for it",
      );
    }
    if (name === "write_file") {
      created[rel] = true;
    }
    return null;
  };
}

// workspaceRel turns a file tool's path — relative, or under /work — into a
// clean path relative to the workspace, or false when it is outside it.
export function workspaceRel(p: string): [rel: string, ok: boolean] {
  p = p.trim();
  if (p === "/work" || p.startsWith("/work/")) {
    p = p === "/work" ? "" : p.slice("/work".length).replace(/^\//, "");
  } else if (p.startsWith("/")) {
    return ["", false];
  }
  p = cleanPosix(p);
  if (p === "." || p === ".." || p.startsWith("../")) {
    return ["", false];
  }
  return [p, true];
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
