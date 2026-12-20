// Port of internal/agent/workspace.go.
//
// The Dispatcher.setWorkspace method lives with the Dispatcher class in
// dispatcher.ts (so this module stays a leaf of the import graph); the
// placeholder registration, the search rendering, and the empty-result message
// (noSearchHitsMessage, declared in register_memory.go but shared with
// workspace.go) live here to keep the import graph acyclic.

import type { Dispatcher } from "./dispatcher.js";
import { schema } from "../plugin/contract.js";
import type * as llm from "../llm/index.js";
import type { Store } from "../memory/db.js";
import type { FileSearchResult } from "../memory/files.js";

/** WorkspaceHit is one workspace search result, with the snippet read from the file rather than from an index — so it shows the file as it is now. */
export interface WorkspaceHit {
  path: string;
  snippet: string;
  source: string; // "workspace" or "scan"
}

/**
 * WorkspaceBackend is the workspace index, as the dispatcher needs it. The
 * implementation lives in the runtime, which owns the scanner and the root;
 * this is the narrow view the tools use.
 */
export interface WorkspaceBackend {
  /**
   * Search returns hits under pathPrefix, how many files under that prefix are
   * known but unindexed, and whether the first full scan has finished.
   */
  search(
    signal: AbortSignal | undefined,
    query: string,
    pathPrefix: string,
    limit: number,
  ): Promise<[hits: WorkspaceHit[], skipped: number, scanned: boolean]>;
  /** List returns a JSON listing for list_files. */
  list(signal: AbortSignal | undefined, prefix: string, pattern: string, changedSince: string, limit: number): Promise<string>;
}

/**
 * errMsg is Go's %v/%w on an error: its message. Shared by the register files,
 * which cannot import dispatcher.ts at runtime (import-graph cycle), so it
 * lives in this leaf module.
 */
export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * decodeArgs mirrors json.Unmarshal(args, &req) for an anonymous struct: the
 * already-parsed JSON value cast to T, or null when args is not a JSON object
 * (Go's unmarshal would fail). Handlers wrap the null in their tool-prefixed
 * error, as Go wraps the unmarshal error.
 */
export function decodeArgs<T extends object>(args: unknown): T | null {
  let v: unknown = args;
  if (typeof args === "string") {
    // A raw JSON text (Go json.RawMessage carried as bytes) parses first.
    try {
      v = JSON.parse(args);
    } catch {
      return null;
    }
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    return null;
  }
  return v as T;
}

/**
 * workspaceToolDefs are advertised whenever the daemon runs, like read_file and
 * write_file: a workspace that is not configured is an operator's setting, and
 * the tool says so rather than being silently absent.
 */
export const workspaceToolDefs: llm.ToolDef[] = [
  {
    name: "list_files",
    displayName: "List Files",
    description:
      "List files in the workspace. Filter by prefix (a directory), by pattern (a glob such as *_test.go, matched against the whole path), or by changed_since (an ISO-8601 timestamp) to see what appeared or changed — including files created outside Nine, by a git pull or dropped in by a person. Each entry reports its size and whether its text is searchable.",
    input_schema: schema(
      `{"type":"object","properties":{"prefix":{"type":"string","description":"Only paths under this directory."},"pattern":{"type":"string","description":"Glob over the whole path, e.g. *_test.go or src/*.md."},"changed_since":{"type":"string","description":"ISO-8601 timestamp; only files changed at or after it."},"limit":{"type":"integer","description":"Maximum entries (default 200)."}}}`,
    ),
  },
];

/**
 * registerWorkspacePlaceholders installs handlers that explain an unconfigured
 * workspace, so an advertised tool never fails with "unknown tool".
 */
export function registerWorkspacePlaceholders(d: Dispatcher): void {
  if (d.handlers["list_files"] !== undefined) {
    return;
  }
  d.handlers["list_files"] = () => {
    throw new Error("no workspace is configured; set [workspace].root");
  };
  d.backends["list_files"] = "builtin";
}

/**
 * workspaceSearchOutput renders one result set from two places: files the store
 * holds (spilled tool output) and files on disk.
 *
 * Both are labelled. A model that cannot tell which namespace a hit came from
 * cannot tell which tool will read it back, and the recovery messages in
 * register_memory.go exist because it guessed wrong.
 */
export function workspaceSearchOutput(
  store: Store,
  query: string,
  pathPrefix: string,
  stored: FileSearchResult[] | null,
  hits: WorkspaceHit[],
  skipped: number,
  scanned: boolean,
): string {
  interface result {
    path: string;
    snippet: string;
    source: string;
  }
  const out: result[] = [];
  for (const h of hits) {
    const src = h.source === "" ? "workspace" : h.source;
    out.push({ path: h.path, snippet: h.snippet, source: src });
  }
  for (const r of stored ?? []) {
    out.push({ path: r.path, snippet: r.snippet, source: "spill" });
  }

  const payload: Record<string, unknown> = { results: out };

  // What the search could not look at is part of the answer. "No matches" is
  // read as "not there", and a live model answered an empty result by
  // inventing a value (adr/tool-output-spill.md).
  const notes: string[] = [];
  if (!scanned) {
    notes.push("the first workspace scan has not finished, so some files are not searchable yet");
  }
  if (skipped > 0) {
    notes.push(`${skipped} file(s) here are not indexed (too large, or not text); name one in path to scan it directly`);
  }
  if (out.length === 0) {
    notes.push(noSearchHitsMessage(store, query, pathPrefix));
  }
  if (notes.length > 0) {
    payload["note"] = notes.join("; ");
  }

  return JSON.stringify(payload);
}

/**
 * noSearchHitsMessage explains an empty file_search_text result. Nine has two
 * file namespaces — the workspace filesystem (shell, read_file, write_file) and
 * the memory file store (spilled tool output, read with read_file) — and a model
 * that searches the wrong one gets zero hits for a reason it cannot see.
 */
export function noSearchHitsMessage(store: Store, query: string, pathFilter: string): string {
  if (pathFilter === "") {
    return (
      `No stored file matched ${JSON.stringify(query)}. The memory file store may be empty, ` +
      "or the text may be in the workspace filesystem instead (try shell/read_file)."
    );
  }
  // Go: paths, err := store.FileList(pathFilter); if err == nil && len(paths) == 0 —
  // a failed listing falls through to the generic message.
  let paths: string[] | null = null;
  try {
    paths = store.fileList(pathFilter);
  } catch {
    paths = null;
  }
  if (paths !== null && paths.length === 0) {
    let msg = `No file is stored under ${JSON.stringify(pathFilter)}, so nothing could be searched.`;
    if (pathFilter.startsWith("/") || pathFilter.startsWith("./")) {
      msg +=
        " That looks like a workspace filesystem path; this tool searches the" +
        " MEMORY FILE STORE, whose paths have no leading slash (for example a" +
        " spill/... path from a truncated tool result).";
    }
    let stored: string[] | null = null;
    try {
      stored = store.fileList("");
    } catch {
      stored = null;
    }
    if (stored !== null && stored.length > 0) {
      const shown = stored.length > searchHintLimit ? stored.slice(0, searchHintLimit) : stored;
      msg += " Stored paths available now: " + shown.join(", ");
    }
    return msg;
  }
  return `No text matching ${JSON.stringify(query)} was found in the file(s) under ${JSON.stringify(pathFilter)}.`;
}

/**
 * searchHintLimit caps how many stored paths an empty-result message lists, so
 * the hint cannot itself blow the output cap.
 */
export const searchHintLimit = 20;
