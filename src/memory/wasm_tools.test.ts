import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import { ToolModuleMaxBytes, wasmToolHash } from "./wasm_tools.js";
import "./kv.js";
import "./wasm_tools.js";

function enc(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

// Port of internal/memory/wasm_tools_test.go.
describe("wasm tool push, pull, verify", () => {
  it("round-trips a module and refuses immutable re-pushes", async () => {
    const store = await openTestStore();
    const module = enc("\x00asm fake module bytes");
    const hash = store.toolPush("session-1", "package main", module, "wasip1");
    expect(hash).toBe(wasmToolHash(module));
    expect(Buffer.from(store.toolPull(hash)).toString()).toBe("\x00asm fake module bytes");
    expect(store.toolSource(hash)).toBe("package main");

    // Immutable: pushing the same bytes again must fail.
    expect(() => store.toolPush("session-1", "package main", module, "wasip1")).toThrow();

    // Tampered module fails hash verification.
    store.set("tools:" + hash, btoa("tampered"));
    expect(() => store.toolPull(hash)).toThrow(/hash verification/);
  });

  it("revokes to a tombstone that is never reused", async () => {
    const store = await openTestStore();
    const hash = store.toolPush("session-1", "src", enc("module-v1"), "wasip1");
    store.toolRevoke(hash);
    expect(() => store.toolPull(hash)).toThrow();

    const [meta, ok] = store.toolMetaGet(hash);
    expect(ok).toBe(true);
    expect(meta.revoked).toBe(true);

    // A revoked hash is never reused: pushing identical bytes fails.
    expect(() => store.toolPush("session-1", "src", enc("module-v1"), "wasip1")).toThrow();
  });

  it("lists tools and counts runs", async () => {
    const store = await openTestStore();
    for (const m of ["m1", "m2", "m3"]) {
      store.toolPush("s", "src", enc(m), "wasip2");
    }
    const list = store.toolList()!;
    expect(list).toHaveLength(3);

    const h = list[0]!.hash;
    store.toolRecordRun(h);
    store.toolRecordRun(h);
    expect(store.toolMetaGet(h)[0].runs).toBe(2);
  });

  it("enforces the module size cap", async () => {
    const store = await openTestStore();
    const big = new Uint8Array(ToolModuleMaxBytes + 1);
    expect(() => store.toolPush("s", "src", big, "wasip1")).toThrow();
  });

  it("rejects malformed hashes on every accessor", async () => {
    const store = await openTestStore();
    for (const bad of ["", "abc", "../etc", "g".repeat(64), "ABCDEF0123456789012345678901234567890123456789012345678901234"]) {
      expect(() => store.toolPull(bad), bad).toThrow();
      expect(() => store.toolMetaGet(bad), bad).toThrow();
      expect(() => store.toolRevoke(bad), bad).toThrow();
      expect(() => store.toolSource(bad), bad).toThrow();
    }
  });

  it("fails hash verification on a tampered stored module", async () => {
    const store = await openTestStore();
    const hash = store.toolPush("s", "src", enc("module-bytes"), "wasip1");
    // Tamper: flip the stored module without changing the key.
    store.set("tools:" + hash, btoa("EVIL"));
    expect(() => store.toolPull(hash)).toThrow(/hash verification/);
  });
});
