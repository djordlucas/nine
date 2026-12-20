// Ported from internal/memory/wasm_tools.go.
//
// Agent-generated Wasm tools, stored hash-addressed and immutable in the KV
// store (adr/wasm-agent-tools.md §4.1):
//
//	tools:<hash>         base64 compiled module
//	toolsrc:<hash>       tool source text
//	toolmeta:<hash>      JSON ToolMeta (format, size, author, created, revoked)
//
// Revocation is a tombstone: toolmeta:<hash>.revoked is set and the entries
// are never reused (adr/wasm-agent-tools.md §4 step 5).
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern).
import { createHash } from "node:crypto";

import { Store, errorMessage } from "./db.js";
import { nowText } from "./time.js";
import { patchClass } from "../util/patch.js";

// ToolModuleMaxBytes caps a pushed module at 10 MB (adr/wasm-agent-tools.md §9.1).
export const ToolModuleMaxBytes = 10 << 20;

// WasmToolHash returns the content hash of a module: hex sha256.
export function wasmToolHash(module: Uint8Array): string {
  return createHash("sha256").update(module).digest("hex");
}

// ToolMeta is one generated tool's metadata (toolmeta:<hash>). Wire type: json
// tag names kept (snake_case), omitempty → optional.
export interface ToolMeta {
  hash: string;
  format: string; // "wasip1" | "wasip2"
  size: number; // module bytes
  author: string; // caller session/agent id that pushed it
  created_at: string;
  revoked?: boolean; // omitempty
  runs: number;
}

// zeroToolMeta is the Go ToolMeta{} zero value returned on a miss.
function zeroToolMeta(): ToolMeta {
  return { hash: "", format: "", size: 0, author: "", created_at: "", runs: 0 };
}

// ErrToolExists is returned when pushing a hash that is already stored:
// entries are immutable, a change is a new hash.
export const ErrToolExists = new Error("tool entry already exists (entries are immutable; a change is a new hash)");

// ErrToolRevoked is returned when pulling or running a tombstoned tool.
export const ErrToolRevoked = new Error("tool is revoked (tombstoned)");

declare module "./db.js" {
  interface Store {
    // ToolPush stores module and source under their content hash, refusing to
    // overwrite an existing or revoked entry. Returns the hash.
    toolPush(author: string, source: string, module: Uint8Array, format: string): string;
    // ToolMetaGet returns the metadata for a hash, or false if absent.
    toolMetaGet(hash: string): [ToolMeta, boolean];
    // ToolPull returns the verified module for a hash: the stored bytes must
    // hash to the key and the entry must not be tombstoned.
    toolPull(hash: string): Uint8Array;
    // ToolSource returns the source for a hash (toolsrc:<hash>).
    toolSource(hash: string): string;
    // ToolList returns every tool's metadata, newest first (null when none).
    toolList(): ToolMeta[] | null;
    // ToolRevoke tombstones a tool: the hash is kept for audit and never reused.
    toolRevoke(hash: string): void;
    // ToolRecordRun increments the run count on a tool's metadata (best-effort).
    toolRecordRun(hash: string): void;
  }
}

// ToolPush stores module and source under their content hash, refusing to
// overwrite an existing or revoked entry. Returns the hash.
patchClass(() => Store, "toolPush", function (this: Store,
  author: string,
  source: string,
  module: Uint8Array,
  format: string,
): string {
  if (module.length > ToolModuleMaxBytes) {
    throw new Error(`tool module too large: ${module.length} bytes (cap ${ToolModuleMaxBytes})`);
  }
  const hash = wasmToolHash(module);
  const metaKey = "toolmeta:" + hash;
  // get() throws on a database error, which is what Go returns here.
  const [, ok] = this.get(metaKey);
  if (ok) {
    // Go: fmt.Errorf("%w: tools:%s", ErrToolExists, hash) — cause keeps errors.Is
    throw new Error(`${ErrToolExists.message}: tools:${hash}`, { cause: ErrToolExists });
  }
  const meta: ToolMeta = { hash, format, size: module.length, author, created_at: nowText(), runs: 0 };
  const mb = JSON.stringify(meta);
  this.set("tools:" + hash, Buffer.from(module).toString("base64")); // []byte → base64 on the wire
  this.set("toolsrc:" + hash, source);
  this.set(metaKey, mb);
  return hash;
});

// ToolMetaGet returns the metadata for a hash, or false if absent.
patchClass(() => Store, "toolMetaGet", function (this: Store, hash: string): [ToolMeta, boolean] {
  if (!validToolHash(hash)) {
    throw new Error(`bad tool hash ${JSON.stringify(hash)}`);
  }
  const [raw, ok] = this.get("toolmeta:" + hash);
  if (!ok) {
    return [zeroToolMeta(), false];
  }
  return [JSON.parse(raw) as ToolMeta, true];
});

// ToolPull returns the verified module for a hash: the stored bytes must hash
// to the key and the entry must not be tombstoned.
patchClass(() => Store, "toolPull", function (this: Store, hash: string): Uint8Array {
  if (!validToolHash(hash)) {
    throw new Error(`bad tool hash ${JSON.stringify(hash)}`);
  }
  const [meta, ok] = this.toolMetaGet(hash);
  if (!ok) {
    throw new Error(`no tool tools:${hash}`);
  }
  if (meta.revoked) {
    throw new Error(`${ErrToolRevoked.message}: tools:${hash}`, { cause: ErrToolRevoked });
  }
  const [b64, ok2] = this.get("tools:" + hash);
  if (!ok2) {
    throw new Error(`tool module missing for tools:${hash} (meta only)`);
  }
  let module: Uint8Array;
  try {
    module = decodeBase64Strict(b64);
  } catch (e) {
    throw new Error(`tool module corrupt for tools:${hash}: ${errorMessage(e)}`, { cause: e });
  }
  if (wasmToolHash(module) !== hash) {
    throw new Error(`tool module fails hash verification for tools:${hash}`);
  }
  return module;
});

// ToolSource returns the source for a hash (toolsrc:<hash>).
patchClass(() => Store, "toolSource", function (this: Store, hash: string): string {
  if (!validToolHash(hash)) {
    throw new Error(`bad tool hash ${JSON.stringify(hash)}`);
  }
  const [src, ok] = this.get("toolsrc:" + hash);
  if (!ok) {
    throw new Error(`no tool source toolsrc:${hash}`);
  }
  return src;
});

// ToolList returns every tool's metadata, newest first.
patchClass(() => Store, "toolList", function (this: Store,): ToolMeta[] | null {
  const keys = this.list("toolmeta:");
  let out: ToolMeta[] | null = null; // Go: var out []ToolMeta — nil when none
  for (const k of keys ?? []) {
    const [raw, ok] = this.get(k);
    if (!ok) {
      continue;
    }
    let m: ToolMeta;
    try {
      m = JSON.parse(raw) as ToolMeta;
    } catch {
      continue;
    }
    (out ??= []).push(m);
  }
  // sort.Slice(out, less) with less = created[i] > created[j]: newest first.
  // (JS sort is stable; Go's is not — equal timestamps may order differently.)
  out?.sort((a, b) => (a.created_at > b.created_at ? -1 : a.created_at < b.created_at ? 1 : 0));
  return out;
});

// ToolRevoke tombstones a tool: the hash is kept for audit and never reused.
patchClass(() => Store, "toolRevoke", function (this: Store, hash: string): void {
  if (!validToolHash(hash)) {
    throw new Error(`bad tool hash ${JSON.stringify(hash)}`);
  }
  const [meta, ok] = this.toolMetaGet(hash);
  if (!ok) {
    throw new Error(`no tool tools:${hash}`);
  }
  meta.revoked = true;
  this.set("toolmeta:" + hash, JSON.stringify(meta));
});

// ToolRecordRun increments the run count on a tool's metadata (best-effort).
patchClass(() => Store, "toolRecordRun", function (this: Store, hash: string): void {
  let meta: ToolMeta;
  let ok: boolean;
  try {
    [meta, ok] = this.toolMetaGet(hash);
  } catch {
    return; // Go: if err != nil || !ok { return }
  }
  if (!ok) {
    return;
  }
  meta.runs++;
  try {
    this.set("toolmeta:" + hash, JSON.stringify(meta));
  } catch {
    // Go: _ = s.Set(...) — best-effort
  }
});

// validToolHash accepts exactly what WasmToolHash produces: 64 lowercase hex
// chars. Tightening beyond length/charset keeps a caller-controlled hash from
// ever naming anything but a tools: entry.
function validToolHash(hash: string): boolean {
  if (hash.length !== 64) {
    return false;
  }
  for (const c of hash) {
    if (!((c >= "0" && c <= "9") || (c >= "a" && c <= "f"))) {
      return false;
    }
  }
  return true;
}

// decodeBase64Strict is Go's base64.StdEncoding.DecodeString: strict alphabet
// and padding. Buffer's base64 decoder silently skips invalid characters, so
// the input is validated first; the error text mimics Go's CorruptInputError.
function decodeBase64Strict(s: string): Uint8Array {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const ok =
      (c >= 0x30 && c <= 0x39) || // 0-9
      (c >= 0x41 && c <= 0x5a) || // A-Z
      (c >= 0x61 && c <= 0x7a) || // a-z
      c === 0x2b || // +
      c === 0x2f || // /
      c === 0x3d; // =
    if (!ok) throw new Error(`illegal base64 data at input byte ${i}`);
  }
  if (s.length % 4 !== 0) {
    throw new Error(`illegal base64 data at input byte ${s.length - (s.length % 4)}`);
  }
  const eq = s.indexOf("=");
  if (eq !== -1 && eq < s.length - 2) {
    throw new Error(`illegal base64 data at input byte ${eq}`); // '=' only allowed as padding at the end
  }
  return new Uint8Array(Buffer.from(s, "base64"));
}
