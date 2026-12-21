import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import type { Store } from "./db.js";
import type { SessionEvent } from "./events.js";
import "./kv.js";
import "./files.js";
import "./vectors.js";
import "./conversations.js";
import "./goals.js";
import "./skills.js";
import "./related.js";
import "./events.js";

// Port of internal/memory/sqlite_invariants_test.go.
//
// storedTimeRE is the shape every timestamp nine writes must have:
// fixed-width RFC3339 UTC microseconds.
const storedTimeRE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

// rawColumn reads a single column, the RawColumn test helper's equivalent:
// assert on what is physically stored rather than on a typed accessor.
function rawColumn(store: Store, query: string): string[] {
  const rows = store.db.query(query);
  const out: string[] = [];
  while (rows.next()) {
    const [v] = rows.scan() as [string];
    out.push(v);
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return out;
}

describe("stored timestamp shape", () => {
  it("is fixed-width RFC3339 UTC microseconds everywhere", async () => {
    const store = await openTestStore();

    // One write through each domain that stamps a timestamp.
    store.set("k", "v");
    store.fileStore("notes/a.md", "body");
    store.vectorStore("v1", "ns", "key", [1, 0]);
    store.conversationCreate("c1");
    store.conversationUpdateHistory("c1", []);
    store.goalCreate("g1", "desc", "", "");
    store.goalUpdateStatus("g1", "done");
    store.skillUpsert({ name: "s1", description: "d", tags: null, source: "" });
    store.relatedSessionAdd("a1", "a2", 0.9);
    const ev: SessionEvent = { agent_id: "a1", turn: 1, span_id: "s", type: "turn_start" };
    store.sessionEventsAppend([ev]);

    // Every timestamp column that a write path populates.
    const columns: Array<[string, string]> = [
      ["kv", "updated_at"],
      ["files", "stored_at"],
      ["vectors", "stored_at"],
      ["conversations", "created_at"],
      ["conversations", "updated_at"],
      ["goals", "created_at"],
      ["goals", "updated_at"],
      ["skills", "updated_at"],
      ["related_sessions", "updated_at"],
      ["session_events", "ts"],
    ];
    for (const [table, column] of columns) {
      const vals = rawColumn(store, `SELECT ${column} FROM ${table}`);
      expect(vals.length, `${table}.${column}`).toBeGreaterThan(0);
      for (const v of vals) {
        expect(v, `${table}.${column} = ${v}`).toMatch(storedTimeRE);
      }
    }
  });

  it("is matched by the DDL default", async () => {
    const store = await openTestStore();
    // Insert without supplying the timestamp, so the DDL default fires.
    store.db.exec(`INSERT INTO kv(key, value) VALUES('defaulted','v')`);
    const vals = rawColumn(store, `SELECT updated_at FROM kv WHERE key = 'defaulted'`);
    expect(vals).toHaveLength(1);
    expect(vals[0]).toMatch(storedTimeRE);
  });
});

describe("file retention actually deletes", () => {
  it("matches stored timestamps with a non-zero count", async () => {
    const store = await openTestStore();
    store.fileStore("spill/old.md", "stale");
    // Backdate it well past the retention window.
    const old = new Date(Date.now() - 48 * 3_600_000).toISOString().replace(/\.(\d{3})Z$/, ".$1000Z");
    store.db.exec(`UPDATE files SET stored_at = ? WHERE path = ?`, old, "spill/old.md");
    store.fileStore("spill/fresh.md", "keep");

    const n = store.fileDeleteOlderThan("spill/", 3_600_000);
    expect(n).toBe(1);
    const paths = store.fileList("spill/")!;
    expect(paths).toEqual(["spill/fresh.md"]);
  });
});

describe("time argument guard", () => {
  it("throws loudly when a Date is bound", async () => {
    const store = await openTestStore();
    expect(() => store.db.exec(`SELECT 1 WHERE ? > ''`, new Date())).toThrow(/writeTime/);
  });
});

describe("session event seq is never reused", () => {
  it("advances past the high-water mark across deletes", async () => {
    const store = await openTestStore();

    const evs: SessionEvent[] = [];
    for (let turn = 1; turn <= 5; turn++) {
      evs.push({ agent_id: "a1", turn, span_id: "s", type: "turn_end", payload: {} });
    }
    store.sessionEventsAppend(evs);
    const before = store.sessionEventsByAgent("a1")!;
    expect(before).toHaveLength(5);
    const maxSeq = before[before.length - 1]!.seq!;

    // Scrub away everything but the last turn, then delete the rest: what
    // matters is that the high-water mark survives deletes.
    store.sessionEventsScrub(1, 0);
    store.db.exec(`DELETE FROM session_events`);

    store.sessionEventsAppend([{ agent_id: "a1", turn: 99, span_id: "s", type: "turn_end", payload: {} }]);
    const after = store.sessionEventsByAgent("a1")!;
    expect(after).toHaveLength(1);
    expect(after[0]!.seq!).toBeGreaterThan(maxSeq);
  });
});

describe("vector round-trip precision", () => {
  it("survives storage exactly and filters mismatched dimensions", async () => {
    const store = await openTestStore();
    store.vectorStore("v-near", "ns", "near", [1, 0, 0]);
    store.vectorStore("v-far", "ns", "far", [0, 1, 0]);
    // A different dimensionality must be excluded, not crash the scan.
    store.vectorStore("v-other", "ns", "other", [1, 0]);

    const hits = store.vectorQuery("ns", [1, 0, 0], 5)!;
    expect(hits).toHaveLength(2);
    expect(hits[0]!.key).toBe("near");
    expect(hits[0]!.score).toBeGreaterThan(0.999);
    expect(hits[1]!.score).toBeLessThan(0.001);
  });
});

describe("file store strips NUL bytes", () => {
  it("truncates at the NUL but preserves the text past it", async () => {
    const store = await openTestStore();
    store.fileStore("spill/nul.txt", "before\x00after");
    const [slice, found] = store.fileFetchRange("spill/nul.txt", 0, 0);
    expect(found).toBe(true);
    expect(slice.content).not.toContain("\x00");
    expect(slice.content).toContain("after");
    expect(slice.total).toBe([...slice.content].length);
  });
});
