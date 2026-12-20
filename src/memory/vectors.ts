// Ported from internal/memory/vectors.go.
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern). better-sqlite3 is
// synchronous, so these are synchronous and throw on error where Go returns
// error.
//
// Go's []float32 ports to ArrayLike<number> at the method boundary (callers
// pass number[] from embedding JSON). Each vector is rounded to float32 once on
// entry via Float32Array.from, exactly as Go's []float32 conversion rounds at
// the call boundary, which keeps the packed BLOB and the similarity arithmetic
// bit-identical.
import { Store } from "./db.js";
import { nowText } from "./time.js";
import { patchClass } from "../util/patch.js";

// MemoriesNamespace is the shared vector namespace that agent key-value
// memories are mirrored into (one vector per KV key, embedding of the value).
// The context builder queries it to pull-surface memories relevant to the
// current turn. It is a single shared pool — memories are not isolated per
// agent — so any session can surface any recorded memory.
export const MemoriesNamespace = "memories";

// DocsNamespace is the vector namespace holding one vector per section of the
// documentation and specification embedded in the binary. Keys are docindex
// addresses ("docs/skills.md#tools") and the vectors are a pure index: section
// text is never copied into the store, it is sliced back out of the embedded FS
// on read, so the docs Nine cites are always the ones its own version ships.
// The seeder (runtime.SeedDocs) writes it; doc_search ranks against it.
export const DocsNamespace = "docs";

// encodeVector packs a float32 slice into a BLOB, little-endian, 4 bytes per
// component. The fixed stride means the dimensionality is derivable from
// len(blob)/4, which decodeVector uses to catch a truncated row rather than
// trusting the dim column.
//
// DataView.setFloat32(…, true) writes the IEEE-754 float32 bit pattern
// little-endian — the same bytes as binary.LittleEndian.PutUint32(b,
// math.Float32bits(f)).
function encodeVector(v: Float32Array): Uint8Array {
  const b = new Uint8Array(4 * v.length);
  const view = new DataView(b.buffer);
  for (let i = 0; i < v.length; i++) {
    view.setFloat32(4 * i, v[i]!, true);
  }
  return b;
}

// decodeVector unpacks a BLOB into dst, reusing dst's backing array when it is
// large enough. The reuse is the point: VectorQuery decodes every candidate in
// a namespace, and a fresh allocation per row would dominate the scan. A
// Float32Array subarray shares its buffer, so dst.subarray(0, n) is the same
// allocation win as Go's dst = dst[:n] on a reused backing array. On error it
// returns null, like Go's (nil, err).
function decodeVector(b: Uint8Array, dst: Float32Array | null): [Float32Array | null, Error | null] {
  if (b.length % 4 !== 0) {
    return [null, new Error(`vector blob length ${b.length} is not a multiple of 4`)];
  }
  const n = b.length / 4;
  const out = dst !== null && dst.length >= n ? dst.subarray(0, n) : new Float32Array(n);
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let i = 0; i < n; i++) {
    out[i] = view.getFloat32(4 * i, true);
  }
  return [out, null];
}

// norm returns the Euclidean length of v, accumulated in float64.
function norm(v: Float32Array): number {
  let n = 0;
  for (let i = 0; i < v.length; i++) {
    const f = v[i]!;
    n += f * f;
  }
  return Math.sqrt(n);
}

// cosine returns the cosine similarity of a and b, given a's precomputed norm.
// The accumulators are float64 even though the data is float32, which keeps the
// ordering of near-ties stable. The clamp stops floating-point slop from
// surfacing a 1.0000001 in model-visible output. Math.fround is Go's float32(x)
// conversion, so the returned score is the float32 value Go returns.
function cosine(a: Float32Array, an: number, b: Float32Array): number {
  let dot = 0;
  let bn = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    bn += y * y;
  }
  if (bn === 0) {
    // A zero vector has no direction, so similarity is undefined. Report 0
    // rather than NaN: it sorts sanely and marshals to JSON.
    return 0;
  }
  return Math.fround(Math.max(-1, Math.min(1, dot / (an * Math.sqrt(bn)))));
}

// ranker keeps the K highest-scoring results in a descending sorted slice.
// container/heap would be asymptotically tidier, but K is 5–10 in practice: a
// linear insert has no interface dispatch, stays in cache, and — for the common
// case of a candidate that does not make the cut — costs exactly one comparison
// against the current worst. It also yields results already sorted, which a
// heap does not.
class ranker {
  best: VectorResult[] | null = null;

  constructor(readonly k: number) {}

  add(r: VectorResult): void {
    const best = this.best ?? [];
    if (best.length === this.k && r.score <= best[best.length - 1]!.score) {
      return;
    }
    // sort.Search(len(best), i => best[i].score < r.score): the first index
    // whose score is below r's — the insertion point in a descending slice.
    let lo = 0;
    let hi = best.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (best[mid]!.score < r.score) hi = mid;
      else lo = mid + 1;
    }
    const i = lo;
    if (best.length < this.k) {
      best.push({ key: "", score: 0 });
    }
    best.copyWithin(i + 1, i); // Go: copy(t.best[i+1:], t.best[i:])
    best[i] = r;
    this.best = best;
  }

  results(): VectorResult[] {
    if (this.best === null) {
      return []; // Go: []VectorResult{} — an empty, non-nil slice
    }
    return this.best;
  }
}

// VectorResult is one result from a nearest-neighbour query. Wire type: the
// json tag names. score is a Go float32, held as a Math.fround-ed number.
export interface VectorResult {
  key: string;
  score: number;
}

declare module "./db.js" {
  interface Store {
    // VectorStore saves or replaces a vector in the given namespace under id/key.
    vectorStore(id: string, namespace: string, key: string, vector: ArrayLike<number>): void;
    // VectorDelete removes the vector with the given id, if present.
    vectorDelete(id: string): void;
    // VectorDeleteNamespace removes every vector in namespace, returning how
    // many were deleted.
    vectorDeleteNamespace(namespace: string): number;
    // VectorQuery returns the topK most similar vectors in namespace, ranked by
    // cosine similarity. Only vectors of matching dimensionality are considered.
    vectorQuery(namespace: string, vector: ArrayLike<number>, topK: number): VectorResult[];
    // VectorCount returns the number of vectors stored in namespace.
    vectorCount(namespace: string): number;
  }
}

// VectorStore saves or replaces a vector in the given namespace under id/key.
patchClass(() => Store, "vectorStore", function (this: Store, id: string, namespace: string, key: string, vector: ArrayLike<number>): void {
  const v = Float32Array.from(vector); // float32 rounding, as Go's []float32 parameter
  if (v.length === 0) {
    throw new Error("vector must not be empty");
  }
  this.db.exec(
    `INSERT INTO vectors(id, namespace, key, embedding, dim, stored_at)
		 VALUES(?,?,?,?,?,?)
		 ON CONFLICT(id) DO UPDATE SET
		   namespace=excluded.namespace, key=excluded.key,
		   embedding=excluded.embedding, dim=excluded.dim,
		   stored_at=excluded.stored_at`,
    id,
    namespace,
    key,
    encodeVector(v),
    v.length,
    nowText(),
  );
});

// VectorDelete removes the vector with the given id, if present.
patchClass(() => Store, "vectorDelete", function (this: Store, id: string): void {
  this.db.exec(`DELETE FROM vectors WHERE id = ?`, id);
});

// VectorDeleteNamespace removes every vector in namespace, returning how many
// were deleted. It backs wholesale reindexing of a derived namespace — one
// whose contents are a pure function of some other source of truth (the docs
// embedded in the binary), where rebuilding is cheaper and less error-prone
// than diffing against what is already stored.
patchClass(() => Store, "vectorDeleteNamespace", function (this: Store, namespace: string): number {
  const res = this.db.exec(`DELETE FROM vectors WHERE namespace = ?`, namespace);
  return res.rowsAffected();
});

// VectorQuery returns the topK most similar vectors in namespace, ranked by
// cosine similarity. Only vectors of matching dimensionality are considered.
//
// The similarity is computed here rather than in SQL. That is not a regression:
// the index on (namespace, dim) is a plain btree, never an ANN index, so
// ranking has always been a filtered sequential scan — the arithmetic has
// simply moved to this side of the driver boundary, where it costs one blob
// decode per candidate and no round trip.
patchClass(() => Store, "vectorQuery", function (this: Store, namespace: string, vector: ArrayLike<number>, topK: number): VectorResult[] {
  if (topK <= 0) {
    topK = 5;
  }
  const qv = Float32Array.from(vector); // float32 rounding, as Go's []float32 parameter
  const qn = norm(qv);
  if (qv.length === 0 || qn === 0) {
    return [];
  }

  const rows = this.db.query(
    `SELECT key, embedding FROM vectors WHERE namespace = ? AND dim = ?`,
    namespace,
    qv.length,
  );
  const sel = new ranker(topK);
  let scratch: Float32Array | null = new Float32Array(0);
  let derr: Error | null = null;
  while (rows.next()) {
    const [key, blob] = rows.scan() as [string, Uint8Array];
    [scratch, derr] = decodeVector(blob, scratch);
    // A malformed or wrong-length row is skipped rather than fatal: a ranked
    // search that returns slightly fewer neighbours is a far better failure
    // than a context build that errors out over one corrupt embedding.
    if (derr !== null || scratch === null || scratch.length !== qv.length) {
      continue;
    }
    sel.add({ key, score: cosine(qv, qn, scratch) });
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return sel.results();
});

// VectorCount returns the number of vectors stored in namespace. It backs
// count-based assertions (e.g. eval side-effects: "at least one vector was
// indexed into the skills namespace") that need a total rather than a ranked
// nearest-neighbour result.
patchClass(() => Store, "vectorCount", function (this: Store, namespace: string): number {
  const [n] = this.db.queryRow(`SELECT count(*) FROM vectors WHERE namespace = ?`, namespace).scan() as [number | bigint];
  return Number(n);
});
