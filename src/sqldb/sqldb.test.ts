import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { open, type Options } from "./sqldb.js";

async function openTest(o: Options = {}): Promise<{ d: Awaited<ReturnType<typeof open>>; cleanup: () => void }> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nine-sqldb-test-"));
  const d = await open(path.join(dir, "database.sqlite"), o);
  return {
    d,
    cleanup: () => {
      d.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("DB", () => {
  it("the authorizer denies statements with the action named", async () => {
    const t = await openTest();
    try {
      await t.d.exec(undefined, "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)");
      await expect(t.d.exec(undefined, "ATTACH DATABASE ':memory:' AS other")).rejects.toThrow(/denied: attach/);
    } finally {
      t.cleanup();
    }
  });

  it("writes are allowed on its own tables and summarized by kind and table", async () => {
    const t = await openTest();
    try {
      const steps: Array<[string, [string, string] | null]> = [
        ["CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT)", ["create table", "notes"]],
        ["CREATE INDEX notes_body ON notes(body)", ["create index", "notes"]],
        ["INSERT INTO notes(body) VALUES ('a'), ('b')", ["insert into", "notes"]],
        ["UPDATE notes SET body = 'c' WHERE id = 1", ["update", "notes"]],
        ["ALTER TABLE notes ADD COLUMN at TEXT", ["alter table", "notes"]],
        ["CREATE VIRTUAL TABLE search USING fts5(body)", null],
        ["DELETE FROM notes WHERE id = 2", ["delete from", "notes"]],
      ];
      for (const [sql, want] of steps) {
        const r = await t.d.exec(undefined, sql);
        if (want !== null) {
          expect(r.writes[0]).toEqual({ kind: want[0], table: want[1] });
        }
      }
      const res = await t.d.query(undefined, "SELECT id, body FROM notes ORDER BY id");
      expect(res.rows).toHaveLength(1);
      expect(res.rows[0]?.[1]).toBe("c");
      await expect(t.d.query(undefined, "PRAGMA table_info(notes)")).resolves.toBeTruthy();
    } finally {
      t.cleanup();
    }
  });

  it("denied statements are refused with a reason", async () => {
    const t = await openTest();
    try {
      await t.d.exec(undefined, "CREATE TABLE notes (body TEXT)");
      const denials: Array<[string, RegExp]> = [
        ["ATTACH DATABASE '/tmp/x.db' AS x", /denied: attach/],
        ["BEGIN", /denied: transaction/],
        ["SAVEPOINT s", /denied: savepoint/],
        ["PRAGMA writable_schema = ON", /denied: pragma writable_schema/],
        ["PRAGMA max_page_count = 1000000", /denied: pragma max_page_count/],
        ["CREATE TEMP TABLE t (x)", /denied: creating temp objects/],
        ["SELECT load_extension('x')", /denied: function load_extension/],
        ["UPDATE sqlite_master SET sql = ''", /may not be modified/],
        ["VACUUM INTO '/tmp/copy.db'", /denied/],
        ["CREATE VIRTUAL TABLE v USING rtree(i)", /denied: create virtual table v/],
      ];
      for (const [sql, want] of denials) {
        await expect(t.d.exec(undefined, sql)).rejects.toThrow(want);
      }
      // sql_query's policy is read-only: a write refused there points to exec().
      for (const sql of ["INSERT INTO notes VALUES ('x')", "CREATE TABLE t2 (x)", "DROP TABLE notes"]) {
        await expect(t.d.query(undefined, sql)).rejects.toThrow(/only read[\s\S]*exec\(\)/);
      }
      // What no policy allows keeps the general reason, through query() too.
      await expect(t.d.query(undefined, "ATTACH DATABASE ':memory:' AS x")).rejects.toThrow(
        /denied: attach is not allowed/,
      );
    } finally {
      t.cleanup();
    }
  });

  it("enforces the size quota and the statement time limit", async () => {
    const t = await openTest({ maxMB: 1, timeoutMs: 60_000 });
    try {
      await t.d.exec(undefined, "CREATE TABLE blobs (b BLOB)");
      await expect(
        t.d.exec(
          undefined,
          "INSERT INTO blobs SELECT randomblob(100000) FROM (WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 50) SELECT i FROM n)",
        ),
      ).rejects.toThrow(/size limit of 1 MB/);
    } finally {
      t.cleanup();
    }
    const t2 = await openTest({ timeoutMs: 1 });
    try {
      // Go cancels mid-statement; the TS port checks the deadline when the
      // statement returns, so the fixture is finite-but-slow rather than the
      // Go test's infinite recursion (which would never return here).
      await expect(
        t2.d.query(
          undefined,
          "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 400000) SELECT count(*) FROM n",
        ),
      ).rejects.toThrow(/longer than/);
    } finally {
      t2.cleanup();
    }
  });
});
