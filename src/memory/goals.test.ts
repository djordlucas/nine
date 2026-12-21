import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import "./goals.js";

// Port of internal/memory/goals_test.go.
describe("goal create, get, update", () => {
  it("round-trips, defaults to active and derives the subtree", async () => {
    const store = await openTestStore();

    // Missing goal → null.
    expect(store.goalGet("nope")).toBeNull();

    store.goalCreate("g1", "monitor the repo", "conv1", "conversation");
    const g = store.goalGet("g1")!;
    expect(g.description).toBe("monitor the repo");
    expect(g.parent_id).toBe("conv1");
    expect(g.parent_type).toBe("conversation");
    expect(g.status).toBe("active");
    expect(g.subtree ?? []).toHaveLength(0);

    store.goalUpdateStatus("g1", "done");
    store.goalUpdateDescription("g1", "monitor + triage");
    // Children are created as goals with parent_id, which is the authoritative edge.
    store.goalCreate("sub-goal-A", "first child", "g1", "goal");
    store.goalCreate("task-B", "second child", "g1", "goal");

    const after = store.goalGet("g1")!;
    expect(after.status).toBe("done");
    expect(after.description).toBe("monitor + triage");
    expect(after.subtree).toEqual(["sub-goal-A", "task-B"]);

    // A child's own subtree is empty, and it is not confused for its parent's.
    const child = store.goalGet("sub-goal-A")!;
    expect(child.subtree ?? []).toHaveLength(0);
    expect(child.parent_id).toBe("g1");
  });

  it("derives the subtree from parent_id, direct children only", async () => {
    const store = await openTestStore();
    store.goalCreate("root", "root goal", "", "");
    for (const id of ["c1", "c2", "c3"]) {
      store.goalCreate(id, `child ${id}`, "root", "goal");
    }
    // A grandchild belongs to its own parent, not the root.
    store.goalCreate("gc1", "grandchild", "c1", "goal");

    const root = store.goalGet("root")!;
    expect(root.subtree).toHaveLength(3);
    for (const id of root.subtree!) {
      expect(id).not.toBe("gc1");
    }

    const c1 = store.goalGet("c1")!;
    expect(c1.subtree).toEqual(["gc1"]);

    expect(store.goalListChildren("root")).toHaveLength(3);
    expect(store.goalListChildren("no-such-goal") ?? []).toHaveLength(0);
  });

  it("lists all goals", async () => {
    const store = await openTestStore();
    expect(store.goalList() ?? []).toHaveLength(0);
    store.goalCreate("a", "A", "", "");
    store.goalCreate("b", "B", "", "");
    expect(store.goalList()).toHaveLength(2);
  });

  it("deletes the whole subtree, goal first then by depth", async () => {
    const store = await openTestStore();
    // root ─ child ─ grandchild, plus an unrelated goal that must survive.
    store.goalCreate("root", "root", "conv1", "conversation");
    store.goalCreate("child", "child", "root", "goal");
    store.goalCreate("grandchild", "grandchild", "child", "goal");
    store.goalCreate("other", "other", "conv1", "conversation");

    const ids = store.goalDelete("root")!;
    expect(ids).toEqual(["root", "child", "grandchild"]);
    const goals = store.goalList()!;
    expect(goals).toHaveLength(1);
    expect(goals[0]!.id).toBe("other");

    // A missing id is not an error; the caller decides what it means.
    expect(store.goalDelete("nope") ?? []).toHaveLength(0);
  });
});
