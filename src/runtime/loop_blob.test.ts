import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openAgentStores, type AgentStores } from "../memory/agent_stores.js";
import { LoopStatusActive, LoopStatusProbation } from "../memory/loop_blobs.js";
import {
  HostAbiVersion,
  LoopsMigrationFlag,
  adoptLoop,
  extractLoop,
  loopForStore,
  loopProbationOutcome,
  provisionStockLoops,
  sha256Of,
} from "./loop_blob.js";
import "../memory/loop_blobs.js";
import "../memory/kv.js";
import "../memory/agents.js";

function tmpDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "nine-loop-blob-"));
}

function fakeModule(n: number): Uint8Array {
  return new Uint8Array([0, 97, 115, 109, ...Array.from({ length: n }, (_, i) => i % 251)]);
}

function blobRow(bytes: Uint8Array, over: Record<string, unknown> = {}) {
  return {
    sha256: sha256Of(bytes),
    size: bytes.length,
    format: "wasip1",
    host_abi: HostAbiVersion,
    capabilities: "[]",
    source: "operator",
    author: "",
    origin_hash: "",
    toolchain: "",
    created_at: "",
    blob: bytes,
    ...over,
  };
}

// The agent's loop runtime is agent state (adr/agent-db-consolidation.md §2):
// a content-addressed blob in the agent's own database, verified on every
// extraction, refused on a host-ABI mismatch, adopted under probation with
// rollback to the loop it displaced.
describe("loop blobs", () => {
  it("provisions the stock loop once and re-provisions nothing", async () => {
    const dir = tmpDir();
    const m = await openAgentStores(path.join(dir, "nine.db"), 0);
    try {
      const reg = m.registry();
      reg.agentCreateWithStatus("Watcher", "monitor", "[]", "", "", "", "active");
      await provisionStockLoops(m, "");
      const st = await m.agentStore(reg.agentList()![0]!.id);
      const cur = st.loopCurrentGet();
      const [, flagged] = reg.get(LoopsMigrationFlag);
      expect(flagged).toBe(true);
      if (cur !== null) {
        // This build bundles an agent module: every agent got it as its stock
        // loop, active, provenance "daemon build" (§2).
        const [b, ok] = st.loopBlobGet(cur.sha256);
        expect(ok).toBe(true);
        expect(b.source).toBe("stock");
        expect(b.toolchain).toBe("daemon build");
        expect(cur.status).toBe(LoopStatusActive);
        expect(b.blob.length).toBe(b.size);
      }
      // A re-run is flagged off: nothing is provisioned again.
      const n = st.loopBlobCount();
      await provisionStockLoops(m, "");
      expect(st.loopBlobCount()).toBe(n);
    } finally {
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("adopts under probation, promotes on pass, rolls back on failure", () => {
    const dir = tmpDir();
    return (async () => {
      const m = await openAgentStores(path.join(dir, "nine.db"), 0);
      try {
        const reg = m.registry();
        reg.agentCreateWithStatus("Watcher", "monitor", "[]", "", "", "", "active");
        const st = await m.agentStore(reg.agentList()![0]!.id);
        const stock = fakeModule(64);
        adoptLoop(st, blobRow(stock, { source: "stock", toolchain: "daemon build" }));
        // The first adoption of an agent with no pointer is the stock: active.
        st.loopCurrentSet(sha256Of(stock), LoopStatusActive, "");

        const custom = fakeModule(128);
        adoptLoop(st, blobRow(custom, { capabilities: '["workspace"]', author: "agent_1" }));
        let cur = st.loopCurrentGet()!;
        expect(cur.sha256).toBe(sha256Of(custom));
        expect(cur.status).toBe(LoopStatusProbation);
        expect(cur.rollback_to).toBe(sha256Of(stock));

        // A failed run rolls the agent back; the operator is told.
        let outcome = loopProbationOutcome(st, cur.sha256, false);
        expect(outcome).toContain("failed probation");
        cur = st.loopCurrentGet()!;
        expect(cur.sha256).toBe(sha256Of(stock));
        expect(cur.status).toBe(LoopStatusActive);

        // A passing first run promotes.
        adoptLoop(st, blobRow(custom));
        outcome = loopProbationOutcome(st, sha256Of(custom), true);
        expect(outcome).toContain("passed probation");
        cur = st.loopCurrentGet()!;
        expect(cur.sha256).toBe(sha256Of(custom));
        expect(cur.status).toBe(LoopStatusActive);
      } finally {
        m.close();
        rmSync(dir, { recursive: true, force: true });
      }
    })();
  });

  it("extracts with re-verification and refuses hash and ABI mismatches", async () => {
    const dir = tmpDir();
    const cache = path.join(dir, "loop-cache");
    const m = await openAgentStores(path.join(dir, "nine.db"), 0);
    try {
      const reg = m.registry();
      reg.agentCreateWithStatus("Watcher", "monitor", "[]", "", "", "", "active");
      const st = await m.agentStore(reg.agentList()![0]!.id);
      const bytes = fakeModule(96);
      const sha = sha256Of(bytes);
      st.loopBlobPut(blobRow(bytes));
      st.loopCurrentSet(sha, LoopStatusActive, "");

      // Resolution extracts to the cache and re-verifies what it wrote.
      const loop = await loopForStore(st, cache);
      expect(loop).not.toBe(null);
      expect(loop!.sha256).toBe(sha);
      expect(sha256Of(new Uint8Array(readFileSync(loop!.extractedPath)))).toBe(sha);
      // Re-extraction verifies again — the cached file is trusted by content.
      const again = await loopForStore(st, cache);
      expect(again!.extractedPath).toBe(loop!.extractedPath);

      // A corrupted blob fails its hash verification: never adapted silently.
      st.loopBlobPut({ ...blobRow(fakeModule(96)), sha256: sha, blob: fakeModule(97) });
      await expect(loopForStore(st, cache)).rejects.toThrow(/hash verification/);

      // A loop built against another host ABI is a hard error naming both.
      const other = fakeModule(48);
      const otherSha = sha256Of(other);
      st.loopBlobPut(blobRow(other, { host_abi: HostAbiVersion + 1 }));
      st.loopCurrentSet(otherSha, LoopStatusActive, "");
      await expect(loopForStore(st, cache)).rejects.toThrow(/host ABI/);
    } finally {
      m.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("extractLoop re-verifies the written file", async () => {
    const dir = tmpDir();
    try {
      const bytes = fakeModule(32);
      const p = await extractLoop(path.join(dir, "cache"), sha256Of(bytes), bytes);
      expect(sha256Of(new Uint8Array(readFileSync(p)))).toBe(sha256Of(bytes));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
