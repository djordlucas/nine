import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Dispatcher, type CallResult } from "./dispatcher.js";
import { registerMemoryTools, MissingStorePathError } from "./register_memory.js";
import { open as openStore, type Store } from "../memory/db.js";
import "../memory/files.js"; // installs fileStore on Store

const stores: Store[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// The store is seeded directly rather than through a tool: the agent writes
// files to the workspace now, and the `files` table holds only what the
// daemon puts there — spilled tool output and job results
// (adr/file-namespaces.md).
async function fileToolDispatcher(): Promise<{ d: Dispatcher; store: Store }> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nine-files-"));
  dirs.push(dir);
  const store = await openStore(path.join(dir, "test.db"));
  stores.push(store);
  const d = new Dispatcher();
  registerMemoryTools(d, store, null, [], false);
  return { d, store };
}

function seedStored(store: Store, p: string, content: string): void {
  store.fileStore(p, content);
}

async function dispatchTool(d: Dispatcher, toolName: string, args: unknown): Promise<CallResult> {
  return await d.dispatch(undefined, toolName, args);
}

// Searching inside one spilled output rather than across every one of them:
// how an agent finds the relevant region of a large truncated result.
describe("file_search_text", () => {
  it("scopes hits by path", async () => {
    const { d, store } = await fileToolDispatcher();
    seedStored(store, "spill/agent-1/a.txt", "a rare pangolin appeared");
    seedStored(store, "spill/agent-2/b.txt", "another rare pangolin");

    const res = await dispatchTool(d, "file_search_text", {
      query: "pangolin",
      path: "spill/agent-1/",
    });
    expect(res.output).toContain("spill/agent-1/a.txt");
    expect(res.output).not.toContain("spill/agent-2/b.txt");
  });

  // A path absent from the store must teach the model which namespace it is
  // in. Nine has two — the workspace and the memory file store — and a live
  // model that searched the wrong one got a bare result and invented an
  // answer rather than correcting itself.
  it("explains the namespace for a missing path", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "nine-files-"));
    dirs.push(dir);
    const store = await openStore(path.join(dir, "test.db"));
    stores.push(store);
    seedStored(store, "spill/agent-1/tool-aa.txt", "payload");

    const msg = MissingStorePathError(store, "/work/audit.txt").message;
    for (const want of ["/work/audit.txt", "MEMORY FILE STORE", "read_file"]) {
      expect(msg).toContain(want);
    }
    expect(msg).toContain("spill/agent-1/tool-aa.txt"); // so the model can correct itself

    // A store-shaped path that is simply absent gets no filesystem lecture.
    const msg2 = MissingStorePathError(store, "spill/agent-1/missing.txt").message;
    expect(msg2).not.toContain("workspace filesystem path");
  });

  // file_search_text returned a bare "null" for no hits, which a live model
  // answered by hallucinating a value. It must explain instead.
  it("explains no hits", async () => {
    const { d, store } = await fileToolDispatcher();
    seedStored(store, "spill/agent-1/a.txt", "nothing relevant here");

    // A filesystem-looking path filter: the usual namespace mix-up.
    const res = await dispatchTool(d, "file_search_text", {
      query: "pangolin",
      path: "/work/audit.txt",
    });
    expect(res.output).not.toBe("null");
    expect(res.output).not.toBe("");
    expect(res.output).toContain("MEMORY FILE STORE");

    // A store path that exists but has no match says so, without the lecture.
    const scoped = await dispatchTool(d, "file_search_text", {
      query: "pangolin",
      path: "spill/agent-1/",
    });
    expect(scoped.output).not.toContain("MEMORY FILE STORE");
    expect(scoped.output).not.toBe("null");

    // An unscoped miss explains too.
    const unscoped = await dispatchTool(d, "file_search_text", { query: "pangolin" });
    expect(unscoped.output).not.toBe("null");
  });
});
