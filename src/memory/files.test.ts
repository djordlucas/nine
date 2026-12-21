import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import "./files.js";

describe("file store", () => {
  it("full-text search finds and re-indexes on update", async () => {
    const store = await openTestStore();
    store.fileStore("notes/db.md", "PostgreSQL is a powerful relational database engine");
    store.fileStore("notes/cats.md", "cats are small furry animals");

    const res = store.fileSearchText("database", 10) ?? [];
    expect(res).toHaveLength(1);
    expect(res[0]!.path).toBe("notes/db.md");
    expect(res[0]!.snippet).toContain("["); // highlighted
    expect(res[0]!.snippet).toContain("]");

    // Updating content re-derives the full-text index (via the update
    // trigger).
    store.fileStore("notes/cats.md", "cats enjoy a good database of napping spots");
    const after = store.fileSearchText("database", 10) ?? [];
    expect(after).toHaveLength(2);
  });
});
