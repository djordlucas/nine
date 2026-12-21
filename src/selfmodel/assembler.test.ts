import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { open as openStore } from "../memory/db.js";
import "../memory/kv.js";
import { newAssembler } from "./assembler.js";

// memtest.Open equivalent: a fresh SQLite database in its own temp directory.
async function openTestStore(): Promise<[import("../memory/db.js").Store, () => void]> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nine-selfmodel-test-"));
  const store = await openStore(path.join(dir, "nine.db"));
  return [
    store,
    () => {
      try {
        store.close();
      } catch {
        // ignore
      }
      rmSync(dir, { recursive: true, force: true });
    },
  ];
}

async function newAssemblerWith(runtime: string, tools: string[]) {
  const [store, cleanup] = await openTestStore();
  const a = newAssembler(store, null, () => tools, runtime);
  return { a, store, cleanup } as const;
}

describe("Assembler.build", () => {
  it("reports the injected runtime verbatim", async () => {
    for (const want of ["host", "Docker container", "Podman container", "Kubernetes pod"]) {
      const t = await newAssemblerWith(want, []);
      try {
        const got = await t.a.build(undefined, null);
        expect(got).toContain(`Runtime: ${want}`);
      } finally {
        t.cleanup();
      }
    }
  });

  it("omits the runtime line when unknown", async () => {
    const t = await newAssemblerWith("", []);
    try {
      const got = await t.a.build(undefined, null);
      expect(got).not.toContain("Runtime:");
      expect(got).not.toContain("host");
    } finally {
      t.cleanup();
    }
  });

  it("lists loaded tools with a count", async () => {
    const t = await newAssemblerWith("host", ["echo", "read_file"]);
    try {
      const got = await t.a.build(undefined, null);
      expect(got).toContain("Tools (2):");
      expect(got).toContain("echo");
      expect(got).toContain("read_file");
    } finally {
      t.cleanup();
    }
  });

  it("omits the Tools line when none are loaded", async () => {
    const t = await newAssemblerWith("host", []);
    try {
      const got = await t.a.build(undefined, null);
      expect(got).not.toContain("Tools");
    } finally {
      t.cleanup();
    }
  });

  it("includes self/* KV keys and no others", async () => {
    const [store, cleanup] = await openTestStore();
    try {
      store.set("self/identity", "I am nine.");
      store.set("self/learned", "Prod DB is db.prod.example.com.");
      // Not a self/* key: must not leak into the self-model block.
      store.set("notes/secret", "should not appear");

      const a = newAssembler(store, null, () => [], "host");
      const got = await a.build(undefined, null);

      for (const want of ["self/identity", "I am nine.", "self/learned", "db.prod.example.com"]) {
        expect(got).toContain(want);
      }
      expect(got).not.toContain("should not appear");
      // An unset self/* key contributes no empty heading.
      expect(got).not.toContain("self/capabilities");
    } finally {
      cleanup();
    }
  });

  it("skips the skills section without a query vector", async () => {
    const t = await newAssemblerWith("host", []);
    try {
      const got = await t.a.build(undefined, null);
      expect(got).not.toContain("Relevant skills");
    } finally {
      t.cleanup();
    }
  });

  it("skips the skills heading when nothing matches", async () => {
    const t = await newAssemblerWith("host", []);
    try {
      const got = await t.a.build(undefined, [0.1, 0.2, 0.3]);
      expect(got).not.toContain("Relevant skills");
    } finally {
      t.cleanup();
    }
  });

  it("is repeatable", async () => {
    const t = await newAssemblerWith("host", ["echo"]);
    try {
      const first = await t.a.build(undefined, null);
      const second = await t.a.build(undefined, null);
      expect(first).toBe(second);
    } finally {
      t.cleanup();
    }
  });
});
