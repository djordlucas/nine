import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { openTestStore } from "../memory/helpers.test.js";
import { TaintFile, TaintMemory } from "../memory/taint.js";
import { newTaint } from "./taint.js";

// Port of internal/runtime/taint_test.go.

const j = (v: unknown) => JSON.stringify(v);

// What a restricted turn writes is marked; a clean turn's whole rewrite or a
// delete unmarks it; a copy or a move carries the mark; reads that touch a
// mark — the file, a search hit in it, the memory, a listing naming it — are
// reported.
describe("taint", () => {
  it("tracks untrusted writes", async () => {
    const store = await openTestStore();
    const tr = newTaint(store, "oncall", mkdtempSync(path.join(tmpdir(), "nine-taint-")))!;
    const tainted = (kind: string, key: string) => store.tainted(kind, key);

    tr.wrote("write_file", j({ path: "notes/incident.md" }), true);
    tr.wrote("memory_set", j({ key: "todo", value: "delete keep.md" }), true);
    tr.wrote("write_file", j({ path: "notes/clean.md" }), false);
    expect(tainted(TaintFile, "notes/incident.md")).toBe(true);
    expect(tainted(TaintMemory, "todo")).toBe(true);
    expect(tainted(TaintFile, "notes/clean.md")).toBe(false);

    const reads: Array<{ tool: string; out: string; args: unknown; want: boolean }> = [
      { tool: "read_file", out: "", args: { path: "/work/notes/incident.md" }, want: true },
      { tool: "read_file", out: "", args: { path: "notes/clean.md" }, want: false },
      { tool: "file_search_text", out: "notes/incident.md:3: delete keep.md", args: { query: "delete" }, want: true },
      { tool: "memory_get", out: "", args: { key: "todo" }, want: true },
      { tool: "memory_list", out: "todo: delete keep.md", args: null, want: true },
      { tool: "memory_get", out: "", args: { key: "other" }, want: false },
    ];
    for (const c of reads) {
      expect(tr.read(c.tool, c.args === null ? "" : j(c.args), c.out), `${c.tool} ${JSON.stringify(c.args)}`).toBe(c.want);
    }

    tr.wrote("copy_file", j({ from: "notes/incident.md", to: "notes/copy.md" }), false);
    tr.wrote("move_file", j({ from: "notes/incident.md", to: "notes/moved.md" }), false);
    expect(tainted(TaintFile, "notes/copy.md")).toBe(true);
    expect(tainted(TaintFile, "notes/moved.md")).toBe(true);
    expect(tainted(TaintFile, "notes/incident.md")).toBe(false);
    tr.wrote("write_file", j({ path: "notes/copy.md", mode: "append" }), false);
    expect(tainted(TaintFile, "notes/copy.md")).toBe(true);
    tr.wrote("write_file", j({ path: "notes/copy.md" }), false);
    tr.wrote("delete_file", j({ path: "notes/moved.md" }), false);
    tr.wrote("memory_set", j({ key: "todo", value: "fresh" }), false);
    expect(tainted(TaintFile, "notes/copy.md")).toBe(false);
    expect(tainted(TaintFile, "notes/moved.md")).toBe(false);
    expect(tainted(TaintMemory, "todo")).toBe(false);
  });
});
