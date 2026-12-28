// The JS sources loops are authored from, as store rows
// (adr/agent-db-consolidation.md §2). The Store methods hang on the class
// from db.ts by interface merging and prototype assignment.
import { ErrNoRows, Store } from "./db.js";
import { nowText } from "./time.js";
import { patchClass } from "../util/patch.js";

// LoopSource is one authored loop source: its content address, the JS text,
// the capabilities it declares, and the toolchain that last built it.
export interface LoopSource {
  sha256: string;
  source: string;
  capabilities: string;
  toolchain: string;
  created_at: string;
}

declare module "./db.js" {
  interface Store {
    // loopSourcePut writes one source row, keyed by its content address.
    loopSourcePut(s: LoopSource): void;
    // loopSourceGet returns one source row by hash.
    loopSourceGet(sha256: string): [LoopSource, boolean];
  }
}

// loopSourcePut writes one source row.
patchClass(() => Store, "loopSourcePut", function (this: Store, s: LoopSource): void {
  this.db.exec(
    `INSERT INTO loop_sources (sha256, source, capabilities, toolchain, created_at)
	 VALUES (?,?,?,?,?)
	 ON CONFLICT(sha256) DO UPDATE SET
	   source=excluded.source, capabilities=excluded.capabilities,
	   toolchain=excluded.toolchain`,
    s.sha256,
    s.source,
    s.capabilities,
    s.toolchain,
    s.created_at !== "" ? s.created_at : nowText(),
  );
});

// loopSourceGet returns one source row by hash.
patchClass(() => Store, "loopSourceGet", function (this: Store, sha256: string): [LoopSource, boolean] {
  try {
    const [hash, source, capabilities, toolchain, createdAt] = this.db
      .queryRow(`SELECT sha256, source, capabilities, toolchain, created_at FROM loop_sources WHERE sha256 = ?`, sha256)
      .scan() as [string, string, string, string, string];
    return [{ sha256: hash, source, capabilities, toolchain, created_at: createdAt }, true];
  } catch (e) {
    if (e === ErrNoRows) {
      return [
        { sha256: "", source: "", capabilities: "[]", toolchain: "", created_at: "" },
        false,
      ];
    }
    throw e;
  }
});
