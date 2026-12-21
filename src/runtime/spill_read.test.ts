import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { newDispatcher } from "../agent/dispatcher.js";
import { registerShippedTools } from "../agent/register_shipped.js";
import { registerSpillReader } from "../agent/spill_read.js";
import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import type { Store } from "../memory/db.js";
import { readWorkspaceFile, registerLargeOutput } from "./spill.js";

// Port of internal/runtime/spill_read_test.go.

// spillReadHost is a dispatcher carrying the shipped file tools over a real
// workspace, plus a store — the two namespaces read_file now spans.
async function spillReadHost(): Promise<[ReturnType<typeof newDispatcher>, Store, string]> {
  const ws = mkdtempSync(path.join(tmpdir(), "nine-spillread-"));
  const store = await openTestStore();

  const d = newDispatcher();
  registerShippedTools(d, ws);
  registerSpillReader(d, store);
  registerLargeOutput(d, store, "agent-test", ws);
  return [d, store, ws];
}

describe("read_file across namespaces", () => {
  // One read tool over both namespaces. Reaching into the wrong one is the most
  // common model error adr/tool-output-spill.md records, and it cannot happen
  // if there is only one tool to reach with.
  it("serves spills and workspace files", async () => {
    const [d, store, ws] = await spillReadHost();

    store.fileStore("spill/agent-test/fetch-abcd.txt", "pangolin-count=8321\n");
    writeFileSync(path.join(ws, "notes.txt"), "ordinary file\n");

    const spill = await d.dispatch(undefined, "read_file", JSON.stringify({ path: "spill/agent-test/fetch-abcd.txt" }));
    expect(spill.output).toContain("pangolin-count=8321");

    const file = await d.dispatch(undefined, "read_file", JSON.stringify({ path: "notes.txt" }));
    expect(file.output).toContain("ordinary file");
  });

  // The truncation notice tells the model to read a window; the same tool has
  // to serve one, with the shape file_fetch used so nothing has to learn a
  // second.
  it("windows a spill", async () => {
    const [d, store] = await spillReadHost();
    const body = "A".repeat(100) + "MIDDLE" + "B".repeat(100);
    store.fileStore("spill/agent-test/big.txt", body);

    const res = await d.dispatch(undefined, "read_file", JSON.stringify({ path: "spill/agent-test/big.txt", offset: 100, limit: 6 }));
    const slice = JSON.parse(res.output) as { content: string; offset: number; total: number };
    expect(slice.content).toBe("MIDDLE");
    expect(slice.offset).toBe(100);
    expect(slice.total).toBe(body.length);
  });

  // A spill path that is not there explains the namespace rather than saying
  // "no such file" about a file that plainly exists somewhere else.
  it("explains a missing spill", async () => {
    const [d, store] = await spillReadHost();
    store.fileStore("spill/agent-test/real.txt", "content");

    await expect(d.dispatch(undefined, "read_file", JSON.stringify({ path: "spill/agent-test/ghost.txt" }))).rejects.toThrow(
      /memory file store/,
    );
  });

  // Passing a payload by reference: the model names a path and the bytes go
  // from the store into a file without crossing its context.
  it("writes a content_ref from a spill", async () => {
    const [d, store, ws] = await spillReadHost();
    const payload = "recorded output\n".repeat(500);
    store.fileStore("spill/agent-test/out.txt", payload);

    await d.dispatch(undefined, "write_file", JSON.stringify({ path: "kept/output.txt", content_ref: "spill/agent-test/out.txt" }));

    const got = readFileSync(path.join(ws, "kept/output.txt"), "utf8");
    expect(got).toBe(payload);
  });

  // A ref may name a workspace file too: "copy this" should not work only for
  // output that happened to be truncated.
  it("writes a content_ref from a workspace file", async () => {
    const [d, , ws] = await spillReadHost();
    writeFileSync(path.join(ws, "source.txt"), "original body\n");

    await d.dispatch(undefined, "write_file", JSON.stringify({ path: "copy.txt", content_ref: "source.txt" }));
    expect(readFileSync(path.join(ws, "copy.txt"), "utf8")).toBe("original body\n");
  });

  // A ref resolves inside the workspace only. The resolver reads with the
  // daemon's own authority, not through the sandbox's pre-open, so the check
  // is the containment.
  it("refuses to resolve refs outside the workspace", async () => {
    const ws = mkdtempSync(path.join(tmpdir(), "nine-ws-"));
    const outsideDir = mkdtempSync(path.join(tmpdir(), "nine-out-"));
    const outside = path.join(outsideDir, "secret.txt");
    writeFileSync(outside, "not yours\n");

    for (const p of [outside, path.join("..", path.basename(outsideDir), "secret.txt"), "/etc/hosts"]) {
      await expect(readWorkspaceFile(ws, p), p).rejects.toThrow();
    }
  });
});
