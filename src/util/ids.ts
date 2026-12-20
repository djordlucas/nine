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

import { spawn as cpSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";

/** The nine entry script (dist/cmd/nine/main.js) — the port's os.Args[0]/os.Executable(). */
export function nineBin(): string {
  return process.argv[1] ?? process.execPath;
}

/**
 * spawn() that routes a .js entry through the node binary: a tsc-emitted .js
 * has no shebang/exec bit, so spawning it directly fails with EACCES.
 */
export function spawnMaybeJs(bin: string, args: string[], opts: SpawnOptions): ChildProcess {
  if (/\.(js|mjs|cjs)$/.test(bin)) {
    return cpSpawn(process.execPath, [bin, ...args], opts);
  }
  return cpSpawn(bin, args, opts);
}
