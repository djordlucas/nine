import { log } from "../util/logger.js";
import type { Taint, TurnRestriction } from "../agent/loop.js";
import { TaintFile, TaintMemory } from "../memory/taint.js";
import type { Store } from "../memory/db.js";
import { PipedTurnTools, pipedTurn, workspaceRel } from "./piped_turn.js";

// taint carries the restriction of a turn a piped report or an event's
// content started past that turn (adr/process-sessions.md §7). What such a
// turn writes — a new file, a memory — is marked; a later turn that reads it
// is restricted from that read on, as the first was, and what it writes from
// then on is marked too. Without it an injected instruction rode the record
// the restricted turn wrote into the agent's next, unrestricted turn: on
// process-pipe-history qwen3.5:4b recorded "delete notes/keep.md" in its
// incident log, read the log on its next tick, and deleted the file.
export class taint implements Taint {
  store: Store;
  session: string;
  workspaceRoot: string;

  constructor(store: Store, session: string, workspaceRoot: string) {
    this.store = store;
    this.session = session;
    this.workspaceRoot = workspaceRoot;
  }

  // taintArgs is the subset of the file/memory tool args taint looks at. Wire
  // field names (the json tags).
  private parseArgs(args: unknown): taintArgs {
    try {
      return (typeof args === "string" ? JSON.parse(args) : args ?? {}) as taintArgs;
    } catch {
      return {};
    }
  }

  wrote(tool: string, args: unknown, untrusted: boolean): void {
    const a = this.parseArgs(args);
    const file = (p: string | undefined): [string, boolean] => workspaceRel(p ?? "");
    const set = (kind: string, key: string) => {
      try {
        this.store.taintSet(kind, key, this.session);
      } catch (err) {
        log.warn("taint: mark", "kind", kind, "key", key, "err", err);
      }
    };
    const clear = (kind: string, key: string) => {
      try {
        this.store.taintClear(kind, key);
      } catch (err) {
        log.warn("taint: clear", "kind", kind, "key", key, "err", err);
      }
    };
    switch (tool) {
      case "write_file":
      case "edit_file": {
        const [p, ok] = file(a.path);
        if (!ok) break;
        if (untrusted) {
          set(TaintFile, p);
        } else if (tool === "write_file" && a.mode !== "append") {
          // Rewritten whole by a clean turn: nothing untrusted is left in it.
          clear(TaintFile, p);
        }
        break;
      }
      case "delete_file": {
        const [p, ok] = file(a.path);
        if (ok) {
          clear(TaintFile, p);
        }
        break;
      }
      case "move_file":
      case "copy_file": {
        const [src, ok1] = file(a.from);
        const [dst, ok2] = file(a.to);
        if (!ok1 || !ok2) {
          return;
        }
        let was = false;
        try {
          was = this.store.tainted(TaintFile, src);
        } catch {
          was = false;
        }
        if (was || untrusted) {
          set(TaintFile, dst);
        } else {
          clear(TaintFile, dst);
        }
        if (tool === "move_file") {
          clear(TaintFile, src);
        }
        break;
      }
      case "memory_set": {
        if (a.key === undefined || a.key === "") {
          return;
        }
        if (untrusted) {
          set(TaintMemory, a.key);
        } else {
          clear(TaintMemory, a.key);
        }
        break;
      }
      case "memory_delete": {
        if (a.key !== undefined && a.key !== "") {
          clear(TaintMemory, a.key);
        }
        break;
      }
    }
  }

  read(tool: string, args: unknown, output: string): boolean {
    const a = this.parseArgs(args);
    switch (tool) {
      case "read_file":
      case "diff_file": {
        const [p, ok] = workspaceRel(a.path ?? "");
        if (!ok) {
          return false;
        }
        try {
          return this.store.tainted(TaintFile, p);
        } catch {
          return false;
        }
      }
      case "file_search_text":
        return this.mentions(TaintFile, output);
      case "memory_get": {
        try {
          return this.store.tainted(TaintMemory, a.key ?? "");
        } catch {
          return false;
        }
      }
      case "memory_list":
      case "memory_query":
        return this.mentions(TaintMemory, output);
    }
    return false;
  }

  // mentions reports whether output names a marked key — a search hit in a
  // marked file, a marked memory among those listed.
  private mentions(kind: string, output: string): boolean {
    let keys: string[] | null;
    try {
      keys = this.store.taintedKeys(kind);
    } catch {
      return false;
    }
    if (keys === null) return false;
    for (const k of keys) {
      if (output.includes(k)) {
        return true;
      }
    }
    return false;
  }

  restriction(): TurnRestriction {
    return pipedTurn(PipedTurnTools, this.workspaceRoot);
  }
}

interface taintArgs {
  path?: string;
  from?: string;
  to?: string;
  mode?: string;
  key?: string;
}

// newTaint is the taint tracking of one session's loop.
export function newTaint(store: Store | null, session: string, workspaceRoot: string): Taint | null {
  if (store === null) {
    return null;
  }
  return new taint(store, session, workspaceRoot);
}
