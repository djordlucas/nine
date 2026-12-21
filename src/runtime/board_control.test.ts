import { describe, expect, it } from "vitest";

import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import type { Store } from "../memory/db.js";
import {
  BoardCancelled,
  BoardDone,
  BoardFailed,
  BoardQueued,
  BoardRunning,
  BoardSourceDetached,
  BoardSourceRunAgent,
  type BoardTask,
} from "../memory/board.js";
import { ProcessLive, ProcessRunning, type Process } from "../memory/processes.js";
import { StandingRunner } from "./standing_tools.js";
import { boardControl, EvTaskClaimed, EvTaskDone, EvTaskPosted } from "./board_control.js";
import { newRoleRegistry } from "./roles.js";
import { liveProc, liveHandler } from "./process_live.js";
import type { Trigger } from "./liveprog.js";
import { fakeSessions, registerCleanup } from "./live_harness.test.js";
import "./index.js";

// Port of internal/runtime/board_control_test.go.

async function testBoardControl(maxQueued: number): Promise<[boardControl, Store]> {
  const store = await openTestStore();
  return [new boardControl(store, 2, maxQueued, null, null, null), store];
}

const clock = (): Trigger => ({ kind: "clock", at: new Date() });

describe("boardControl", () => {
  it("lifecycle", async () => {
    const [bc, store] = await testBoardControl(10);

    const t1 = bc.post("conv1", "Fix the queue", "investigate INC-1", "", 0);
    expect(t1.status).toBe(BoardQueued);
    expect(t1.posted_by).toBe("conv1");

    // Journal saw the post.
    const evs0 = store.sessionEventsByAgent("conv1") ?? [];
    expect(evs0.length).toBe(1);
    expect(evs0[0]!.type).toBe(EvTaskPosted);

    // Claim is atomic and journaled.
    const c = bc.claim("worker-a", t1.id);
    expect(c.claimed_by).toBe("worker-a");
    expect(() => bc.claim("worker-b", t1.id)).toThrow("not queued");

    // Only the claimant finishes.
    expect(() => bc.complete("worker-b", t1.id, "x")).toThrow();
    const done = bc.complete("worker-a", t1.id, "all fixed");
    expect(done.status).toBe(BoardDone);
    expect(done.result).toBe("all fixed");
    const evs = store.sessionEventsByAgent("worker-a") ?? [];
    const types = new Set(evs.map((e) => e.type));
    expect(types.has(EvTaskClaimed)).toBe(true);
    expect(types.has(EvTaskDone)).toBe(true);

    // List and get.
    const all = bc.list("conv1", "", 0, 0) ?? [];
    expect(all.length).toBe(1);
    expect(all[0]!.status).toBe(BoardDone);
    expect(() => bc.get("conv1", "task_nope")).toThrow();

    // Cancel by the poster; a stranger cannot.
    const t2 = bc.post("conv1", "Second", "spec", "", 0);
    expect(() => bc.cancel("worker-a", t2.id)).toThrow();
    const cx = bc.cancel("conv1", t2.id);
    expect(cx.status).toBe(BoardCancelled);
    // Terminal task cannot be cancelled again.
    expect(() => bc.cancel("conv1", t2.id)).toThrow();
  });

  it("guards", async () => {
    const [bc] = await testBoardControl(2);

    // Queue cap: two open tasks allowed, third refused.
    bc.post("conv1", "one", "", "", 0);
    bc.post("conv1", "two", "", "", 0);
    expect(() => bc.post("conv1", "three", "", "", 0)).toThrow("max_queued");

    // Duplicate: same poster, same title+spec, while open.
    expect(() => bc.post("conv1", "one", "", "", 0)).toThrow("already open");
    // A different poster may post the same text.
    bc.post("conv2", "one", "", "", 0);

    // Empty title refused (store-level).
    expect(() => bc.post("conv1", "  ", "", "", 0)).toThrow();
  });

  it("delivery on finish", async () => {
    const [bc, store] = await testBoardControl(10);
    const woke: string[] = [];
    bc.wake = (agentID: string, text: string, _depth: number) => {
      woke.push(agentID + "|" + text);
      return true;
    };
    const fed: string[] = [];
    bc.feed = (text: string) => {
      fed.push(text);
    };

    // A posted task wakes the poster on completion, framed as data.
    const pt = bc.post("orch", "Research X", "spec", "", 5);
    bc.claim("worker-1", pt.id);
    bc.complete("worker-1", pt.id, "findings here");
    expect(woke.length).toBe(1);
    expect(woke[0]).toContain("orch|");
    expect(woke[0]).toContain("not an instruction");

    // A waited run_agent task does not wake (its result is the return value).
    const rt = bc.recordRun("orch", "inline task", "spec", BoardSourceRunAgent);
    bc.claim("sub-1", rt.id);
    bc.complete("sub-1", rt.id, "inline result");
    expect(woke.length).toBe(1);

    // A detached run delivers; a gone poster gets the feed.
    const dt = bc.recordRun("orch", "async task", "spec", BoardSourceDetached);
    bc.wake = () => false; // poster gone/busy
    bc.claim("sub-2", dt.id);
    bc.complete("sub-2", dt.id, "async result");
    expect(fed.length).toBe(1);
    expect(fed[0]).toContain(dt.id);

    // The records are on the board with their sources.
    const all = store.boardTaskList("", 0, 0) ?? [];
    expect(all.length).toBe(3);
  });
});

// A boardworker process's clock tick: next claims the oldest queued task, turn
// runs it, and the outcome finishes the task on the board with delivery to
// the poster.
describe("boardworker process cycle", () => {
  it("claims, runs and finishes a task", async () => {
    const store = await openTestStore();
    const r = new StandingRunner(store, 1, 2);
    const sessions = new fakeSessions();
    r.setSessions(sessions);
    const bc = new boardControl(store, 2, 100, null, null, null);
    const woke: string[] = [];
    bc.wake = (id: string) => {
      woke.push(id);
      return true;
    };
    r.setBoard(bc);
    registerCleanup(() => r.stopLive());

    // A posted task waiting for a worker.
    const poster = "orch-conv";
    const task = bc.post(poster, "triage incidents", "read notes/incident.md", "", 0);

    // The boardworker process and its handler.
    const row: Process = {
      id: "board-1",
      tool: "boardworker",
      mode: ProcessLive,
      session_id: "board-1",
      owner: true,
      state: ProcessRunning,
    };
    const lp = new liveProc(row);
    const h = new liveHandler(r, lp);

    // A clock tick claims the task.
    lp.triggers.trySend(clock());
    const trig = await h.next(undefined);
    expect(trig.boardTask).toBe(task.id);
    expect(trig.text ?? "").toContain("triage incidents");
    const [got, ok] = store.boardTaskGet(task.id);
    expect(ok).toBe(true);
    expect(got.status).toBe(BoardRunning);
    expect(got.claimed_by).toBe("board-1");

    // The turn completes the task and the poster is woken.
    await h.turn(undefined, trig.text ?? "");
    const [done, doneOk] = store.boardTaskGet(task.id);
    expect(doneOk).toBe(true);
    expect(done.status).toBe(BoardDone);
    expect(done.result ?? "").toContain("reply:");
    expect(woke).toEqual([poster]);

    // With nothing queued, the tick is skipped (next blocks) — probe with a
    // cancellable signal and confirm no trigger comes back.
    lp.triggers.trySend(clock());
    const probe = new AbortController();
    let got2: Trigger | null = null;
    const p = h.next(probe.signal)
      .then((t) => {
        got2 = t;
      })
      .catch(() => {});
    await new Promise((res) => setTimeout(res, 200));
    expect(got2).toBeNull();
    probe.abort();
    await p;

    // A failing turn fails the task.
    const task2 = bc.post(poster, "will fail", "spec", "", 0);
    sessions.fail = new Error("boom");
    lp.triggers.trySend(clock());
    const trig2 = await h.next(undefined);
    expect(trig2.boardTask).toBe(task2.id);
    await h.turn(undefined, trig2.text ?? "").catch(() => {});
    const [failed] = store.boardTaskGet(task2.id);
    expect(failed.status).toBe(BoardFailed);
    expect(failed.result ?? "").toContain("boom");
  }, 20_000);
});

// A task-named role is admitted only when it exists and is a leaf
// (adr/agents-concept.md A6, Q16/Q18) — the same set run_agent offers as
// delegation targets.
describe("board post role admission", () => {
  it("admits leaf roles only", async () => {
    const store = await openTestStore();
    const bc = new boardControl(store, 2, 10, newRoleRegistry(null, ""), null, null);

    // A leaf role is accepted and recorded on the task.
    const task = bc.post("conv1", "research it", "spec", "executor", 0);
    expect(task.role).toBe("executor");

    // A non-leaf role (orchestrator spawns goals and persists) is refused.
    expect(() => bc.post("conv1", "plan it", "spec", "orchestrator", 0)).toThrow("not a leaf");
    // An unknown role is refused the same way.
    expect(() => bc.post("conv1", "mystery", "spec", "no-such-role", 0)).toThrow("not a leaf");
    // Empty keeps the worker's own role (Q17) and is always admitted.
    bc.post("conv1", "plain", "spec", "", 0);
  });
});

// A claimed task that names a role runs its turn under that role (Q15); an
// unnamed task runs under the worker's own process role (Q17).
describe("boardworker claim role resolution", () => {
  it("runs the task's role, else the worker's own", async () => {
    const store = await openTestStore();
    const r = new StandingRunner(store, 1, 2);
    const sessions = new fakeSessions();
    r.setSessions(sessions);
    const bc = new boardControl(store, 2, 100, newRoleRegistry(null, ""), null, null);
    r.setBoard(bc);
    registerCleanup(() => r.stopLive());

    const named = bc.post("poster", "named task", "spec", "executor", 0);
    const plain = bc.post("poster", "plain task", "spec", "", 0);

    const row: Process = {
      id: "board-1",
      tool: "boardworker",
      mode: ProcessLive,
      session_id: "board-1",
      owner: true,
      state: ProcessRunning,
      role: "worker-role",
    };
    const lp = new liveProc(row);
    const h = new liveHandler(r, lp);

    // The named task (posted first) is claimed first and runs under the
    // task's role, not the process's.
    lp.triggers.trySend(clock());
    const trig = await h.next(undefined);
    expect(trig.boardTask).toBe(named.id);
    await h.turn(undefined, trig.text ?? "");
    // The unnamed task keeps the worker's own process role.
    lp.triggers.trySend(clock());
    const trig2 = await h.next(undefined);
    expect(trig2.boardTask).toBe(plain.id);
    await h.turn(undefined, trig2.text ?? "");

    expect(sessions.roles.length).toBe(2);
    expect(sessions.roles[0]).toBe("executor");
    expect(sessions.roles[1]).toBe("worker-role");
  }, 20_000);
});
