import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import "./files.js";

// Port of internal/memory/files_range_test.go.
describe("file fetch range windows", () => {
  it("serves head, middle, clamped and character-oriented windows", async () => {
    const store = await openTestStore();
    const content = "0123456789abcdefghij"; // 20 chars
    store.fileStore("big.txt", content);

    const cases: Array<[string, number, number, string, number]> = [
      ["head", 0, 5, "01234", 5],
      ["middle", 10, 5, "abcde", 5],
      ["limit past end clamps", 15, 100, "fghij", 5],
      ["limit zero reads to end", 12, 0, "cdefghij", 8],
      ["negative offset clamps to 0", -7, 4, "0123", 4],
      ["offset past end is empty, not an error", 500, 10, "", 0],
    ];
    for (const [name, offset, limit, want, wantChars] of cases) {
      const [got, found] = store.fileFetchRange("big.txt", offset, limit);
      expect(found, name).toBe(true);
      expect(got.content, name).toBe(want);
      expect(got.chars, name).toBe(wantChars);
      expect(got.total, name).toBe(content.length);
    }
  });

  it("paging one window at a time reassembles the file exactly", async () => {
    const store = await openTestStore();
    const content = "abcdefghij".repeat(500); // 5000 chars
    store.fileStore("spill/a1/tool-01.txt", content);

    let b = "";
    for (let offset = 0; ; offset += 700) {
      const [slice, found] = store.fileFetchRange("spill/a1/tool-01.txt", offset, 700);
      expect(found).toBe(true);
      if (slice.chars === 0) break;
      b += slice.content;
    }
    expect(b).toBe(content);
  });

  it("offsets are characters, never splitting a multi-byte rune", async () => {
    const store = await openTestStore();
    store.fileStore("uni.txt", "héllo wörld"); // 11 chars, 13 bytes

    const [got, found] = store.fileFetchRange("uni.txt", 0, 5);
    expect(found).toBe(true);
    expect(got.content).toBe("héllo");
    expect(got.total).toBe(11);
  });

  it("reports not-found without an error", async () => {
    const store = await openTestStore();
    const [, found] = store.fileFetchRange("nope.txt", 0, 10);
    expect(found).toBe(false);
  });
});

describe("file search text scoped", () => {
  it("narrows by directory prefix and exact path, and excludes outside the scope", async () => {
    const store = await openTestStore();
    store.fileStore("spill/a1/http-01.txt", "the deployment failed with a timeout error");
    store.fileStore("spill/a2/http-02.txt", "another deployment succeeded cleanly");
    store.fileStore("notes/deploy.md", "deployment notes for the platform");

    expect(store.fileSearchTextScoped("deployment", "", 10)).toHaveLength(3);

    // A directory prefix narrows to a session's spills.
    expect(store.fileSearchTextScoped("deployment", "spill/", 10)).toHaveLength(2);

    // An exact path narrows to one large output — the spill-reading case.
    const one = store.fileSearchTextScoped("timeout", "spill/a1/http-01.txt", 10)!;
    expect(one).toHaveLength(1);
    expect(one[0]!.path).toBe("spill/a1/http-01.txt");

    // The scope must exclude, not merely rank.
    expect(store.fileSearchTextScoped("timeout", "notes/", 10) ?? []).toHaveLength(0);
  });

  it("scoped JSON search includes only in-scope hits", async () => {
    const store = await openTestStore();
    store.fileStore("spill/a1/x.txt", "a rare pangolin sighting");
    store.fileStore("notes/y.md", "another rare pangolin");

    const out = store.fileSearchTextJSON("pangolin", "spill/", 10);
    expect(out).toContain("spill/a1/x.txt");
    expect(out).not.toContain("notes/y.md");
  });
});

describe("file delete older than", () => {
  it("sweeps only the prefix, only old files, and rejects footgun arguments", async () => {
    const store = await openTestStore();
    store.fileStore("spill/a1/fresh.txt", "keep me");
    store.fileStore("notes/keep.md", "not a spill");

    // Nothing is old enough yet.
    expect(store.fileDeleteOlderThan("spill/", 3_600_000)).toBe(0);

    // A zero/negative age would delete everything; rejected.
    expect(() => store.fileDeleteOlderThan("spill/", 0)).toThrow();
    // An empty prefix must never be able to clear the store.
    expect(() => store.fileDeleteOlderThan("", 3_600_000)).toThrow();

    // With an effectively zero cutoff, the spill goes and the note stays. The
    // 1ms age needs the row to be at least a millisecond old: on a fast host
    // the store and the sweep land in the same millisecond, so let time pass.
    await new Promise((r) => setTimeout(r, 5));
    expect(store.fileDeleteOlderThan("spill/", 1)).toBe(1);
    const [, found] = store.fileFetch("notes/keep.md");
    expect(found).toBe(true);
  });
});
