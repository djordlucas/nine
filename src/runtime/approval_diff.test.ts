import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { newDispatcher } from "../agent/dispatcher.js";
import { registerShippedTools } from "../agent/register_shipped.js";
import { approvalDiff } from "./approval_diff.js";
import { approvalQuestionWithDiff } from "./builder.js";

// Port of internal/runtime/approval_diff_test.go.

// approvalHost loads the shipped tools over a temporary workspace, which is
// what approvalDiff needs to run a preview.
function approvalHost(): [ReturnType<typeof newDispatcher>, string] {
  const ws = mkdtempSync(path.join(tmpdir(), "nine-approval-"));
  const d = newDispatcher();
  registerShippedTools(d, ws);
  return [d, ws];
}

// The question a gate asks is "should this change happen", and a path does not
// answer it. The prompt carries the diff the tool itself would produce.
describe("approvalDiff", () => {
  it("shows the change", async () => {
    const [h, ws] = approvalHost();
    const original = "timeout: 30\nregion: eu\n";
    writeFileSync(path.join(ws, "conf.yaml"), original);

    const args = JSON.stringify({ path: "conf.yaml", old_text: "timeout: 30", new_text: "timeout: 90" });
    const diff = await approvalDiff(undefined, h, "edit_file", args);

    expect(diff).toContain("-timeout: 30");
    expect(diff).toContain("+timeout: 90");
    expect(diff).toContain("+1 −1 line(s)");

    // Asking what a change is must not be the change happening.
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(path.join(ws, "conf.yaml"), "utf8")).toBe(original);

    // And the prompt the human sees carries it.
    const q = approvalQuestionWithDiff("edit_file", JSON.parse(args) as Record<string, unknown>, diff);
    expect(q).toContain("Path: conf.yaml");
    expect(q).toContain("+timeout: 90");
  });

  // write_file's prompt distinguishes a rewrite from a new file, which is the
  // difference between losing work and not.
  it("distinguishes a rewrite from a new file", async () => {
    const [h, ws] = approvalHost();
    writeFileSync(path.join(ws, "notes.md"), "one\ntwo\n");

    const diff = await approvalDiff(undefined, h, "write_file", JSON.stringify({ path: "notes.md", content: "one\nrewritten\n" }));
    expect(diff).toContain("-two");
    expect(diff).toContain("+rewritten");

    const fresh = await approvalDiff(undefined, h, "write_file", JSON.stringify({ path: "brand-new.md", content: "first\n" }));
    expect(fresh).toContain("+first");
  });

  // A prompt a person has to scroll is one they stop reading, and a gate
  // nobody reads is worse than no gate.
  it("is bounded", async () => {
    const [h, ws] = approvalHost();
    writeFileSync(path.join(ws, "big.txt"), "original line\n".repeat(500));
    const args = JSON.stringify({ path: "big.txt", content: "replacement line\n".repeat(500) });

    const diff = await approvalDiff(undefined, h, "write_file", args);
    const lines = diff.split("\n").length;
    expect(lines).toBeLessThanOrEqual(42);
    expect(diff).toContain("shortened");
  });

  // Tools whose arguments are already self-explanatory keep the existing
  // prompt, and a host that cannot preview must not break the gate.
  it("handles the absent cases", async () => {
    const [h] = approvalHost();

    expect(await approvalDiff(undefined, h, "shell", JSON.stringify({ command: "ls" }))).toBe("");
    expect(await approvalDiff(undefined, null, "edit_file", JSON.stringify({ path: "a" }))).toBe("");
    // A preview that fails leaves the human to decide with less, rather than
    // failing the call outright.
    expect(await approvalDiff(undefined, h, "edit_file", JSON.stringify({ path: "missing.txt", old_text: "a", new_text: "b" }))).toBe("");
  });
});
