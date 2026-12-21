import { describe, expect, it } from "vitest";

import { ProcessLive, ProcessRunning, ProcessStopped, type Process } from "../memory/processes.js";
import { budgetDayMs } from "./process_budget.js";
import { ByModel, ByOperator, ErrUnknownProcess, modelMayStart, type ProcessStatus } from "./process_control.js";
import type { Store } from "../memory/db.js";
import type { StandingRunner } from "./standing_tools.js";
import { eventually, liveSetup, processRow, runCleanups } from "./live_harness.test.js";

// Port of internal/runtime/process_control_test.go.

// controlSetup is a runner over a store holding one stopped live process.
async function controlSetup(row: Process, stoppedBy: string): Promise<[StandingRunner, Store]> {
  const [r, store] = await liveSetup(row);
  if (stoppedBy !== "") {
    store.processStop(row.id, stoppedBy);
  }
  return [r, store];
}

// The start rule (adr/process-sessions.md §9): a model may start a stopped
// process unless the operator, its goal, or its budget stopped it; each
// refusal names its reason. The operator may start any.
describe("process start rule", () => {
  for (const tc of [
    { stoppedBy: ByOperator, modelOK: false, reason: "only the operator" },
    { stoppedBy: "goal", modelOK: false, reason: "reactivate the goal" },
    { stoppedBy: "budget", modelOK: false, reason: "paused by its budget" },
    { stoppedBy: ByModel, modelOK: true, reason: "" },
    { stoppedBy: "self", modelOK: true, reason: "" },
  ]) {
    it(`refuses or allows a model's start after ${tc.stoppedBy}`, async () => {
      const [r, store] = await controlSetup({ id: "p", state: "", session_id: "p", goal_id: "g" } as Process, tc.stoppedBy);
      if (tc.stoppedBy === "budget") {
        store.processUsageAdd("p", 1);
      }
      const start = r.startProcess("p", ByModel);
      if (tc.modelOK) {
        await expect(start).resolves.toBeUndefined();
        const p = processRow(store, "p");
        expect(p.state).toBe(ProcessRunning);
        expect(p.stopped_by ?? "").toBe("");
        await runCleanups();
        return;
      }
      await expect(start).rejects.toThrow(tc.reason);
      await expect(r.startProcess("p", ByOperator)).resolves.toBeUndefined();
      await runCleanups();
    }, 20_000);
  }

  // A process its budget paused may be started by a model once its day is
  // over, and the start begins a new day.
  it("allows a start after the budget day", async () => {
    const [r, store] = await controlSetup({ id: "p", state: "", session_id: "p" } as Process, "budget");
    store.processUsageAdd("p", 1);
    const p = processRow(store, "p");
    expect(modelMayStart(p, new Date(Date.now() + budgetDayMs + 60_000))).toBeNull();
    store.processUsageReset("p"); // the day is over
    await expect(r.startProcess("p", ByModel)).resolves.toBeUndefined();
    await runCleanups();
  }, 20_000);

  // A start counts against max_running; a running or unknown process is
  // refused with its reason.
  it("refuses starts at the cap, while running, and when unknown", async () => {
    const [r, store] = await controlSetup({ id: "p", state: "", session_id: "p" } as Process, ByModel);
    store.processUpsertDefinition({ id: "other", tool: "x", state: "", interval_secs: 60, mode: "", owner: true } as Process);
    r.setMaxRunning(1);
    await expect(r.startProcess("p", ByModel)).rejects.toThrow("max_running");
    r.setMaxRunning(0);
    await expect(r.startProcess("p", ByModel)).resolves.toBeUndefined();
    await expect(r.startProcess("p", ByModel)).rejects.toThrow("already running");
    await expect(r.startProcess("nobody", ByModel)).rejects.toThrow(ErrUnknownProcess.message);
    await runCleanups();
  }, 20_000);

  // A stop records who stopped the process, which the start rule reads.
  it("records who stopped", async () => {
    const [r, store] = await controlSetup({ id: "p", state: "", session_id: "p" } as Process, "");
    await expect(r.stopProcess("p", ByModel)).resolves.toBeUndefined();
    const p = processRow(store, "p");
    expect(p.state).toBe(ProcessStopped);
    expect(p.stopped_by).toBe(ByModel);
    await expect(r.stopProcess("p", ByModel)).rejects.toThrow();
    await runCleanups();
  }, 20_000);
});

// A send reaches a live process waiting for work, labelled with its sender;
// one that cannot take it now is refused so the model can try again.
describe("sendProcess", () => {
  it("delivers to a waiting process and refuses a slice one", async () => {
    const [r, store, sessions] = await liveSetup({ id: "agent", state: "", session_id: "agent-session" } as Process);
    await expect(r.sendProcess("agent", "hello", "conversation conv-1")).rejects.toThrow("not running yet");
    await r.tickLive(undefined);
    await eventually("the process waiting in next()", async () =>
      r.liveMu.withLock(async () => {
        const lp = r.lives.get("agent");
        if (lp === undefined) return false;
        return lp.mu.withLock(() => lp.waiting);
      }),
    );
    await expect(r.sendProcess("agent", "check the notes", "conversation conv-1")).resolves.toBeUndefined();
    await eventually("the turn", () => sessions.seen().length === 1);
    expect(sessions.seen()[0]).toBe("agent-session|condition|[From conversation conv-1: check the notes]");

    store.processUpsertDefinition({ id: "slice", tool: "x", state: "", interval_secs: 60, mode: "", owner: true } as Process);
    await expect(r.sendProcess("slice", "x", "conversation conv-1")).rejects.toThrow("slice process");
    await runCleanups();
  }, 30_000);

  // The roster reports each process's budget against its limits.
  it("reports the budget in the status", async () => {
    const [r, store] = await controlSetup({ id: "p", state: "", session_id: "p", budget_turns: 5 } as Process, "");
    store.processUsageAdd("p", 1200);
    const [st, ok] = await r.processOf("p", 10);
    expect(ok).toBe(true);
    const s = st as ProcessStatus;
    expect(s.budget.turns).toBe(1);
    expect(s.budget.turns_per_day).toBe(5);
    expect(s.budget.tokens).toBe(1200);
    expect(s.budget.resets_at ?? "").not.toBe("");
    expect(s.mode).toBe(ProcessLive);
    expect(s.session).toBe("p");
    expect(s.attached).toBeFalsy();
    await runCleanups();
  }, 20_000);
});
