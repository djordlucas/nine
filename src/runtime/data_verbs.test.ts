import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import "../sqldb/index.js";
import { open as openDB } from "../sqldb/sqldb.js";
import type { Page, RunResult, Table } from "../sqldb/browse.js";
import {
  DatabaseInsert,
  DatabaseRows,
  DatabaseRun,
  DatabaseTables,
  DatabaseUpdate,
  WorkspaceDelete,
  WorkspaceList,
  WorkspaceRead,
  WorkspaceWrite,
  type WorkspaceEntry,
  type WorkspaceFile,
  type WorkspaceListing,
} from "../protocol/types.js";
import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import { dial, makeFactory, seqProvider, startDaemon } from "./harness.test.js";
import { WorkspaceTrashDir, prepareWorkspaceState } from "./workspace_trash.js";
import "./index.js";

// Port of internal/runtime/data_verbs_test.go.

// dataHarness is a daemon with a workspace and a database, as the web UI's
// Data section reaches them.
async function dataHarness(): Promise<[string, string]> {
  const store = await openTestStore();
  const db = await openDB(path.join(mkdtempSync(path.join(tmpdir(), "nine-db-")), "database.sqlite"), {});
  const root = mkdtempSync(path.join(tmpdir(), "nine-ws-"));
  await prepareWorkspaceState(root);
  const [d, sock] = await startDaemon(makeFactory(seqProvider([])), null, null);
  d.configureMemory(store);
  d.configureWorkspace(root);
  d.configureDatabase(db);
  return [root, sock];
}

describe("workspace over the wire", () => {
  // The operator lists, reads, writes and deletes workspace files; a replaced
  // or deleted file goes to the trash, a stale version is refused, and Nine's
  // own state is neither listed nor reachable.
  it("covers the operator's file verbs", async () => {
    const [root, sock] = await dataHarness();
    const c = await dial(sock);

    const e = await c.workspace<WorkspaceEntry>(WorkspaceWrite, { path: "notes/today.md", content: Buffer.from("one").toString("base64") });
    expect(e.path).toBe("notes/today.md");
    expect(e.bytes).toBe(3);
    expect(e.version ?? "").not.toBe("");
    expect(e.trashed ?? "").toBe("");

    const ls = await c.workspace<WorkspaceListing>(WorkspaceList, {});
    expect(ls.entries.length).toBe(1);
    expect(ls.entries[0]!.name).toBe("notes");
    expect(ls.entries[0]!.dir).toBe(true);

    const f = await c.workspace<WorkspaceFile>(WorkspaceRead, { path: "/notes/today.md" });
    expect(Buffer.from(f.content, "base64").toString()).toBe("one");
    expect(f.version).toBe(e.version);

    const e2 = await c.workspace<WorkspaceEntry>(WorkspaceWrite, {
      path: "notes/today.md",
      content: Buffer.from("two!").toString("base64"),
      if_version: f.version,
    });
    expect(e2.trashed ?? "").not.toBe("");
    const old = readFileSync(path.join(root, WorkspaceTrashDir, e2.trashed!, "notes/today.md"), "utf8");
    expect(old).toBe("one");
    await expect(
      c.workspace<WorkspaceEntry>(WorkspaceWrite, { path: "notes/today.md", content: Buffer.from("x").toString("base64"), if_version: f.version }),
    ).rejects.toThrow(/changed since it was read/);

    for (const p of [".nine/trash", "../outside", "notes/../../outside"]) {
      await expect(c.workspace<WorkspaceListing>(WorkspaceList, { path: p }), p).rejects.toThrow();
    }
    await expect(c.workspace<WorkspaceEntry>(WorkspaceWrite, { path: "spill/x", content: Buffer.from("x").toString("base64") })).rejects.toThrow();
    // A link out of the workspace is neither listed nor followed.
    symlinkSync(mkdtempSync(path.join(tmpdir(), "nine-escape-")), path.join(root, "escape"));
    await expect(c.workspace<WorkspaceEntry>(WorkspaceWrite, { path: "escape/x", content: Buffer.from("x").toString("base64") })).rejects.toThrow();

    await expect(c.workspace<WorkspaceEntry>(WorkspaceDelete, { path: "notes" })).rejects.toThrow(/not empty/);
    const del = await c.workspace<WorkspaceEntry>(WorkspaceDelete, { path: "notes/today.md" });
    expect(del.trashed ?? "").not.toBe("");
    await c.workspace<WorkspaceEntry>(WorkspaceDelete, { path: "notes" });
    await expect(c.workspace<WorkspaceFile>(WorkspaceRead, { path: "notes/today.md" })).rejects.toThrow(/not found/);
  }, 20_000);
});

describe("database over the wire", () => {
  // The operator lists tables, edits a row and runs a statement; the store is
  // not among the tables.
  it("covers the operator's database verbs", async () => {
    const [, sock] = await dataHarness();
    const c = await dial(sock);

    const run0 = await c.database<import("../sqldb/browse.js").RunResult>(DatabaseRun, { sql: "CREATE TABLE seen (url TEXT, n INTEGER)" });
    expect(run0.write).toBe(true);
    const run1 = await c.database<import("../sqldb/browse.js").RunResult>(DatabaseInsert, { table: "seen", values: { url: "a", n: 7 } });
    expect(run1.changes).toBe(1);
    const tables = await c.database<{ tables: Table[] }>(DatabaseTables, {});
    expect(tables.tables.length).toBe(1);
    expect(tables.tables[0]!.name).toBe("seen");
    expect(tables.tables[0]!.rows).toBe(1);
    await c.database<import("../sqldb/browse.js").RunResult>(DatabaseUpdate, { table: "seen", rowid: 1, values: { n: 8 } });
    const page = await c.database<Page>(DatabaseRows, { table: "seen" });
    expect(page.rows.length).toBe(1);
    expect(page.rows[0]![1]).toBe(8);
    expect(page.rowids![0]).toBe(1);
    // A whole number is stored as an integer, not 8.0.
    const run2 = await c.database<import("../sqldb/browse.js").RunResult>(DatabaseRun, { sql: "SELECT typeof(n) FROM seen" });
    expect(run2.rows[0]![0]).toBe("integer");
    await expect(c.database<import("../sqldb/browse.js").RunResult>(DatabaseRun, { sql: "ATTACH DATABASE ':memory:' AS o" })).rejects.toThrow();
  }, 20_000);
});
