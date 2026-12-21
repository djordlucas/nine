import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Dispatcher } from "./dispatcher.js";
import { registerShippedTools } from "./register_shipped.js";
import { allowHost, checkDialAddr } from "./shipped_http.js";

// The shipped tools as dispatcher handlers (adr/modular_nine.md §9.10): same
// names, same confinement, same trash semantics as the sandboxed tier they
// replaced.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function newShipped(): { d: Dispatcher; root: string } {
  const root = mkdtempSync(path.join(os.tmpdir(), "nine-shipped-"));
  dirs.push(root);
  const d = new Dispatcher();
  registerShippedTools(d, root);
  return { d, root };
}

async function callTool(d: Dispatcher, tool: string, args: unknown): Promise<string> {
  const cr = await d.dispatch(undefined, tool, args);
  return cr.output;
}

async function mustCall(d: Dispatcher, tool: string, args: unknown): Promise<string> {
  return await callTool(d, tool, args);
}

describe("shipped tools", () => {
  it("time returns the clock", async () => {
    const { d } = newShipped();
    const out = await mustCall(d, "time", {});
    const got = JSON.parse(out) as { iso8601: string; human: string; timezone: string };
    expect(got.iso8601.endsWith("Z")).toBe(true);
    expect(got.timezone).toBe("UTC");
    expect(got.human.endsWith("UTC")).toBe(true);
  });

  it("write_file creates parents and reads back", async () => {
    const { d, root } = newShipped();
    await mustCall(d, "write_file", { path: "notes/2026/today.md", content: "hello" });
    const got = readFileSync(path.join(root, "notes", "2026", "today.md"), "utf8");
    expect(got).toBe("hello");
    expect(await mustCall(d, "read_file", { path: "notes/2026/today.md" })).toBe("hello");
  });

  // The narrowing the sandbox enforced: reads are confined to the workspace,
  // where the old plugin read any absolute path on the host.
  it("read_file is confined to the workspace", async () => {
    const { d } = newShipped();
    const outsideDir = mkdtempSync(path.join(os.tmpdir(), "nine-outside-"));
    dirs.push(outsideDir);
    const outside = path.join(outsideDir, "secret.txt");
    writeFileSync(outside, "not yours", { mode: 0o600 });

    const err = await callTool(d, "read_file", { path: outside }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).not.toBeNull();
    expect((err as Error).message).toContain("outside this tool's workspace");
  });

  // /work is the alias the tools accept, so a model that learned it keeps
  // working.
  it("accepts the /work alias", async () => {
    const { d, root } = newShipped();
    writeFileSync(path.join(root, "a.txt"), "via-alias", { mode: 0o600 });
    expect(await mustCall(d, "read_file", { path: "/work/a.txt" })).toBe("via-alias");
  });

  it("edit_file replaces exact text", async () => {
    const { d, root } = newShipped();
    const p = path.join(root, "f.txt");
    writeFileSync(p, "alpha\nbeta\ngamma\n", { mode: 0o600 });

    const out = await mustCall(d, "edit_file", {
      path: "f.txt",
      old_text: "beta",
      new_text: "BETA",
    });
    expect(out).toContain("replaced 1 occurrence(s)");
    expect(readFileSync(p, "utf8")).toBe("alpha\nBETA\ngamma\n");
  });

  it("edit_file refuses an ambiguous match", async () => {
    const { d, root } = newShipped();
    const p = path.join(root, "f.txt");
    writeFileSync(p, "x\nx\n", { mode: 0o600 });

    const err = await callTool(d, "edit_file", {
      path: "f.txt",
      old_text: "x",
      new_text: "y",
    }).then(() => null, (e: unknown) => e);
    expect(err).not.toBeNull();
    expect((err as Error).message).toContain("time(s) in /work/f.txt");

    // expect: "all" replaces both.
    await mustCall(d, "edit_file", { path: "f.txt", old_text: "x", new_text: "y", expect: "all" });
    expect(readFileSync(p, "utf8")).toBe("y\ny\n");
  });

  it("edit_file reports missing text", async () => {
    const { d, root } = newShipped();
    writeFileSync(path.join(root, "f.txt"), "abc", { mode: 0o600 });
    const err = await callTool(d, "edit_file", {
      path: "f.txt",
      old_text: "zzz",
      new_text: "y",
    }).then(() => null, (e: unknown) => e);
    expect(err).not.toBeNull();
    expect((err as Error).message).toContain("not found");
  });

  it("edit_file preview writes nothing", async () => {
    const { d, root } = newShipped();
    const p = path.join(root, "f.txt");
    writeFileSync(p, "keep\n", { mode: 0o600 });

    const out = await mustCall(d, "edit_file", {
      path: "f.txt",
      old_text: "keep",
      new_text: "gone",
      preview: true,
    });
    expect(out).toContain("Nothing was written");
    expect(readFileSync(p, "utf8")).toBe("keep\n");
  });

  it("move_file and copy_file", async () => {
    const { d, root } = newShipped();
    writeFileSync(path.join(root, "a.txt"), "data", { mode: 0o600 });
    await mustCall(d, "copy_file", { from: "a.txt", to: "b.txt" });
    await mustCall(d, "move_file", { from: "a.txt", to: "c.txt" });
    expect(existsSync(path.join(root, "a.txt"))).toBe(false);
    for (const name of ["b.txt", "c.txt"]) {
      expect(readFileSync(path.join(root, name), "utf8")).toBe("data");
    }
    // move refuses an existing destination unless overwrite.
    const err = await callTool(d, "move_file", { from: "b.txt", to: "c.txt" }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).not.toBeNull();
    expect((err as Error).message).toContain("already exists");
    await mustCall(d, "move_file", { from: "b.txt", to: "c.txt", overwrite: true });
  });

  it("read_file line range and binary refusal", async () => {
    const { d, root } = newShipped();
    writeFileSync(path.join(root, "f.txt"), "l1\nl2\nl3\nl4\n", { mode: 0o600 });

    const out = await mustCall(d, "read_file", { path: "f.txt", lines: "2-3" });
    const lr = JSON.parse(out) as { content: string; first_line: number; lines: number };
    expect(lr.content).toBe("l2\nl3");
    expect(lr.first_line).toBe(2);
    expect(lr.lines).toBe(2);

    // whole-file read stays a plain string
    expect(await mustCall(d, "read_file", { path: "f.txt" })).toBe("l1\nl2\nl3\nl4\n");

    // binary refusal
    writeFileSync(path.join(root, "bin.dat"), Buffer.from([0x61, 0x00, 0x62]), { mode: 0o600 });
    const err = await callTool(d, "read_file", { path: "bin.dat" }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).not.toBeNull();
    expect((err as Error).message).toContain("not a text file");
  });

  it("write_file append and if_unchanged", async () => {
    const { d, root } = newShipped();
    await mustCall(d, "write_file", { path: "log.txt", content: "one\n" });
    const out = await mustCall(d, "write_file", {
      path: "log.txt",
      content: "two\n",
      mode: "append",
    });
    expect(out).toContain("appended");
    expect(readFileSync(path.join(root, "log.txt"), "utf8")).toBe("one\ntwo\n");

    // if_unchanged with a stale token fails; with the current token succeeds.
    const rout = await mustCall(d, "read_file", { path: "log.txt", offset: 0, limit: 1 });
    const wr = JSON.parse(rout) as { version: string };
    const err = await callTool(d, "write_file", {
      path: "log.txt",
      content: "x",
      if_unchanged: "bogus",
    }).then(() => null, (e: unknown) => e);
    expect(err).not.toBeNull();
    expect((err as Error).message).toContain("changed since you read it");
    await mustCall(d, "write_file", { path: "log.txt", content: "x", if_unchanged: wr.version });
  });

  it("trash cycle: list, diff, restore, no clobber", async () => {
    const { d, root } = newShipped();
    await mustCall(d, "write_file", { path: "doc.md", content: "v1" });
    await mustCall(d, "write_file", { path: "doc.md", content: "v2" }); // previous version trashed
    await mustCall(d, "delete_file", { path: "doc.md" });

    // trash_list shows the entries, newest first
    const out = await mustCall(d, "trash_list", {});
    expect(out).toContain("doc.md");

    // diff against the most recent previous version
    const dout = await mustCall(d, "diff_file", { path: "doc.md" });
    expect(dout).toContain('"deleted":true');

    // Restore the newest entry (same-second entries order randomly, so
    // accept either trashed version — the point is the restore path works
    // and never clobbers).
    const tl = JSON.parse(out) as { entries: Array<{ entry: string }> };
    expect(tl.entries.length).toBeGreaterThan(0);
    const entry = tl.entries[0]!.entry;
    const rout = await mustCall(d, "restore_file", { entry });
    expect(rout).toContain("restored");

    const got = readFileSync(path.join(root, "doc.md"), "utf8");
    expect(["v1", "v2"]).toContain(got);

    // Restoring over an existing destination must fail (never clobbers).
    const other = tl.entries.find((e) => e.entry !== entry)?.entry ?? "";
    expect(other).not.toBe("");
    const err = await callTool(d, "restore_file", { entry: other, to: "doc.md" }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).not.toBeNull();
    expect((err as Error).message).toContain("already exists");
  });

  // The SSRF gate: dial-time, on the resolved IP, per connection. The
  // metadata endpoint is blocked even with a "*" host allowlist.
  it("http blocks metadata and private ranges", () => {
    for (const addr of [
      "169.254.169.254",
      "127.0.0.1",
      "10.0.0.5",
      "192.168.1.1",
      "0.0.0.0",
      "100.64.0.1",
      "fe80::1",
      "[::1]",
    ]) {
      expect(checkDialAddr(`${addr}:80`) === null, addr).toBe(false);
    }
    for (const addr of ["8.8.8.8", "1.1.1.1", "[2606:4700:4700::1111]"]) {
      expect(checkDialAddr(`${addr}:443`), addr).toBeNull();
    }
    // IPv4-mapped IPv6 loopback is unmapped before the check.
    expect(checkDialAddr("[::ffff:127.0.0.1]:80")).not.toBeNull();
    // allowlist: exact, subdomain, apex exclusion, wildcard
    expect(allowHost("api.search.brave.com", ["api.search.brave.com"])).toBeNull();
    expect(allowHost("a.b.example.com", ["*.example.com"])).toBeNull();
    expect(allowHost("example.com", ["*.example.com"])).not.toBeNull();
    expect(allowHost("anything.example.org", ["*"])).toBeNull();
  });

  // http_get to the metadata endpoint is refused at dial time — no network
  // needed, the gate fires before connect.
  it("http_get blocks the metadata endpoint", async () => {
    const { d } = newShipped();
    const err = await callTool(d, "http_get", {
      url: "http://169.254.169.254/latest/meta-data/",
    }).then(() => null, (e: unknown) => e);
    expect(err).not.toBeNull();
    expect((err as Error).message).toContain("blocked");
  });
});
