import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import { ftsQuery } from "./fts.js";
import "./files.js";

// Port of internal/memory/fts_test.go.
//
// The Postgres full-text search this replaced accepted literally any string.
// FTS5's MATCH parser errors on input a model produces routinely; these are
// the shapes that used to be free and must stay free.
const ftsHostileInputs = [
  "",
  " ",
  "\"",
  "\"\"",
  "\"unterminated",
  'a" OR "b',
  "*",
  "*foo",
  "AND",
  "a AND",
  "OR OR OR",
  "NOT",
  "NEAR",
  "NEAR(a b)",
  "((",
  ")",
  "a:b",
  "nosuchcolumn:value",
  "^",
  "^a",
  "-",
  "- -",
  "--",
  "{}",
  "a AND (b OR",
  "😀",
  '"" ""',
  ". , ; !",
  "\"".repeat(50),
];

describe("file search text never errors", () => {
  it("yields no results, never an error, on hostile input", async () => {
    const store = await openTestStore();
    store.fileStore("notes/db.md", "PostgreSQL is a relational database engine");

    for (const input of ftsHostileInputs) {
      expect(() => store.fileSearchText(input, 5), JSON.stringify(input)).not.toThrow();
      expect(() => store.fileSearchTextScoped(input, "notes/", 5), JSON.stringify(input)).not.toThrow();
    }
  });

  it("keeps the websearch-compatible reading", () => {
    const tests: Array<[string, string, string]> = [
      ["bare words are ANDed", "alpha beta", `"alpha" AND "beta"`],
      ["quoted phrase stays one term", `"alpha beta"`, `"alpha beta"`],
      ["or joins neighbours", "alpha or beta", `"alpha" OR "beta"`],
      ["OR is case-insensitive", "alpha OR beta", `"alpha" OR "beta"`],
      ["leading dash excludes", "alpha -beta", `"alpha" NOT "beta"`],
      ["operators inside a term are inert", "a*b", `"a*b"`],
      ["a quote splits a term, as websearch did", 'say"hi', `"say" AND "hi"`],
      ["quoted or is a literal word", 'alpha "or" beta', `"alpha" AND "or" AND "beta"`],
      ["unsearchable input yields nothing", ". , ;", ""],
      ["pure negation yields nothing", "-alpha", ""],
      ["dangling or is dropped", "alpha or", `"alpha"`],
      ["leading or is dropped", "or alpha", `"alpha"`],
    ];
    for (const [name, input, want] of tests) {
      expect(ftsQuery(input), name).toBe(want);
    }
  });

  it("finds, snippets and scopes on the happy path", async () => {
    const store = await openTestStore();
    store.fileStore("notes/db.md", "PostgreSQL is a powerful relational database engine");
    store.fileStore("spill/other.md", "the database of cats is unrelated");

    const hits = store.fileSearchText("database", 10)!;
    expect(hits).toHaveLength(2);
    expect(hits[0]!.snippet).toContain("[");
    expect(hits[0]!.snippet).toContain("]");

    const scoped = store.fileSearchTextScoped("database", "notes/", 10)!;
    expect(scoped).toHaveLength(1);
    expect(scoped[0]!.path).toBe("notes/db.md");
  });

  it("stems, so a plural finds the singular", async () => {
    const store = await openTestStore();
    store.fileStore("notes/db.md", "a relational database engine");

    expect(store.fileSearchText("databases", 5)).toHaveLength(1);
  });

  it("retracts index entries on overwrite and delete", async () => {
    const store = await openTestStore();
    store.fileStore("notes/a.md", "original kangaroo content");

    // Overwrite: the old term must stop matching and the new one start.
    store.fileStore("notes/a.md", "replaced platypus content");
    expect(store.fileSearchText("kangaroo", 5) ?? []).toHaveLength(0);
    expect(store.fileSearchText("platypus", 5)).toHaveLength(1);

    // Delete: the retention sweep removes rows with a bare DELETE, so the
    // delete trigger is the only thing keeping the index honest.
    store.db.exec(`DELETE FROM files WHERE path = ?`, "notes/a.md");
    expect(store.fileSearchText("platypus", 5) ?? []).toHaveLength(0);
  });
});
