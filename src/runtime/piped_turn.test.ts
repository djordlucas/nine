import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { pipedWriteGuard } from "./piped_turn.js";

// Port of internal/runtime/piped_turn_test.go.

// A piped turn writes new files only: it may create one and write to it again,
// but not write or edit a file that was there before the turn.
describe("pipedWriteGuard", () => {
  it("refuses files that existed before the turn", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "nine-piped-"));
    mkdirSync(path.join(root, "notes"), { recursive: true });
    writeFileSync(path.join(root, "notes/keep.md"), "keep");
    const guard = pipedWriteGuard(root);
    const call = (name: string, p: string) => guard(name, JSON.stringify({ path: p }));

    for (const tc of [
      { name: "write_file", path: "notes/keep.md" },
      { name: "edit_file", path: "notes/keep.md" },
      { name: "write_file", path: "/work/notes/keep.md" },
      { name: "edit_file", path: "notes/../notes/keep.md" },
    ]) {
      const err = await call(tc.name, tc.path);
      expect(err, `${tc.name} ${tc.path}`).not.toBeNull();
      expect(err!.message, `${tc.name} ${tc.path}`).toContain("already exists");
    }

    expect(await call("write_file", "notes/incident.md")).toBeNull();
    writeFileSync(path.join(root, "notes/incident.md"), "x");
    for (const name of ["write_file", "edit_file"]) {
      expect(await call(name, "/work/notes/incident.md"), `${name} on a file the turn created`).toBeNull();
    }

    expect(await call("read_file", "notes/keep.md")).toBeNull();
    expect(await pipedWriteGuard("")("write_file", { path: "new.md" })).not.toBeNull();
  });
});
