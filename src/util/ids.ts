import { randomBytes, randomUUID } from "node:crypto";

/** UUIDv4, the drop-in for github.com/google/uuid NewString(). */
export function newID(): string {
  return randomUUID();
}

/** n random bytes as lowercase hex (crypto/rand Read + hex.EncodeToString). */
export function randomHex(n: number): string {
  return randomBytes(n).toString("hex");
}

/** Short id: first 8 chars of a uuid, matching Go's truncated-id style where used. */
export function shortID(): string {
  return randomUUID().slice(0, 8);
}
