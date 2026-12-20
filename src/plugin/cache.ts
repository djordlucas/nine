// Port of internal/plugin/cache.go.

import { randomBytes } from "node:crypto";
import { mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";

import type { Manager } from "./manager.js";

// ephemeralCacheDirRe matches an ephemeral cache dir name: any base ending in a
// dot and 8 hex chars (the crypto/rand suffix allocCacheDir writes, mirroring
// allocSocketPath). Such a dir is disposable by definition, so the boot sweep
// reclaims it; a persistent dir (<name>, no suffix) never matches.
const ephemeralCacheDirRe = /\.[0-9a-f]{8}$/;

// allocCacheDir creates the named plugin's cache directory under the manager's
// cache root and returns its path plus whether it is ephemeral. A persistent
// plugin gets <root>/<name>, reused across restarts; every other plugin gets
// <root>/<name>.<rand8>, unique per process so two instances never share scratch
// and the boot sweep can safely reclaim it (docs/plugin-capabilities.md §4).
// With no cache root configured it returns ("", true): cache dirs are off.
// Throws on failure (Go returns err).
export async function allocCacheDir(m: Manager, name: string): Promise<[dir: string, ephemeral: boolean]> {
  const { root, persistFn } = await m.mu.withLock(() => ({ root: m.cacheRoot, persistFn: m.persistCache }));

  if (root === "") {
    return ["", true];
  }

  const persist = persistFn !== undefined && persistFn(name);
  let dir: string;
  if (persist) {
    dir = path.join(root, name);
  } else {
    let b: Buffer;
    try {
      b = randomBytes(4);
    } catch (err) {
      throw new Error(`alloc cache dir: ${(err as Error).message}`);
    }
    dir = path.join(root, `${name}.${b.toString("hex")}`);
  }
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  } catch (err) {
    throw new Error(`create cache dir: ${(err as Error).message}`);
  }
  return [dir, !persist];
}

// sweepCache removes leftover ephemeral cache dirs under the cache root — those
// matching <name>.<hex>, orphaned by a previous daemon that exited without
// stopping its plugins (the common path today; see docs/plugin-capabilities.md
// §4). It is meant to run at boot before any plugin starts, so every match is
// disposable. Persistent dirs are left untouched, and a missing or unconfigured
// root is a no-op.
export async function sweepCache(m: Manager): Promise<void> {
  const root = await m.mu.withLock(() => m.cacheRoot);
  if (root === "") {
    return;
  }
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return; // absent root or unreadable: nothing to reclaim
  }
  for (const e of entries) {
    if (e.isDirectory() && ephemeralCacheDirRe.test(e.name)) {
      await rm(path.join(root, e.name), { recursive: true, force: true }).catch(() => {}); // best-effort
    }
  }
}

// persistentEnv renders the NINE_PLUGIN_CACHE_PERSISTENT value.
export function persistentEnv(persistent: boolean): string {
  if (persistent) {
    return "1";
  }
  return "0";
}
