// Ported from internal/memory/worker_tokens.go.
//
// Scoped bearer tokens for agent-worker / external-agent API access
// (adr/agent-processes.md Q5): the daemon mints a short-lived, role-scoped
// token per worker; only its sha256 is stored, and expiry is enforced at
// validation. The operator's configured [api].auth_token is untouched.
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern).
import { createHash, randomBytes } from "node:crypto";

import { ErrNoRows, Store } from "./db.js";
import { patchClass } from "../util/patch.js";

// WorkerTokenInfo is what a validated token carries.
//
// Internal (non-wire) struct, so camelCase; ExpiresAt is a time.Time → Date.
export interface WorkerTokenInfo {
  agentID: string;
  role: string;
  expiresAt: Date;
}

function workerTokenHash(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

declare module "./db.js" {
  interface Store {
    // WorkerTokenCreate mints a scoped token for agentID/role valid for ttlMs
    // and returns the raw token (shown once; only its hash is stored).
    workerTokenCreate(agentID: string, role: string, ttlMs: number): string;
    // WorkerTokenValidate reports the token's scope when raw is a live worker
    // token. An expired token is deleted and reported invalid.
    workerTokenValidate(raw: string): [WorkerTokenInfo, boolean];
    // WorkerTokenRevokeAgent revokes every token of one agent.
    workerTokenRevokeAgent(agentID: string): void;
  }
}

// zeroWorkerTokenInfo is the Go zero WorkerTokenInfo{} (zero time.Time → Invalid
// Date, see parseStoredTime).
function zeroWorkerTokenInfo(): WorkerTokenInfo {
  return { agentID: "", role: "", expiresAt: new Date(NaN) };
}

// WorkerTokenCreate mints a scoped token for agentID/role valid for ttlMs
// (a Go time.Duration, in milliseconds here) and returns the raw token (shown
// once; only its hash is stored).
patchClass(() => Store, "workerTokenCreate", function (this: Store, agentID: string, role: string, ttlMs: number): string {
  const raw = randomBytes(32).toString("base64url"); // Go: base64.RawURLEncoding (URL-safe, no padding)
  // Go: time.Now().Add(ttl).Unix() — seconds since the epoch.
  const expiresAt = Math.floor((Date.now() + ttlMs) / 1000);
  this.db.exec(
    `INSERT INTO worker_tokens (token_hash, agent_id, role, expires_at) VALUES (?, ?, ?, ?)`,
    workerTokenHash(raw),
    agentID,
    role,
    expiresAt,
  );
  return raw;
});

// WorkerTokenValidate reports the token's scope when raw is a live worker
// token. An expired token is deleted and reported invalid.
patchClass(() => Store, "workerTokenValidate", function (this: Store, raw: string): [WorkerTokenInfo, boolean] {
  let agentID: string;
  let role: string;
  let exp: number;
  try {
    [agentID, role, exp] = this.db
      .queryRow(`SELECT agent_id, role, expires_at FROM worker_tokens WHERE token_hash = ?`, workerTokenHash(raw))
      .scan() as [string, string, number];
  } catch (e) {
    if (e === ErrNoRows) return [zeroWorkerTokenInfo(), false];
    throw e;
  }
  const info: WorkerTokenInfo = { agentID, role, expiresAt: new Date(exp * 1000) }; // Go: time.Unix(exp, 0)
  if (Date.now() > info.expiresAt.getTime()) {
    // Go: _, _ = s.db.Exec(...) — the delete error is ignored.
    try {
      this.db.exec(`DELETE FROM worker_tokens WHERE token_hash = ?`, workerTokenHash(raw));
    } catch {
      //nolint:errcheck
    }
    return [zeroWorkerTokenInfo(), false];
  }
  return [info, true];
});

// WorkerTokenRevokeAgent revokes every token of one agent — called when the
// agent's worker connection closes (adr/agent-processes.md §5).
patchClass(() => Store, "workerTokenRevokeAgent", function (this: Store, agentID: string): void {
  this.db.exec(`DELETE FROM worker_tokens WHERE agent_id = ?`, agentID);
});
