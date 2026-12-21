import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import "./browse.js";
import { open } from "./sqldb.js";

async function openTest() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nine-sqldb-browse-"));
  const d = await open(path.join(dir, "database.sqlite"), {});
  return {
    d,
    cleanup: () => {
      d.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("operator browsing", () => {
  it("lists tables, pages rows, and edits one row at a time", async () => {
    const t = await openTest();
    try {
      for (const q of [
        "CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL, n INTEGER DEFAULT 0)",
        "CREATE TABLE pairs (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID",
        "CREATE VIEW bodies AS SELECT body FROM notes",
        "CREATE VIRTUAL TABLE search USING fts5(body)",
      ]) {
        await t.d.exec(undefined, q);
      }
      const tables = await t.d.tables(undefined);
      const got = new Map(tables.map((tb) => [tb.name, tb]));
      expect(got.size).toBe(4);
      expect(got.get("notes")?.rowid).toBe(true);
      expect(got.get("pairs")?.rowid).toBe(false);
      expect(got.get("bodies")?.kind).toBe("view");
      expect(got.get("search")?.kind).toBe("virtual");

      const c = got.get("notes")?.columns ?? [];
      expect(c).toHaveLength(3);
      expect(c[0]?.pk).toBe(1);
      expect(c[1]?.not_null).toBe(true);
      expect(c[2]?.default).toBeDefined();

      for (const body of ["a", "b", "c"]) {
        await t.d.insertRow(undefined, "notes", { body });
      }
      const p = await t.d.rows(undefined, "notes", 1, 1);
      expect(p.total).toBe(3);
      expect(p.rows).toHaveLength(1);
      expect(p.rowids?.[0]).toBe(2);
      expect(p.rows[0]?.[1]).toBe("b");
      expect(p.columns[0]).toBe("id");

      const r = await t.d.updateRow(undefined, "notes", 2, { body: "B", n: "7" });
      expect(r.changes).toBe(1);
      expect(r.writes[0]?.kind).toBe("update");
      await t.d.deleteRow(undefined, "notes", 1);
      const p2 = await t.d.rows(undefined, "notes", 0, 10);
      expect(p2.rows).toHaveLength(2);
      expect(p2.rows[0]?.[1]).toBe("B");
      expect(p2.rows[0]?.[2]).toBe(7);

      await expect(t.d.rows(undefined, "sqlite_schema", 0, 1)).rejects.toThrow(/table not found/);
      await expect(t.d.insertRow(undefined, "notes", { nope: 1 })).rejects.toThrow(/no column nope/);
      await expect(t.d.deleteRow(undefined, "pairs", 1)).rejects.toThrow(/has no rowid/);
    } finally {
      t.cleanup();
    }
  });
});

describe("run", () => {
  it("reads with the read policy and writes with a program's", async () => {
    const t = await openTest();
    try {
      const r = await t.d.run(undefined, "CREATE TABLE t (x)");
      expect(r.write).toBe(true);
      const r2 = await t.d.run(undefined, "INSERT INTO t VALUES (?), (?)", 1, 2);
      expect(r2.changes).toBe(2);
      // A statement that writes no rows reports none, not the previous one's.
      const r3 = await t.d.run(undefined, "CREATE INDEX t_x ON t(x)");
      expect(r3.changes).toBe(0);
      expect(r3.last_insert_rowid ?? 0).toBe(0);
      const r4 = await t.d.run(undefined, "SELECT x FROM t ORDER BY x");
      expect(r4.write).toBe(false);
      expect(r4.rows).toHaveLength(2);
      await expect(t.d.run(undefined, "ATTACH DATABASE ':memory:' AS o")).rejects.toThrow(/denied: attach/);
    } finally {
      t.cleanup();
    }
  });
});
