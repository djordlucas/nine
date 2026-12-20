// Port of internal/agent/register_memory.go.

import type * as llm from "../llm/index.js";
import { schema } from "../plugin/contract.js";
import type { Embedder } from "../embed/embedder.js";
import type { Store } from "../memory/db.js";
import { DocsNamespace, MemoriesNamespace } from "../memory/vectors.js";
import { SpillPathPrefix } from "./spill.js";
import type { Dispatcher } from "./dispatcher.js";
import { decodeArgs, errMsg, noSearchHitsMessage, searchHintLimit, workspaceSearchOutput } from "./workspace.js";

export const memoryToolDefs: llm.ToolDef[] = [
  {
    name: "memory_get",
    displayName: "Memory Get",
    description: "Retrieve a value from the key-value store by key.",
    input_schema: schema(`{"type":"object","required":["key"],"properties":{"key":{"type":"string"}}}`),
  },
  {
    name: "memory_set",
    displayName: "Memory Set",
    description: "Store a value in the key-value store.",
    input_schema: schema(`{"type":"object","required":["key","value"],"properties":{"key":{"type":"string"},"value":{"type":"string"}}}`),
  },
  {
    name: "memory_delete",
    displayName: "Memory Delete",
    description: "Delete a key from the key-value store.",
    input_schema: schema(`{"type":"object","required":["key"],"properties":{"key":{"type":"string"}}}`),
  },
  {
    name: "memory_list",
    displayName: "Memory List",
    description: "List keys in the key-value store, optionally filtered by prefix.",
    input_schema: schema(`{"type":"object","properties":{"prefix":{"type":"string"}}}`),
  },
  {
    name: "file_search_text",
    displayName: "File Search",
    description:
      "Full-text search over stored file content. Pass path to search inside one file (or one directory prefix) — the way to find the relevant region of a large spilled tool output.",
    input_schema: schema(
      `{"type":"object","required":["query"],"properties":{"query":{"type":"string"},"path":{"type":"string","description":"Restrict the search to paths starting with this prefix; omit to search all files."},"limit":{"type":"integer"}}}`,
    ),
  },
  {
    name: "memory_embed",
    displayName: "Embed Text",
    description: "Embed text and store the resulting vector in the memory store under a namespace and key.",
    input_schema: schema(
      `{"type":"object","required":["id","namespace","key","text"],"properties":{"id":{"type":"string"},"namespace":{"type":"string"},"key":{"type":"string"},"text":{"type":"string"}}}`,
    ),
  },
  {
    name: "memory_query",
    displayName: "Memory Query",
    description: "Embed a query and return the most semantically similar stored items from a namespace.",
    input_schema: schema(
      `{"type":"object","required":["namespace","query"],"properties":{"namespace":{"type":"string"},"query":{"type":"string"},"top_k":{"type":"integer","description":"Number of results (default 5)"}}}`,
    ),
  },
];

/**
 * RegisterMemoryTools registers KV, file, and (when embedder is non-null)
 * vector/semantic tools into d. protectedPrefixes lists KV key prefixes that
 * memory_delete will refuse to touch.
 *
 * When indexMemories is true and an embedder is present, every memory_set is
 * mirrored into the shared MemoriesNamespace vector pool (embedding of
 * the value, keyed by the KV key) and memory_delete removes the mirror, so the
 * context builder can pull-surface memories relevant to a later turn. Indexing
 * is best-effort: an embed/store failure never fails the underlying KV write
 * (graceful degradation, embedder contract R-EMB.5).
 */
export function registerMemoryTools(
  d: Dispatcher,
  store: Store,
  embedder: Embedder | null,
  protectedPrefixes: string[],
  indexMemories: boolean,
): void {
  if (embedder !== null) {
    d.handlers["memory_embed"] = async (_signal, args) => {
      const req = decodeArgs<{ id: string; namespace: string; key: string; text: string }>(args);
      if (req === null) {
        throw new Error("memory_embed: json: cannot unmarshal value into Go value of type struct");
      }
      let vec: number[];
      try {
        vec = await embedder.embed(undefined, req.text);
      } catch (err) {
        throw new Error(`embed: ${errMsg(err)}`, { cause: err });
      }
      try {
        store.vectorStore(req.id, req.namespace, req.key, vec);
      } catch (err) {
        throw new Error(`vector store: ${errMsg(err)}`, { cause: err });
      }
      return `stored ${vec.length}-dim vector for ${req.namespace}/${req.key}`;
    };

    d.handlers["memory_query"] = async (_signal, args) => {
      const req = decodeArgs<{ namespace: string; query: string; top_k?: number }>(args);
      if (req === null) {
        throw new Error("memory_query: json: cannot unmarshal value into Go value of type struct");
      }
      let topK = req.top_k ?? 0;
      if (topK <= 0) {
        topK = 5;
      }
      let vec: number[];
      try {
        vec = await embedder.embed(undefined, req.query);
      } catch (err) {
        throw new Error(`embed: ${errMsg(err)}`, { cause: err });
      }
      let results;
      try {
        results = store.vectorQuery(req.namespace, vec, topK);
      } catch (err) {
        throw new Error(`vector query: ${errMsg(err)}`, { cause: err });
      }
      return JSON.stringify({ results });
    };
  }

  d.handlers["memory_get"] = (_signal, args) => {
    const req = decodeArgs<{ key: string }>(args);
    if (req === null) {
      throw new Error("memory_get: json: cannot unmarshal value into Go value of type struct");
    }
    const [val, found] = store.get(req.key ?? "");
    if (!found) {
      throw new Error(`key not found: ${req.key ?? ""}`);
    }
    return val;
  };

  d.handlers["memory_set"] = async (_signal, args) => {
    const req = decodeArgs<{ key: string; value: string }>(args);
    if (req === null) {
      throw new Error("memory_set: json: cannot unmarshal value into Go value of type struct");
    }
    store.set(req.key ?? "", req.value ?? "");
    // Mirror the memory into the shared vector pool so later turns can
    // pull-surface it by relevance. Best-effort: a failure here must not
    // fail the KV write the agent asked for.
    if (indexMemories && embedder !== null) {
      try {
        const vec = await embedder.embed(undefined, req.value ?? "");
        if (vec.length > 0) {
          try {
            store.vectorStore("memories:" + (req.key ?? ""), MemoriesNamespace, req.key ?? "", vec);
          } catch {
            //nolint:errcheck
          }
        }
      } catch {
        //nolint:errcheck
      }
    }
    return "ok";
  };

  d.handlers["memory_delete"] = async (_signal, args) => {
    const req = decodeArgs<{ key: string }>(args);
    if (req === null) {
      throw new Error("memory_delete: json: cannot unmarshal value into Go value of type struct");
    }
    const key = req.key ?? "";
    for (const pfx of protectedPrefixes) {
      if (key.startsWith(pfx)) {
        throw new Error(`key ${JSON.stringify(key)} is protected and cannot be deleted; use memory_set to update it`);
      }
    }
    store.delete(key);
    // Keep the vector pool in sync with the KV store. Best-effort.
    if (indexMemories && embedder !== null) {
      try {
        store.vectorDelete("memories:" + key);
      } catch {
        //nolint:errcheck
      }
    }
    return "ok";
  };

  d.handlers["memory_list"] = (_signal, args) => {
    const req = decodeArgs<{ prefix?: string }>(args);
    if (req === null) {
      throw new Error("memory_list: json: cannot unmarshal value into Go value of type struct");
    }
    return store.kvListString(req.prefix ?? "");
  };

  d.handlers["file_search_text"] = async (signal, args) => {
    const req = decodeArgs<{ query: string; path?: string; limit?: number }>(args);
    if (req === null) {
      throw new Error("file_search_text: json: cannot unmarshal value into Go value of type struct");
    }
    const query = req.query ?? "";
    const path = req.path ?? "";
    const limit = req.limit ?? 0;
    const results = store.fileSearchTextScoped(query, path, limit);
    // The workspace is the other place text lives. Searching only the store
    // is what made a file written with write_file invisible to the tool that
    // exists to find it.
    if (d.workspace !== null && !path.startsWith(SpillPathPrefix)) {
      try {
        const [hits, skipped, scanned] = await d.workspace.search(signal, query, path, limit);
        return workspaceSearchOutput(store, query, path, results, hits, skipped, scanned);
      } catch {
        // werr != nil: fall through to the store-only answer.
      }
    }
    // A bare "null" for no hits teaches the model nothing, and a live model
    // answered it by inventing a value. Say why there were none — and if the
    // path filter matched nothing at all, say so explicitly, since the usual
    // cause is a workspace path used where a store path belongs.
    if ((results ?? []).length === 0) {
      return noSearchHitsMessage(store, query, path);
    }
    return JSON.stringify(results);
  };
}

/**
 * MissingStorePathError reports a path absent from the memory file store, with
 * the namespace explanation missingStorePath builds. Exported so the ref
 * resolver (internal/runtime) reports an unresolvable x-nine-ref argument the
 * same way the file tools report an unreadable path — one wording, one lesson.
 */
export function MissingStorePathError(store: Store, path: string): Error {
  return new Error(missingStorePath(store, path));
}

/**
 * missingStorePath explains a path that is not in the memory file store,
 * naming the namespace and — when the path looks like a workspace filesystem
 * path — saying so outright. A live model retrieved a spill by passing its
 * original /work/... path here and, given a bare "not found", invented an
 * answer instead of correcting itself.
 */
function missingStorePath(store: Store, path: string): string {
  let msg = `no file stored at ${JSON.stringify(path)} in the memory file store`;
  if (path.startsWith("/") || path.startsWith("./")) {
    msg +=
      ". That looks like a workspace filesystem path; this tool reads the" +
      " MEMORY FILE STORE, whose paths have no leading slash (for example a" +
      " spill/... path named in a truncation notice). Use read_file for a" +
      " workspace file";
  }
  let stored: string[] | null = null;
  try {
    stored = store.fileList("");
  } catch {
    stored = null;
  }
  if (stored !== null && stored.length > 0) {
    const shown = stored.length > searchHintLimit ? stored.slice(0, searchHintLimit) : stored;
    msg += ". Stored paths available now: " + shown.join(", ");
  }
  return msg;
}

