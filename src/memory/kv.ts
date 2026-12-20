// Ported from internal/memory/kv.go.
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern).
import { ErrNoRows, Store } from "./db.js";
import { nowText } from "./time.js";
import { patchClass } from "../util/patch.js";

declare module "./db.js" {
  interface Store {
    // Get returns the value for key, and whether it was found.
    get(key: string): [string, boolean];
    // Set inserts or updates the value for key.
    set(key: string, value: string): void;
    // Delete removes key from the store. No-op if not found.
    delete(key: string): void;
    // List returns all keys with the given prefix, sorted (null when none, as a
    // Go nil slice). Pass "" for all keys.
    list(prefix: string): string[] | null;
    // KVEntries lists every key with its size and when it last changed, sorted
    // by key, without the values (null when empty).
    kvEntries(): KVEntry[] | null;
    // KVGetString is a convenience wrapper that returns the value or "" on miss/error.
    kvGetString(key: string): string;
    // KVListString returns all keys joined by newlines (for LLM tool output).
    kvListString(prefix: string): string;
  }
}

// Get returns the value for key. Returns ("", false) if not found.
patchClass(() => Store, "get", function (this: Store, key: string): [string, boolean] {
  try {
    const [val] = this.db.queryRow(`SELECT value FROM kv WHERE key = ?`, key).scan() as [string];
    return [val, true];
  } catch (e) {
    if (e === ErrNoRows) return ["", false];
    throw e;
  }
});

// Set inserts or updates the value for key.
patchClass(() => Store, "set", function (this: Store, key: string, value: string): void {
  this.db.exec(
    `INSERT INTO kv(key, value, updated_at) VALUES(?,?,?)
		 ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
    key,
    value,
    nowText(),
  );
});

// Delete removes key from the store. No-op if not found.
patchClass(() => Store, "delete", function (this: Store, key: string): void {
  this.db.exec(`DELETE FROM kv WHERE key = ?`, key);
});

// List returns all keys with the given prefix, sorted. Pass "" for all keys.
patchClass(() => Store, "list", function (this: Store, prefix: string): string[] | null {
  const rows =
    prefix === ""
      ? this.db.query(`SELECT key FROM kv ORDER BY key`)
      : this.db.query(`SELECT key FROM kv WHERE key LIKE ? ORDER BY key`, prefix + "%");
  let keys: string[] | null = null;
  while (rows.next()) {
    const [k] = rows.scan() as [string];
    (keys ??= []).push(k);
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return keys;
});

// KVEntry is one key with its size in bytes and when it last changed.
export interface KVEntry {
  key: string;
  bytes: number;
  updatedAt: string;
}

// KVEntries lists every key with its size and when it last changed, sorted by
// key, without the values.
patchClass(() => Store, "kvEntries", function (this: Store,): KVEntry[] | null {
  const rows = this.db.query(
    `SELECT key, length(CAST(value AS BLOB)), COALESCE(updated_at, '') FROM kv ORDER BY key`,
  );
  let out: KVEntry[] | null = null;
  while (rows.next()) {
    const [key, bytes, updatedAt] = rows.scan() as [string, number, string];
    (out ??= []).push({ key, bytes, updatedAt });
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return out;
});

// KVGetString is a convenience wrapper that returns the value or "" on miss/error.
patchClass(() => Store, "kvGetString", function (this: Store, key: string): string {
  try {
    const [val] = this.get(key);
    return val;
  } catch {
    return "";
  }
});

// KVListString returns all keys joined by newlines (for LLM tool output).
patchClass(() => Store, "kvListString", function (this: Store, prefix: string): string {
  const keys = this.list(prefix);
  return (keys ?? []).join("\n");
});
