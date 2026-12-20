// Port of tests/evals/runner/isolation.go.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// The memory layer: open() hangs the per-area methods on Store from sibling
// files via dynamic import inside open(), and the `declare module "./db.js"`
// augmentations only become visible to tsc when the sibling module is part of
// the compilation, so import the ones this file relies on explicitly.
import { open as openStore, type Store } from "../../../src/memory/db.js";
import "../../../src/memory/kv.js";
import "../../../src/memory/events.js";

// openIsolatedStore creates a fresh SQLite database in its own directory and
// returns a memory.Store bound to it, plus a cleanup that closes the store and
// removes the directory. It is the non-testing.T twin of memtest.Open: each
// eval run (Track L repetition or Track R replay) gets its own database file so
// cases never see each other's state (docs/evals.md §5, "Isolation per run").
//
// baseDir, when set, overrides where that directory is created; empty means a
// fresh one under the system temp dir. Evals no longer need any external
// service, so there is no unreachable-database case to report.
export async function openIsolatedStore(baseDir: string): Promise<[Store, () => void | Promise<void>]> {
  // Go os.MkdirTemp(baseDir, "nine-eval-db-"): an empty baseDir means the
  // system temp dir, which fs.mkdtemp does not accept as an empty prefix.
  const prefix = baseDir === "" ? path.join(os.tmpdir(), "nine-eval-db-") : path.join(baseDir, "nine-eval-db-");
  const dir = await fs.mkdtemp(prefix);
  let store: Store;
  try {
    store = await openStore(path.join(dir, "nine.db"));
  } catch (err) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  const cleanup = (): void | Promise<void> => {
    try {
      store.close();
    } catch {
      //nolint:errcheck — Go ignores Store.Close's error too
    }
    return fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  };
  return [store, cleanup];
}
