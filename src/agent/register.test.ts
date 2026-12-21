import { afterEach, describe, expect, it } from "vitest";
import { Dispatcher } from "./dispatcher.js";
import { registerGapReport } from "./register_subagents.js";
import { registerMemoryTools } from "./register_memory.js";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { open as openStore, type Store } from "../memory/db.js";
import "../memory/kv.js"; // installs get/set/list/delete on Store

const stores: Store[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// newTestStore opens a throwaway on-disk store (Go: memtest.Open uses a temp
// file; the two-handle store cannot share one :memory: database).
async function newTestStore(): Promise<Store> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nine-agentstore-"));
  dirs.push(dir);
  const store = await openStore(path.join(dir, "test.db"));
  stores.push(store);
  return store;
}

describe("gap_report", () => {
  it("posts the description", async () => {
    const d = new Dispatcher();
    let received = "";
    registerGapReport(d, (desc: string) => {
      received = desc;
    });

    const res = await d.dispatch(undefined, "gap_report", { description: "missing tool" });
    expect(res.output).not.toBe("");
    expect(received).toBe("missing tool");
  });
});

describe("multiple registered tools", () => {
  it("each take effect", async () => {
    const d = new Dispatcher();
    const store = await newTestStore();
    registerMemoryTools(d, store, null, [], false);

    await expect(d.dispatch(undefined, "memory_set", { key: "k", value: "v" })).resolves.toBeTruthy();
    await expect(d.dispatch(undefined, "memory_get", { key: "k" })).resolves.toBeTruthy();
  });
});
