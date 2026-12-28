// The agent's loop runtimes as store rows (adr/agent-db-consolidation.md §2).
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern).
import { ErrNoRows, Store } from "./db.js";
import { nowText } from "./time.js";
import { patchClass } from "../util/patch.js";

// Loop provenance: where a blob came from. "stock" is the daemon's bundled
// runtime ("daemon build" provenance); an operator adopts a blob through the
// Builder; "agent" marks a loop the agent authored (the §2 authoring rule,
// arriving with the JS toolchain); "import" is a copy that arrived with an
// imported database.
export const LoopSourceStock = "stock";
export const LoopSourceOperator = "operator";
export const LoopSourceAgent = "agent";
export const LoopSourceImport = "import";

// Loop adoption states (§2): a new or adopted loop runs under probation
// first; a passed probation promotes it, a failed one rolls the agent back.
export const LoopStatusProbation = "probation";
export const LoopStatusActive = "active";

// LoopBlob is one loop runtime row. Property names are the store column
// names; the wire shape is built by the handlers.
export interface LoopBlob {
  sha256: string;
  size: number;
  format: string;
  host_abi: number;
  capabilities: string;
  source: string;
  author: string;
  origin_hash: string;
  toolchain: string;
  created_at: string;
  blob: Uint8Array;
}

// LoopCurrent is the agent's loop pointer: which blob runs, whether it is on
// probation, and where a failed probation rolls back to (the stock blob is
// the rollback floor for an agent that had none).
export interface LoopCurrent {
  sha256: string;
  status: string;
  rollback_to: string;
  updated_at: string;
}

declare module "./db.js" {
  interface Store {
    // loopBlobPut writes one loop blob row; a same-hash write is an update
    // of the metadata (the blob is content-addressed, so the bytes match).
    loopBlobPut(b: LoopBlob): void;
    // loopBlobGet returns one blob row by hash.
    loopBlobGet(sha256: string): [LoopBlob, boolean];
    // loopBlobList returns every loop blob, oldest first.
    loopBlobList(): LoopBlob[] | null;
    // loopBlobCount reports how many loop blobs the store holds.
    loopBlobCount(): number;
    // loopCurrentGet returns the agent's loop pointer, or null when none is
    // set (a fresh store before the stock provision).
    loopCurrentGet(): LoopCurrent | null;
    // loopCurrentSet writes the loop pointer: which blob, adoption status,
    // and the rollback target.
    loopCurrentSet(sha256: string, status: string, rollbackTo: string): void;
  }
}

// loopBlobPut writes one loop blob row.
patchClass(() => Store, "loopBlobPut", function (this: Store, b: LoopBlob): void {
  this.db.exec(
    `INSERT INTO loop_blobs (sha256, size, format, host_abi, capabilities, source, author, origin_hash, toolchain, created_at, blob)
	 VALUES (?,?,?,?,?,?,?,?,?,?,?)
	 ON CONFLICT(sha256) DO UPDATE SET
	   size=excluded.size, format=excluded.format, host_abi=excluded.host_abi,
	   capabilities=excluded.capabilities, source=excluded.source, author=excluded.author,
	   origin_hash=excluded.origin_hash, toolchain=excluded.toolchain, blob=excluded.blob`,
    b.sha256,
    b.size,
    b.format,
    b.host_abi,
    b.capabilities,
    b.source,
    b.author,
    b.origin_hash,
    b.toolchain,
    b.created_at !== "" ? b.created_at : nowText(),
    b.blob,
  );
});

// loopBlobGet returns one blob row by hash.
patchClass(() => Store, "loopBlobGet", function (this: Store, sha256: string): [LoopBlob, boolean] {
  let b: LoopBlob;
  try {
    b = scanLoopBlob(this.db.queryRow(`SELECT ` + loopBlobColumns + ` FROM loop_blobs WHERE sha256 = ?`, sha256));
  } catch (e) {
    if (e === ErrNoRows) {
      return [zeroLoopBlob(), false];
    }
    throw e;
  }
  return [b, true];
});

// loopBlobList returns every loop blob, oldest first.
patchClass(() => Store, "loopBlobList", function (this: Store): LoopBlob[] | null {
  const rows = this.db.query(`SELECT ` + loopBlobColumns + ` FROM loop_blobs ORDER BY created_at, sha256`);
  let out: LoopBlob[] | null = null;
  while (rows.next()) {
    (out ??= []).push(scanLoopBlob(rows));
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return out;
});

// loopBlobCount reports how many loop blobs the store holds.
patchClass(() => Store, "loopBlobCount", function (this: Store): number {
  const [n] = this.db.queryRow(`SELECT count(*) FROM loop_blobs`).scan() as [number];
  return n;
});

// loopCurrentGet returns the agent's loop pointer, or null when none is set.
patchClass(() => Store, "loopCurrentGet", function (this: Store): LoopCurrent | null {
  try {
    const [sha256, status, rollbackTo, updatedAt] = this.db
      .queryRow(`SELECT sha256, status, rollback_to, updated_at FROM loop_current WHERE id = 1`)
      .scan() as [string, string, string, string];
    return { sha256, status, rollback_to: rollbackTo, updated_at: updatedAt };
  } catch (e) {
    if (e === ErrNoRows) {
      return null;
    }
    throw e;
  }
});

// loopCurrentSet writes the loop pointer.
patchClass(() => Store, "loopCurrentSet", function (this: Store, sha256: string, status: string, rollbackTo: string): void {
  this.db.exec(
    `INSERT INTO loop_current (id, sha256, status, rollback_to, updated_at)
	 VALUES (1, ?, ?, ?, ?)
	 ON CONFLICT(id) DO UPDATE SET
	   sha256=excluded.sha256, status=excluded.status,
	   rollback_to=excluded.rollback_to, updated_at=excluded.updated_at`,
    sha256,
    status,
    rollbackTo,
    nowText(),
  );
});

const loopBlobColumns = `sha256, size, format, host_abi, capabilities, source, author, origin_hash, toolchain, created_at, blob`;

function zeroLoopBlob(): LoopBlob {
  return {
    sha256: "",
    size: 0,
    format: "",
    host_abi: 0,
    capabilities: "[]",
    source: "",
    author: "",
    origin_hash: "",
    toolchain: "",
    created_at: "",
    blob: new Uint8Array(0),
  };
}

function scanLoopBlob(row: { scan(): unknown[] }): LoopBlob {
  const [sha256, size, format, hostAbi, capabilities, source, author, originHash, toolchain, createdAt, blob] =
    row.scan() as [string, number, string, number, string, string, string, string, string, string, Uint8Array];
  return {
    sha256,
    size,
    format,
    host_abi: hostAbi,
    capabilities,
    source,
    author,
    origin_hash: originHash,
    toolchain,
    created_at: createdAt,
    blob,
  };
}
