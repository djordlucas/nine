import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Dispatcher } from "./dispatcher.js";
import { registerGoalTools } from "./register_goals.js";
import { open as openStore, type Store } from "../memory/db.js";
import "../memory/goals.js";
import "../memory/processes.js";
import type { GoalSessionSpawnFn } from "./types.js";
import { ProcessLive, type Process } from "../memory/processes.js";

const stores: Store[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function newGoalStore(): Promise<Store> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nine-goals-"));
  dirs.push(dir);
  const store = await openStore(path.join(dir, "test.db"));
  stores.push(store);
  return store;
}

async function goalDispatcher(spawnFn: GoalSessionSpawnFn | null): Promise<{ d: Dispatcher; store: Store }> {
  const store = await newGoalStore();
  const d = new Dispatcher();
  registerGoalTools(d, "agent-1", store, spawnFn);
  return { d, store };
}

// --- GoalTools ---

describe("goal_create", () => {
  it("creates a goal under the owning conversation", async () => {
    const { d } = await goalDispatcher(null);
    const res = await d.dispatch(undefined, "goal_create", {
      description: "keep dependencies up to date",
    });

    const out = JSON.parse(res.output) as {
      id: string;
      description: string;
      status: string;
      parent_id: string;
      parent_type: string;
    };
    expect(out.id).not.toBe("");
    expect(out.description).toBe("keep dependencies up to date");
    expect(out.status).toBe("active");
    // No parent given — defaults to the owning conversation.
    expect(out.parent_id).toBe("agent-1");
    expect(out.parent_type).toBe("conversation");
  });

  it("accepts an explicit parent", async () => {
    const { d } = await goalDispatcher(null);
    const res = await d.dispatch(undefined, "goal_create", {
      description: "sub-goal",
      parent_id: "goal-parent",
      parent_type: "goal",
    });
    const out = JSON.parse(res.output) as { parent_id: string; parent_type: string };
    expect(out.parent_id).toBe("goal-parent");
    expect(out.parent_type).toBe("goal");
  });

  it("requires a description", async () => {
    const { d } = await goalDispatcher(null);
    await expect(d.dispatch(undefined, "goal_create", {})).rejects.toThrow();
  });
});

describe("goal_get", () => {
  it("returns the goal", async () => {
    const store = await newGoalStore();
    store.goalCreate("goal-1", "test goal", "", "");
    const d = new Dispatcher();
    registerGoalTools(d, "agent-1", store, null);

    const res = await d.dispatch(undefined, "goal_get", { goal_id: "goal-1" });
    expect(res.output).toContain("goal-1");
    expect(res.output).toContain("test goal");
  });

  it("errors on a missing goal", async () => {
    const { d } = await goalDispatcher(null);
    await expect(d.dispatch(undefined, "goal_get", { goal_id: "missing" })).rejects.toThrow();
  });

  it("errors on non-object args", async () => {
    const { d } = await goalDispatcher(null);
    // The TS dispatcher carries args as parsed JSON; a bare string stands in
    // for the unparseable raw message Go feeds the same handler.
    await expect(d.dispatch(undefined, "goal_get", "not an object")).rejects.toThrow();
  });
});

describe("goal_list", () => {
  it("lists the goals", async () => {
    const store = await newGoalStore();
    store.goalCreate("goal-1", "alpha", "", "");
    store.goalCreate("goal-2", "beta", "", "");
    const d = new Dispatcher();
    registerGoalTools(d, "agent-1", store, null);

    const res = await d.dispatch(undefined, "goal_list", {});
    expect(res.output).toContain("alpha");
    expect(res.output).toContain("beta");
  });
});

// A wrong id or an unknown status is refused, not answered "ok" with nothing
// written: the model would otherwise believe the goal had changed.
describe("goal_update_status", () => {
  it("refuses an unknown goal and an unknown status", async () => {
    const store = await newGoalStore();
    store.goalCreate("goal-1", "test goal", "", "");
    const d = new Dispatcher();
    registerGoalTools(d, "agent-1", store, null);

    const cases: Array<[Record<string, string>, string]> = [
      [{ goal_id: "nope", status: "paused" }, "goal not found"],
      [{ id: "goal-1", status: "paused" }, "goal_id is required"],
      [{ goal_id: "goal-1", status: "sleeping" }, "is not one of"],
    ];
    for (const [args, want] of cases) {
      const err = await d.dispatch(undefined, "goal_update_status", args).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err, JSON.stringify(args)).not.toBeNull();
      expect((err as Error).message, JSON.stringify(args)).toContain(want);
    }
    expect(store.goalGet("goal-1")!.status).toBe("active"); // nothing written
  });

  it("updates the status", async () => {
    const store = await newGoalStore();
    store.goalCreate("goal-1", "test goal", "", "");
    const d = new Dispatcher();
    registerGoalTools(d, "agent-1", store, null);

    const res = await d.dispatch(undefined, "goal_update_status", {
      goal_id: "goal-1",
      status: "done",
    });
    expect(res.output).toBe("ok");
    expect(store.goalGet("goal-1")!.status).toBe("done");
  });
});

// --- GoalSessionSpawnFn ---

describe("goal_create session spawn", () => {
  it("spawns a session for a top-level goal", async () => {
    let gotGoalID = "";
    const spawnFn: GoalSessionSpawnFn = async (_signal, goalID: string) => {
      gotGoalID = goalID;
      return true;
    };
    const { d } = await goalDispatcher(spawnFn);

    const res = await d.dispatch(undefined, "goal_create", {
      description: "monitor this repo for security issues",
    });
    const out = JSON.parse(res.output) as { id: string; pursue_session: string };
    expect(out.pursue_session).toBe("spawned");
    expect(gotGoalID).toBe(out.id);
  });

  it("reports a reached limit without failing", async () => {
    const spawnFn: GoalSessionSpawnFn = async () => false;
    const { d } = await goalDispatcher(spawnFn);

    const res = await d.dispatch(undefined, "goal_create", {
      description: "keep dependencies up to date",
    });
    const out = JSON.parse(res.output) as { pursue_session: string };
    expect(out.pursue_session).toBe("limit_reached");
  });

  it("does not spawn for a sub-goal", async () => {
    const store = await newGoalStore();
    store.goalCreate("goal-parent", "parent goal", "", "");
    let called = false;
    const spawnFn: GoalSessionSpawnFn = async () => {
      called = true;
      return true;
    };
    const d = new Dispatcher();
    registerGoalTools(d, "agent-1", store, spawnFn);

    const res = await d.dispatch(undefined, "goal_create", {
      description: "sub-goal",
      parent_id: "goal-parent",
      parent_type: "goal",
    });
    expect(called).toBe(false);
    const out = JSON.parse(res.output) as Record<string, unknown>;
    expect("pursue_session" in out).toBe(false);
  });

  it("fails the create when spawn fails", async () => {
    const spawnFn: GoalSessionSpawnFn = async () => {
      throw new Error("boom");
    };
    const { d } = await goalDispatcher(spawnFn);
    await expect(
      d.dispatch(undefined, "goal_create", { description: "will fail to spawn" }),
    ).rejects.toThrow();
  });
});

// goal_create hands a top-level goal's schedule to the spawn and returns it;
// it refuses an unreadable one, and a schedule on a sub-goal, before
// recording anything.
describe("goal_create with a schedule", () => {
  it("passes the cadence and refuses the invalid shapes", async () => {
    const store = await newGoalStore();
    const d = new Dispatcher();
    let gotCadence = "";
    registerGoalTools(d, "agent-1", store, async (_signal, goalID: string, cadence: string) => {
      gotCadence = cadence;
      store.processUpsertDefinition({
        id: "goal:" + goalID,
        tool: "pursue",
        args: '{"schedule":"' + cadence + '"}',
        interval_secs: 86400,
        state: "",
        mode: ProcessLive,
        owner: false,
      } as Process);
      return true;
    });

    const res = await d.dispatch(undefined, "goal_create", {
      description: "a daily news digest",
      schedule: "24h",
    });
    expect(gotCadence).toBe("24h");
    expect(res.output).toContain('"schedule":"24h"');

    const before = store.goalList()!.length;
    for (const args of [
      { description: "news", schedule: "daily" }, // unreadable cadence
      { description: "sub", schedule: "24h", parent_id: "g0", parent_type: "goal" }, // sub-goal
    ]) {
      await expect(d.dispatch(undefined, "goal_create", args)).rejects.toThrow();
    }
    expect(store.goalList()!.length).toBe(before); // nothing recorded
  });

  // A session that cannot start a goal's runs refuses a schedule rather than
  // dropping it: the goal would not recur.
  it("refuses a schedule it cannot run", async () => {
    const { d, store } = await goalDispatcher(null);
    await expect(
      d.dispatch(undefined, "goal_create", { description: "news", schedule: "24h" }),
    ).rejects.toThrow();
    expect(store.goalList() ?? []).toHaveLength(0);
  });
});
