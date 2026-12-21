import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { log } from "../util/logger.js";
import { MissingStorePathError } from "../agent/register_memory.js";
import { SpillPathPrefix } from "../agent/spill.js";
import type { Dispatcher } from "../agent/dispatcher.js";
import type { Store } from "../memory/db.js";

// SpillRetentionMs is how long a spilled tool output is kept before the sweep
// removes it. Spills are session debris — useful while the session that
// produced them is running and for a while after, for `nine trace` to resolve a
// journal reference, but not forever. (Go: SpillRetention = 7 * 24 * time.Hour;
// durations are milliseconds in this port.)
export const SpillRetentionMs = 7 * 24 * 3_600_000;
export { SpillRetentionMs as SpillRetention };

// spillSweepIntervalMs is how often the daemon runs the retention sweep.
const spillSweepIntervalMs = 3_600_000; // time.Hour

// registerLargeOutput wires the dispatcher's two large-output paths to the
// memory store (adr/tool-output-spill.md):
//
//   - the spill sink, which writes an over-cap tool result to the file store
//     under spill/<agentID>/ and hands the model back a path;
//   - the ref resolver, which reads a stored path back into the arguments of a
//     tool that declared an x-nine-ref parameter.
//
// Together they let a large payload move from one tool to another entirely
// inside the daemon: the model routes it by handle and never spends context on
// the bytes.
export function registerLargeOutput(d: Dispatcher, store: Store | null, agentID: string, workspaceRoot: string): void {
  if (store === null) {
    return;
  }

  d.setSpill((_signal, toolName, output) => {
    const p = spillPath(agentID, toolName);
    try {
      store.fileStore(p, output);
    } catch (err) {
      throw new Error(`storing spilled output: ${(err as Error).message}`, { cause: err });
    }
    return p;
  });

  d.setRefResolver(async (_signal, p) => {
    let content: string;
    let found: boolean;
    try {
      [content, found] = store.fileFetch(p);
    } catch (err) {
      throw err;
    }
    if (found) {
      return content;
    }
    // A ref names a payload, and a payload can sit in either namespace: a
    // spill in the store, or a workspace file the agent produced earlier.
    // Resolving only the store would mean "copy this file" worked for a
    // truncated tool result and failed for an ordinary one.
    try {
      return await readWorkspaceFile(workspaceRoot, p);
    } catch (werr) {
      // Same wording the file tools use for an unreadable path, so a model
      // learns one lesson about the two namespaces rather than two.
      throw MissingStorePathError(store, p);
    }
  });
}

// spillPath builds the file-store path for one spilled result:
// spill/<agentID>/<tool>-<random>.txt. The random suffix (rather than a
// counter) keeps paths unique across the parallel tool calls in a single turn
// without the sink needing shared state, and keeps them short enough that a
// model can copy one back accurately.
export function spillPath(agentID: string, toolName: string): string {
  // A read failure only costs uniqueness, not correctness — the store would
  // overwrite an identical path — so a zero suffix is an acceptable fallback.
  const b = randomBytes(4);
  return path.posix.join(
    SpillPathPrefix.replace(/\/$/, ""),
    sanitizePathSegment(agentID),
    `${sanitizePathSegment(toolName)}-${b.toString("hex")}.txt`,
  );
}

// sanitizePathSegment keeps a path segment to characters that read cleanly in a
// tool result and cannot introduce a directory boundary.
export function sanitizePathSegment(s: string): string {
  if (s === "") {
    return "unknown";
  }
  let b = "";
  for (const r of s) {
    const c = r.codePointAt(0)!;
    if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || r === "-" || r === "_") {
      b += r;
    } else {
      b += "-";
    }
  }
  return b;
}

// sweepSpills deletes spilled outputs older than the retention. Errors are
// logged, not returned: retention is housekeeping and must never take the
// daemon down.
// Exported for the tests, the way Go exposes it through export_test.go.
export function sweepSpills(store: Store): void {
  let n: number;
  try {
    n = store.fileDeleteOlderThan(SpillPathPrefix, SpillRetentionMs);
  } catch (err) {
    log.warn("spill sweep failed", "err", err);
    return;
  }
  if (n > 0) {
    log.info("swept expired tool-output spills", "deleted", n);
  }
}

// sweepToolState reclaims expired durable-state rows (the dormant tool_state
// table; the toolvm is removed, adr/modular_nine.md 9.10).
//
// It rides on the spill sweeper's tick rather than getting a goroutine of its
// own: both are periodic housekeeping over the same store on the same cadence,
// and a second ticker would buy nothing.
//
// Expiry is applied on read as well, so a `ttl` is honoured between sweeps and
// this is purely about reclaiming the space. Doing it the other way round —
// reclaiming on read — would let a tool keep a value alive forever by never
// looking at it, which is the opposite of what a ttl is for.
// Exported for the tests, the way Go exposes it through export_test.go.
export function sweepToolState(store: Store): void {
  let n: number;
  try {
    n = store.toolStateExpire();
  } catch (err) {
    log.warn("tool state sweep failed", "err", err);
    return;
  }
  if (n > 0) {
    log.info("swept expired tool state", "deleted", n);
  }
}

// RunSpillSweeper sweeps expired tool-output spills and expired durable tool
// state, once at startup and then on every tick until the signal aborts.
// Production-only housekeeping: the eval harness builds its store per case and
// throws it away, so it never starts one.
export async function runSpillSweeper(signal: AbortSignal | undefined, store: Store | null): Promise<void> {
  if (store === null) {
    return;
  }
  const sweep = () => {
    sweepSpills(store);
    sweepToolState(store);
  };
  sweep();
  const timer = setInterval(sweep, spillSweepIntervalMs);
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

// readWorkspaceFile reads a workspace-relative (or /work/...) path from the
// operator's directory, for a ref that names a file rather than a spill.
//
// The path is resolved against the root and then checked to be under it: a ref
// argument is model-supplied text, and this reads with the daemon's own
// authority rather than through the sandbox's pre-open.
export async function readWorkspaceFile(root: string, p: string): Promise<string> {
  if (root === "") {
    throw new Error("no workspace configured");
  }
  let rel = p.startsWith("/work/") ? p.slice("/work/".length) : p;
  if (rel === "/work") {
    throw new Error("not a file");
  }
  const full = path.join(root, rel);
  const cleanRoot = path.resolve(root);
  const cleanFull = path.resolve(full);
  if (cleanFull !== cleanRoot && !cleanFull.startsWith(cleanRoot + path.sep)) {
    throw new Error(`${p} is outside the workspace`);
  }
  const body = await fs.readFile(cleanFull); // checked to be inside the workspace root
  return body.toString("utf8");
}
