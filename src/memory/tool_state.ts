// Ported from internal/memory/tool_state.go.
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern).
import { ErrNoRows, Store, type Tx } from "./db.js";
import { nowText, writeTime } from "./time.js";
import { patchClass } from "../util/patch.js";

// byteLen is the byte length of s in UTF-8 — Go's len(s) on a string, used
// wherever Go counts bytes (quota checks, the size column).
function byteLen(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

// ToolStateQuota bounds one (tool, scope) namespace. The host resolves these
// from the operator's grant before calling in; a zero field is unenforced.
// Deciding a default here would put a policy decision in the wrong layer.
export interface ToolStateQuota {
  maxKeys: number;
  maxValueKB: number;
  maxTotalKB: number;
  // ttlMs is how long a written value lives, in milliseconds (Go
  // time.Duration). Zero means it never expires.
  ttlMs: number;
}

// ToolStateQuotaError is a quota refusal.
//
// It is a distinct type because the host hands it back to the guest as a
// catchable error rather than failing the call: a tool that has filled its store
// should be able to evict and retry, and a silent drop would leave it believing
// it remembered something it did not
// (adr/durable-and-long-running-tools.md §3.4).
export class ToolStateQuotaError extends Error {
  reason: string;
  constructor(reason: string) {
    super(reason); // Go: Error() returns Reason
    this.name = "ToolStateQuotaError";
    this.reason = reason;
  }
}

declare module "./db.js" {
  interface Store {
    // ToolStateGet returns a value, or (…, false) when it is absent or expired.
    toolStateGet(tool: string, scopeKey: string, key: string): [string, boolean];
    // ToolStateSet writes a value, enforcing q. It replaces an existing key.
    toolStateSet(tool: string, scopeKey: string, key: string, value: string, q: ToolStateQuota): void;
    // ToolStateDelete removes a key. Deleting an absent key is not an error.
    toolStateDelete(tool: string, scopeKey: string, key: string): void;
    // ToolStateList returns the live keys under prefix, sorted (null when none).
    // An empty prefix lists the whole scope.
    toolStateList(tool: string, scopeKey: string, prefix: string): string[] | null;
    // ToolStateSwap is compare-and-set: it writes value only if the current value
    // equals expected, or — when expected is null — only if the key is absent.
    // It reports whether the write took.
    toolStateSwap(
      tool: string,
      scopeKey: string,
      key: string,
      expected: string | null,
      value: string,
      q: ToolStateQuota,
    ): boolean;
    // ToolStateExpire drops every expired row and returns how many.
    toolStateExpire(): number;
    // ToolStateDropScope removes every key one scope holds.
    toolStateDropScope(tool: string, scopeKey: string): void;
    // ToolStateUsage reports one scope's live key count and byte total.
    toolStateUsage(tool: string, scopeKey: string): [number, number];
  }
}

// ToolStateGet returns a value, or (…, false) when it is absent or expired.
//
// Expired rows are filtered here as well as swept (ToolStateExpire) because the
// sweep is periodic: without this filter a TTL would mean nothing until the next
// tick, which is not what an author who wrote one expects. The sweep reclaims
// the space; this makes the value invisible on time.
patchClass(() => Store, "toolStateGet", function (this: Store, tool: string, scopeKey: string, key: string): [string, boolean] {
  let row: unknown[];
  try {
    row = this.db
      .queryRow(
        `SELECT value FROM tool_state
		 WHERE tool = ? AND scope_key = ? AND key = ?
		   AND (expires_at = '' OR expires_at > ?)`,
        tool,
        scopeKey,
        key,
        nowText(),
      )
      .scan();
  } catch (e) {
    if (e === ErrNoRows) return ["", false];
    throw e;
  }
  return [row[0] as string, true];
});

// ToolStateSet writes a value, enforcing q. It replaces an existing key.
//
// The count-then-write runs in one transaction on the writer pool: two
// concurrent calls to the same tool are ordinary — a module is instantiated per
// call, not per tool — so checking the quota outside the write would let both
// observe room for the last key and both take it.
patchClass(() => Store, "toolStateSet", function (this: Store,
  tool: string,
  scopeKey: string,
  key: string,
  value: string,
  q: ToolStateQuota,
): void {
  // Go zero-value semantics: a caller that leaves a quota field unset (the Go
  // tests' ToolStateQuota{}) means that bound is unenforced, not undefined.
  const q0: ToolStateQuota = {
    maxKeys: q.maxKeys ?? 0,
    maxValueKB: q.maxValueKB ?? 0,
    maxTotalKB: q.maxTotalKB ?? 0,
    ttlMs: q.ttlMs ?? 0,
  };
  checkValueSize(value, q0);
  const tx = this.db.beginWrite();
  try {
    const [keys, total] = scopeUsageTx(tx, tool, scopeKey, key);
    checkScopeQuota(keys, total, byteLen(value), key, q0);
    putStateTx(tx, tool, scopeKey, key, value, q0.ttlMs);
    tx.commit();
  } catch (e) {
    tx.rollback(); // no-op once Commit succeeds (Go's deferred tx.Rollback)
    throw e;
  }
});

// ToolStateDelete removes a key. Deleting an absent key is not an error: a tool
// clearing state it may or may not have written should not have to look first.
patchClass(() => Store, "toolStateDelete", function (this: Store, tool: string, scopeKey: string, key: string): void {
  this.db.exec(
    `DELETE FROM tool_state WHERE tool = ? AND scope_key = ? AND key = ?`,
    tool,
    scopeKey,
    key,
  );
});

// ToolStateList returns the live keys under prefix, sorted. An empty prefix
// lists the whole scope. Expired rows are omitted, per ToolStateGet.
patchClass(() => Store, "toolStateList", function (this: Store,
  tool: string,
  scopeKey: string,
  prefix: string,
): string[] | null {
  const rows = this.db.query(
    `SELECT key FROM tool_state
		 WHERE tool = ? AND scope_key = ?
		   AND (? = '' OR key LIKE ? ESCAPE '\\')
		   AND (expires_at = '' OR expires_at > ?)
		 ORDER BY key`,
    tool,
    scopeKey,
    prefix,
    likePrefix(prefix),
    nowText(),
  );
  let out: string[] | null = null; // Go: var out []string — nil when none
  try {
    while (rows.next()) {
      const [k] = rows.scan() as [string];
      (out ??= []).push(k);
    }
    const err = rows.err();
    if (err) throw err;
  } finally {
    rows.close();
  }
  return out;
});

// ToolStateSwap is compare-and-set: it writes value only if the current value
// equals expected, or — when expected is null — only if the key is absent. It
// reports whether the write took.
//
// This is not a convenience. Two turns calling one tool at once is ordinary, and
// a read-modify-write spanning two host calls is racy by construction, so
// without a compare-and-set the first non-trivial use of this capability is a
// bug the author cannot fix (adr/durable-and-long-running-tools.md §3.1).
patchClass(() => Store, "toolStateSwap", function (this: Store,
  tool: string,
  scopeKey: string,
  key: string,
  expected: string | null,
  value: string,
  q: ToolStateQuota,
): boolean {
  checkValueSize(value, q);
  const tx = this.db.beginWrite();
  try {
    let cur = "";
    let exists = true;
    try {
      [cur] = tx
        .queryRow(
          `SELECT value FROM tool_state
		 WHERE tool = ? AND scope_key = ? AND key = ?
		   AND (expires_at = '' OR expires_at > ?)`,
          tool,
          scopeKey,
          key,
          nowText(),
        )
        .scan() as [string];
    } catch (e) {
      if (e === ErrNoRows) {
        // An expired row is absent for the comparison and is overwritten by the
        // write below — the same thing ToolStateGet reports.
        exists = false;
      } else {
        throw e;
      }
    }

    if (expected === null) {
      if (exists) {
        tx.rollback();
        return false;
      }
    } else if (!exists || cur !== expected) {
      tx.rollback();
      return false;
    }

    const [keys, total] = scopeUsageTx(tx, tool, scopeKey, key);
    checkScopeQuota(keys, total, byteLen(value), key, q);
    putStateTx(tx, tool, scopeKey, key, value, q.ttlMs);
    tx.commit();
    return true;
  } catch (e) {
    tx.rollback(); // no-op once Commit succeeds
    throw e;
  }
});

// ToolStateExpire drops every expired row and returns how many. Run on the
// sweeper's tick: expiry is reclaimed on a clock rather than on read, so a tool
// cannot keep a value alive by never looking at it.
patchClass(() => Store, "toolStateExpire", function (this: Store,): number {
  const res = this.db.exec(`DELETE FROM tool_state WHERE expires_at <> '' AND expires_at <= ?`, nowText());
  return res.rowsAffected();
});

// ToolStateDropScope removes every key one scope holds. It is how a tool's state
// is reclaimed when whatever it was scoped to goes away — a deleted
// conversation, or a generated tool evicted from the catalog.
patchClass(() => Store, "toolStateDropScope", function (this: Store, tool: string, scopeKey: string): void {
  this.db.exec(`DELETE FROM tool_state WHERE tool = ? AND scope_key = ?`, tool, scopeKey);
});

// ToolStateUsage reports one scope's live key count and byte total, for
// `nine tools show`. An operator diagnosing a tool that has stopped remembering
// wants to see it sitting against its quota.
patchClass(() => Store, "toolStateUsage", function (this: Store, tool: string, scopeKey: string): [number, number] {
  const [keys, bytes] = this.db
    .queryRow(
      `SELECT count(*), coalesce(sum(size), 0) FROM tool_state
		 WHERE tool = ? AND scope_key = ? AND (expires_at = '' OR expires_at > ?)`,
      tool,
      scopeKey,
      nowText(),
    )
    .scan() as [number, number];
  return [keys, bytes];
});

// scopeUsageTx counts the scope's keys and bytes, excluding `except`.
//
// The row being replaced counts against neither budget, which is why it is
// excluded: without that, rewriting the single key of a one-key quota would
// refuse itself.
function scopeUsageTx(tx: Tx, tool: string, scopeKey: string, except: string): [number, number] {
  const [keys, total] = tx
    .queryRow(
      `SELECT count(*), coalesce(sum(size), 0) FROM tool_state
		 WHERE tool = ? AND scope_key = ? AND key <> ?`,
      tool,
      scopeKey,
      except,
    )
    .scan() as [number, number];
  return [keys, total];
}

function putStateTx(tx: Tx, tool: string, scopeKey: string, key: string, value: string, ttlMs: number): void {
  tx.exec(
    `INSERT INTO tool_state(tool, scope_key, key, value, size, updated_at, expires_at)
		 VALUES(?,?,?,?,?,?,?)
		 ON CONFLICT(tool, scope_key, key) DO UPDATE SET
		   value = excluded.value, size = excluded.size,
		   updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
    tool,
    scopeKey,
    key,
    value,
    byteLen(value), // Go: len(value) — bytes
    nowText(),
    expiryText(ttlMs),
  );
}

function checkScopeQuota(keys: number, total: number, incoming: number, key: string, q: ToolStateQuota): void {
  if (q.maxKeys > 0 && keys + 1 > q.maxKeys) {
    // Go %q → JSON.stringify (double-quoted, escaped)
    throw new ToolStateQuotaError(
      `state quota: this tool may hold ${q.maxKeys} keys and already holds ${keys}; delete one before writing ${JSON.stringify(key)}`,
    );
  }
  if (q.maxTotalKB > 0 && total + incoming > q.maxTotalKB * 1024) {
    throw new ToolStateQuotaError(
      `state quota: this tool may hold ${q.maxTotalKB} KB and writing ${JSON.stringify(key)} would bring it to ${total + incoming} bytes`,
    );
  }
}

function checkValueSize(value: string, q: ToolStateQuota): void {
  if (q.maxValueKB > 0 && byteLen(value) > q.maxValueKB * 1024) {
    throw new ToolStateQuotaError(
      `state quota: a value may be ${q.maxValueKB} KB and this one is ${byteLen(value)} bytes`,
    );
  }
}

// likePrefix turns a literal prefix into a LIKE pattern, escaping the wildcards
// so a key containing % or _ matches literally. These keys are chosen by tool
// code rather than by an operator, so "list everything under x_" silently
// meaning "x followed by anything" is a real way to be surprised.
//
// The replaces run in Go's strings.NewReplacer order (\ first): replacements
// are not re-scanned, so the backslash a later escape inserts is never doubled
// — doing \ last would double it.
function likePrefix(prefix: string): string {
  return prefix.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_") + "%";
}

// expiryText renders a TTL as the absolute instant the row dies, or empty for
// never — absolute rather than relative, so expiry does not depend on when the
// row is next read. ttlMs is a Go time.Duration in milliseconds.
function expiryText(ttlMs: number): string {
  if (ttlMs <= 0) {
    return "";
  }
  return writeTime(new Date(Date.now() + ttlMs));
}
