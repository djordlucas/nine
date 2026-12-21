import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import "./skills.js";
import type { Skill } from "./skills.js";

// Port of internal/memory/skills_test.go.
describe("skill upsert, get, list, delete", () => {
  it("round-trips, upserts by name, filters by source and deletes", async () => {
    const store = await openTestStore();

    // Missing skill → not found.
    const [, ok0] = store.skillGet("nope");
    expect(ok0).toBe(false);

    const sk: Skill = {
      name: "git-workflow",
      description: "how to branch and commit",
      tags: ["git", "vcs"],
      content: "# Git\n...",
      source: "builtin",
    };
    store.skillUpsert(sk);
    const [got, ok] = store.skillGet("git-workflow");
    expect(ok).toBe(true);
    expect(got.description).toBe(sk.description);
    expect(got.tags).toHaveLength(2);
    expect(got.source).toBe("builtin");

    // Upsert replaces by name.
    store.skillUpsert({ ...sk, description: "updated" });
    expect(store.skillGet("git-workflow")[0].description).toBe("updated");

    // A second, agent-sourced skill; skillNamesBySource filters by source.
    store.skillUpsert({ name: "my-note", description: "", tags: null, source: "agent" });
    const builtin = store.skillNamesBySource("builtin")!;
    expect(builtin).toHaveLength(1);
    expect(builtin[0]).toBe("git-workflow");
    expect(store.skillList()).toHaveLength(2);

    // Delete removes one.
    store.skillDelete("my-note");
    expect(store.skillGet("my-note")[1]).toBe(false);
  });
});
