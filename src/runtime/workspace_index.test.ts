import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import type { Store } from "../memory/db.js";
import { writeTime } from "../memory/time.js";
import {
  DefaultIndexMaxFileBytes,
  DefaultIndexMaxFiles,
  SkipBinary,
  SkipTooLarge,
  WorkspaceScanner,
  newWorkspaceScanner,
} from "./workspace_scan.js";
import { newWorkspaceBackend, normalizeWorkspacePrefix } from "./workspace_search.js";

// Port of internal/runtime/workspace_index_test.go.

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) {
    rmSync(d, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const d = mkdtempSync(path.join(tmpdir(), "nine-wsindex-"));
  tmpDirs.push(d);
  return d;
}

function writeWS(root: string, rel: string, body: string): void {
  const full = path.join(root, ...rel.split("/"));
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, body, "utf8");
}

function newTestScanner(store: Store, root: string): WorkspaceScanner {
  return newWorkspaceScanner(store, root, DefaultIndexMaxFileBytes, DefaultIndexMaxFiles, 60_000)!;
}

describe("workspace index", () => {
  // The case the index exists for: a file Nine never wrote — here, one that
  // was simply placed in the directory — is findable.
  it("indexes files Nine did not write", async () => {
    const store = await openTestStore();
    const root = tempDir();
    writeWS(root, "docs/vendor.md", "The incident response SLA is four hours for severity one.\n");
    writeWS(root, "docs/menu.md", "Cafeteria menu for the week.\n");

    const sc = newTestScanner(store, root);
    await sc.scanAll(undefined);

    const hits = store.workspaceSearch("incident response", "", 10) ?? [];
    expect(hits.length).toBe(1);
    expect(hits[0]!.path).toBe("docs/vendor.md");
  });

  // Deletions propagate: an index that still lists a file someone removed
  // sends the agent to read a path that is not there.
  it("drops vanished files", async () => {
    const store = await openTestStore();
    const root = tempDir();
    writeWS(root, "notes.md", "pangolin census figures\n");

    const sc = newTestScanner(store, root);
    await sc.scanAll(undefined);
    expect((store.workspaceSearch("pangolin", "", 10) ?? []).length).toBe(1);

    unlinkSync(path.join(root, "notes.md"));
    await sc.scanAll(undefined);

    expect((store.workspaceSearch("pangolin", "", 10) ?? []).length).toBe(0);
    expect((store.workspaceList("", "", "", 100) ?? []).length).toBe(0);
  });

  // Rewriting a file replaces its postings rather than adding to them. A
  // contentless FTS table cannot retract postings from text it never kept,
  // so this is the property contentless_delete=1 buys.
  it("reindexes changed content", async () => {
    const store = await openTestStore();
    const root = tempDir();
    writeWS(root, "a.md", "aardvark\n");

    const sc = newTestScanner(store, root);
    await sc.scanAll(undefined);

    // A changed size is what the scan notices; mtime alone can have
    // one-second resolution on some filesystems.
    writeWS(root, "a.md", "beluga beluga\n");
    await sc.scanAll(undefined);

    expect((store.workspaceSearch("aardvark", "", 10) ?? []).length).toBe(0);
    expect((store.workspaceSearch("beluga", "", 10) ?? []).length).toBe(1);
  });

  // Skipped files still list, with the reason. A file missing from a listing
  // reads as a file that is not there.
  it("records skipped files with reasons", async () => {
    const store = await openTestStore();
    const root = tempDir();
    writeWS(root, "small.txt", "findable text\n");
    writeWS(root, "big.log", "x".repeat(4096));
    writeFileSync(path.join(root, "image.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe]));

    // A ceiling small enough that big.log is over it.
    const sc = newWorkspaceScanner(store, root, 1024, DefaultIndexMaxFiles, 60_000)!;
    await sc.scanAll(undefined);

    const files = store.workspaceList("", "", "", 100) ?? [];
    const byPath = new Map(files.map((f) => [f.path, f]));
    expect(byPath.size).toBe(3);
    expect(byPath.get("small.txt")!.indexed).toBe(true);
    const big = byPath.get("big.log")!;
    expect(big.indexed).toBe(false);
    expect(big.reason).toBe(SkipTooLarge);
    const png = byPath.get("image.png")!;
    expect(png.indexed).toBe(false);
    expect(png.reason).toBe(SkipBinary);
  });

  // .git is the operator's version control and .nine is Nine's own
  // bookkeeping: indexing either wastes the budget and surfaces noise as
  // search hits.
  it("skips .git and .nine directories", async () => {
    const store = await openTestStore();
    const root = tempDir();
    writeWS(root, ".git/COMMIT_EDITMSG", "secret commit subject\n");
    writeWS(root, ".nine/trash/20260920T101010Z-aaaa/old.md", "secret trashed text\n");
    writeWS(root, "kept.md", "ordinary text\n");

    const sc = newTestScanner(store, root);
    await sc.scanAll(undefined);

    const files = store.workspaceList("", "", "", 100) ?? [];
    expect(files.length).toBe(1);
    expect(files[0]!.path).toBe("kept.md");
    expect((store.workspaceSearch("secret", "", 10) ?? []).length).toBe(0);
  });

  // A repository's ignored build output is not worth indexing, and indexing
  // it pushes real files past the scan bound.
  it("honors .gitignore", async () => {
    const store = await openTestStore();
    const root = tempDir();
    writeWS(root, ".gitignore", "node_modules/\n*.log\n");
    writeWS(root, "node_modules/pkg/index.js", "ignored dependency code\n");
    writeWS(root, "debug.log", "ignored log line\n");
    writeWS(root, "src/app.js", "real source code\n");

    const sc = newTestScanner(store, root);
    await sc.scanAll(undefined);

    const paths = new Set((store.workspaceList("", "", "", 100) ?? []).map((f) => f.path));
    expect(paths.has("src/app.js")).toBe(true);
    expect(paths.has("node_modules/pkg/index.js")).toBe(false);
    expect(paths.has("debug.log")).toBe(false);
  });

  // A scan that stopped at its bound has not seen the rest of the tree, so it
  // must not conclude the files it never reached are gone.
  it("at the file limit keeps unseen rows", async () => {
    const store = await openTestStore();
    const root = tempDir();
    for (let i = 0; i < 8; i++) {
      writeWS(root, path.join("many", String.fromCharCode("a".charCodeAt(0) + i) + ".txt"), "content\n");
    }

    const full = newTestScanner(store, root);
    await full.scanAll(undefined);
    expect((store.workspaceList("", "", "", 100) ?? []).length).toBe(8);

    const limited = newWorkspaceScanner(store, root, DefaultIndexMaxFileBytes, 3, 60_000)!;
    await limited.scanAll(undefined);

    expect((store.workspaceList("", "", "", 100) ?? []).length).toBe(8);
  });

  // changed_since is how an agent asks what appeared while it was away.
  it("list changed_since", async () => {
    const store = await openTestStore();
    const root = tempDir();
    writeWS(root, "old.md", "first\n");

    const sc = newTestScanner(store, root);
    await sc.scanAll(undefined);

    // The port's timestamps are millisecond-resolution (Go's carried real
    // microseconds), so the cutoff must land strictly after the scan that
    // wrote old.md's row — a same-millisecond cutoff would include it.
    await new Promise((r) => setTimeout(r, 5));
    const cutoff = writeTime(new Date());
    await new Promise((r) => setTimeout(r, 5));

    writeWS(root, "new.md", "second\n");
    await sc.scanAll(undefined);

    const files = store.workspaceList("", "", cutoff, 100) ?? [];
    expect(files.length).toBe(1);
    expect(files[0]!.path).toBe("new.md");
  });

  // Finding a file by name is a different question from finding one by
  // content, and a role without shell cannot answer it any other way.
  it("list glob", async () => {
    const store = await openTestStore();
    const root = tempDir();
    writeWS(root, "src/api/handler.go", "package api\n");
    writeWS(root, "src/api/handler_test.go", "package api\n");
    writeWS(root, "src/worker/queue_test.go", "package worker\n");
    writeWS(root, "README.md", "docs\n");

    const sc = newTestScanner(store, root);
    await sc.scanAll(undefined);

    const files = store.workspaceList("", "*_test.go", "", 100) ?? [];
    expect(files.length).toBe(2);
    for (const f of files) {
      expect(f.path.endsWith("_test.go")).toBe(true);
    }
  });

  // Search results come back with a snippet read from the file, and the
  // backend reports what it could not look at.
  it("backend search: snippets and skips", async () => {
    const store = await openTestStore();
    const root = tempDir();
    writeWS(root, "runbook.md", "To restore prod: pg_restore from the nightly snapshot in s3://backups/pg.\n");
    writeWS(root, "huge.log", "noise\n".repeat(500));

    const sc = newWorkspaceScanner(store, root, 1024, DefaultIndexMaxFiles, 60_000)!;
    await sc.scanAll(undefined);

    const be = newWorkspaceBackend(store, sc, root)!;
    const [hits, skipped, scanned] = await be.search(undefined, "nightly snapshot", "", 10);
    expect(scanned).toBe(true);
    expect(hits.length).toBe(1);
    expect(hits[0]!.path).toBe("runbook.md");
    expect(hits[0]!.snippet).toContain("s3://backups/pg");
    expect(hits[0]!.source).toBe("workspace");
    expect(skipped).toBe(1);
  });

  // The ceiling decides what is searchable without being asked, not what is
  // reachable: naming an unindexed file searches it directly.
  it("backend direct scan of an unindexed file", async () => {
    const store = await openTestStore();
    const root = tempDir();
    const body = "filler\n".repeat(200) + "checksum mismatch record=88213\n";
    writeWS(root, "logs/import.log", body);

    const sc = newWorkspaceScanner(store, root, 64, DefaultIndexMaxFiles, 60_000)!;
    await sc.scanAll(undefined);

    const be = newWorkspaceBackend(store, sc, root)!;
    const [hits] = await be.search(undefined, "checksum", "logs/import.log", 10);
    expect(hits.length > 0).toBe(true);
    expect(hits[0]!.snippet).toContain("88213");
    // Labelled as a direct scan: it is literal and unranked, unlike an index
    // hit.
    expect(hits[0]!.source).toBe("scan");
  });

  // A search refreshes the subtree it is about to look at, so a file written
  // a moment ago by something other than Nine is already there.
  it("backend refreshes before searching", async () => {
    const store = await openTestStore();
    const root = tempDir();
    const sc = newTestScanner(store, root);
    await sc.scanAll(undefined);

    // Written after the last scan, as `shell` or a git pull would.
    writeWS(root, "fresh/notes.md", "quokka sighting confirmed\n");

    const be = newWorkspaceBackend(store, sc, root)!;
    const [hits] = await be.search(undefined, "quokka", "fresh", 10);
    expect(hits.length).toBe(1);
  });

  // list_files answers through the same backend, as JSON the tool returns.
  it("backend list", async () => {
    const store = await openTestStore();
    const root = tempDir();
    writeWS(root, "a/one.md", "one\n");
    writeWS(root, "b/two.md", "two\n");

    const sc = newTestScanner(store, root);
    await sc.scanAll(undefined);

    const be = newWorkspaceBackend(store, sc, root)!;
    const out = await be.list(undefined, "a", "", "", 50);
    const got = JSON.parse(out) as { files?: Array<{ path: string }> };
    expect(got.files?.length).toBe(1);
    expect(got.files![0]!.path).toBe("a/one.md");
  });
});

// A model passes whatever path shape it has: the /work alias, a bare
// relative path, or a trailing slash. They name the same directory.
describe("normalizeWorkspacePrefix", () => {
  it("normalizes path shapes", () => {
    const cases: Array<[in_: string, want: string]> = [
      ["", ""],
      ["/work", ""],
      ["/work/notes", "notes"],
      ["notes", "notes"],
      ["./notes", "notes"],
      ["notes/", "notes"],
      ["/work/a/b.md", "a/b.md"],
    ];
    for (const [in_, want] of cases) {
      expect(normalizeWorkspacePrefix(in_)).toBe(want);
    }
  });
});
