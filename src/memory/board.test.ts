import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import { BoardCancelled, BoardDone, BoardFailed, BoardQueued, BoardRunning, type BoardTaskPatch } from "./board.js";
import "./board.js";

// Port of internal/memory/board_test.go.
describe("board task CRUD", () => {
  it("creates, lists, claims, finishes, cancels, updates and deletes", async () => {
    const store = await openTestStore();

    // Create requires a title.
    expect(() => store.boardTaskCreate("  ", "spec", "conv1", "", "", 0, 0)).toThrow();

    const t1 = store.boardTaskCreate("Fix the queue", "investigate INC-1", "conv1", "", "", 0, 0);
    expect(t1.status).toBe(BoardQueued);
    expect(t1.posted_by).toBe("conv1");
    expect(t1.id).not.toBe("");
    const t2 = store.boardTaskCreate("Write the report", "", "conv1", "", "", 0, 0);

    // List: newest first, status filter.
    const all = store.boardTaskList("", 0, 0)!;
    expect(all).toHaveLength(2);
    expect(all[0]!.id).toBe(t2.id);
    expect(store.boardTaskList(BoardQueued, 0, 0)).toHaveLength(2);
    expect(() => store.boardTaskList("bogus", 0, 0)).toThrow();

    // Get: unknown id is found=false.
    expect(store.boardTaskGet("task_nope")[1]).toBe(false);

    // Claim is atomic: first claimant wins, second is refused.
    const [c1, ok1] = store.boardTaskClaim(t1.id, "worker-a");
    expect(ok1).toBe(true);
    expect(c1.status).toBe(BoardRunning);
    expect(c1.claimed_by).toBe("worker-a");
    expect(store.boardTaskClaim(t1.id, "worker-b")[1]).toBe(false);

    // Only the claimant can finish; wrong claimant refused.
    expect(store.boardTaskFinish(t1.id, "worker-b", BoardDone, "ok")[1]).toBe(false);
    const [fin, okf] = store.boardTaskFinish(t1.id, "worker-a", BoardDone, "all fixed");
    expect(okf).toBe(true);
    expect(fin.status).toBe(BoardDone);
    expect(fin.result).toBe("all fixed");
    expect(fin.finished_at ?? "").not.toBe("");

    // A done task cannot be claimed or cancelled.
    expect(store.boardTaskClaim(t1.id, "worker-c")[1]).toBe(false);
    expect(store.boardTaskCancel(t1.id)[1]).toBe(false);

    // Cancel a queued task.
    const [cx, okc] = store.boardTaskCancel(t2.id);
    expect(okc).toBe(true);
    expect(cx.status).toBe(BoardCancelled);

    // Update: patch fields, validate status, unknown id refused.
    const title = "Fix the queue (urgent)";
    const [upd, oku] = store.boardTaskUpdate(t2.id, { title });
    expect(oku).toBe(true);
    expect(upd.title).toBe(title);
    expect(() => store.boardTaskUpdate(t2.id, { status: "bogus" })).toThrow();
    expect(store.boardTaskUpdate("task_nope", { title })[1]).toBe(false);

    // Delete.
    expect(store.boardTaskDelete(t2.id)).toBe(true);
    expect(store.boardTaskDelete(t2.id)).toBe(false);
  });
});

describe("board task admission helpers", () => {
  it("count open and find alike see only queued/running rows", async () => {
    const store = await openTestStore();

    const a = store.boardTaskCreate("Same", "same spec", "conv1", "", "", 0, 0);
    // Creating a duplicate row is allowed at store level; the guard is findAlike.
    store.boardTaskCreate("Same", "same spec", "conv1", "", "", 0, 0);

    expect(store.boardTaskCountOpen("conv1")).toBe(2);
    expect(store.boardTaskFindAlike("conv1", "Same", "same spec")[1]).toBe(true);
    expect(store.boardTaskFindAlike("conv2", "Same", "same spec")[1]).toBe(false);

    expect(store.boardTaskClaim(a.id, "w1")[1]).toBe(true);
    expect(store.boardTaskFinish(a.id, "w1", BoardFailed, "boom")[1]).toBe(true);

    // A terminal task is no longer "open": count drops, alike still matches the
    // one open duplicate.
    expect(store.boardTaskCountOpen("conv1")).toBe(1);
    expect(store.boardTaskFindAlike("conv1", "Same", "same spec")[1]).toBe(true);
  });
});

describe("board task priority ordering", () => {
  it("serves highest priority first, FIFO within a priority", async () => {
    const store = await openTestStore();
    const low = store.boardTaskCreate("low", "", "conv1", "", "", 0, 0);
    const high = store.boardTaskCreate("high", "", "conv1", "", "", 9, 0);
    const mid1 = store.boardTaskCreate("mid1", "", "conv1", "", "", 5, 0);
    const mid2 = store.boardTaskCreate("mid2", "", "conv1", "", "", 5, 0);

    for (const id of [high.id, mid1.id, mid2.id, low.id]) {
      const [next, ok] = store.boardTaskNextQueued();
      expect(ok, id).toBe(true);
      expect(next.id).toBe(id);
      expect(store.boardTaskClaim(next.id, "w")[1]).toBe(true);
    }
    expect(store.boardTaskNextQueued()[1]).toBe(false);
  });
});

describe("board task role", () => {
  it("round-trips through create, get, list and patch", async () => {
    const store = await openTestStore();

    // Default is empty (the worker's own role, Q17).
    const plain = store.boardTaskCreate("plain", "", "conv1", "", "", 0, 0);
    expect(plain.role ?? "").toBe("");

    // A named role round-trips through create and get.
    const named = store.boardTaskCreate("named", "", "conv1", "", "researcher", 0, 0);
    const [got, ok] = store.boardTaskGet(named.id);
    expect(ok).toBe(true);
    expect(got.role).toBe("researcher");
    expect(store.boardTaskList("", 0, 0)).toHaveLength(2);

    // Patch changes the role; an empty patch value clears it.
    const upd = store.boardTaskUpdate(named.id, { role: "code-reviewer" });
    expect(upd[0]!.role).toBe("code-reviewer");
    const cleared = store.boardTaskUpdate(named.id, { role: "" });
    expect(cleared[0]!.role ?? "").toBe("");
  });
});
