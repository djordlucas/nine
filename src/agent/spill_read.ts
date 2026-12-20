// Port of internal/agent/spill_read.go.

import type { Dispatcher, HandlerFn } from "./dispatcher.js";
import type { Store } from "../memory/db.js";
import { MissingStorePathError } from "./register_memory.js";
import { SpillPathPrefix } from "./spill.js";
import { decodeArgs } from "./workspace.js";

/**
 * RegisterSpillReader lets read_file serve a `spill/...` path from the store.
 *
 * Truncated tool output lives in the `files` table, not on disk, because only a
 * daemon-owned table keeps a spill byte-identical to what the tool returned
 * (spec/contracts/memory-store.md R-MEM.9). That left the agent with two read
 * tools over two namespaces, and adr/tool-output-spill.md records the result:
 * reaching into the wrong one is the most common model error there is, with
 * three recovery messages written to explain it after the fact.
 *
 * One read tool cannot make that mistake. The dispatcher routes by prefix —
 * `spill/` from the store, everything else to the sandboxed tool over the
 * workspace — so the model names a path and gets its contents, whichever side
 * it lives on.
 *
 * Wrapping rather than replacing: the sandboxed handler keeps every property it
 * has, including the pre-open that confines it. This adds a branch in front of
 * it, not a second implementation of it.
 */
export function registerSpillReader(d: Dispatcher, store: Store | null): void {
  if (store === null) {
    return;
  }
  const sandboxed = d.handlers["read_file"] as HandlerFn | undefined;
  const fallback: HandlerFn =
    sandboxed ??
    (() => {
      // No sandboxed read_file (a bare dispatcher, or tools disabled): serving
      // spills alone is still better than not serving them.
      throw new Error("read_file: no workspace filesystem is available");
    });

  d.handlers["read_file"] = (signal, args) => {
    const req = decodeArgs<{ path?: string; offset?: number; limit?: number }>(args);
    if (req === null) {
      throw new Error("read_file: json: cannot unmarshal value into Go value of type struct");
    }
    if (!(req.path ?? "").startsWith(SpillPathPrefix)) {
      return fallback(signal, args);
    }
    return readSpill(store, req.path ?? "", req.offset ?? 0, req.limit ?? 0);
  };
  d.backends["read_file"] = "builtin";
}

/**
 * readSpill returns a stored file, whole or as a window. The shapes match
 * file_fetch's exactly — a bare string for a whole read, a FileSlice for a
 * window — so the two tools cannot disagree about what a spill read looks like
 * while both exist.
 */
function readSpill(store: Store, path: string, offset: number, limit: number): string {
  if (offset <= 0 && limit <= 0) {
    const [content, found] = store.fileFetch(path);
    if (!found) {
      throw MissingStorePathError(store, path);
    }
    return content;
  }
  const [slice, found] = store.fileFetchRange(path, offset, limit);
  if (!found) {
    throw MissingStorePathError(store, path);
  }
  return JSON.stringify(slice);
}

