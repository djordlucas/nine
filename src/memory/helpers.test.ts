import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { open, type Store } from "./db.js";

// Port of internal/memory/memtest + helpers_test.go: each openTestStore call
// creates a database file in its own temp directory, so tests are isolated by
// construction. A temp file rather than an in-memory database, deliberately:
// the store's reader/writer pool split must be exercised against WAL and
// busy_timeout, the way production runs.
const stores: Store[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

export async function openTestStore(): Promise<Store> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nine-memtest-"));
  dirs.push(dir);
  const store = await open(path.join(dir, "nine.db"));
  stores.push(store);
  return store;
}

// The file is a helper library the other suites import; this keeps vitest
// from reporting it as a test file with no suite.
describe("memory test helpers", () => {
  it("opens an isolated store", async () => {
    const store = await openTestStore();
    expect(store.dbPath).toContain("nine-memtest-");
  });
});
