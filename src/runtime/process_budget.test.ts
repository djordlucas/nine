import { describe, expect, it } from "vitest";

import { ProcessLive, ProcessStopped, ProcessRunning, type Process } from "../memory/processes.js";
import type { BudgetConfig } from "../config/config.js";
import { DefaultBudgetTokensPerDay } from "../config/config.js";
import { budgetDayMs, ErrBudget } from "./process_budget.js";
import { liveHandler, liveProc } from "./process_live.js";
import { StandingRunner } from "./standing_tools.js";
import {
  eventually,
  feedText,
  liveSetup,
  processRow,
  runCleanups,
  tickUntil,
} from "./live_harness.test.js";

// Port of internal/runtime/process_budget_test.go.

// A process whose turns reach its budget is paused before the next one: the
// turn is refused, the process is stopped by its budget, its instance closes,
// and the pause reaches the human feed with when it runs again.
describe("process budget", () => {
  it("pauses a process and tells the feed", async () => {
    const [r, store, sessions] = await liveSetup({
      id: "digest",
      state: "",
      session_id: "digest-session",
      interval_secs: 1,
      budget_turns: 2,
      report_to: "nobody",
    } as Process);
    await tickUntil(r, "the budget's pause", () => processRow(store, "digest").stopped_by === "budget");

    expect(sessions.seen().length).toBe(2);
    const p = processRow(store, "digest");
    expect(p.state).toBe(ProcessStopped);
    expect(p.usage_turns).toBe(2);
    const feed = feedText(store);
    expect(feed).toContain("spent its budget");
    expect(feed).toContain("2 of 2 turns");
    await eventually("the instance closed", async () => r.liveMu.withLock(() => !r.lives.has("digest")));
    // relay does not catch E_BUDGET: its throw ends the instance with the
    // pause, not as a failure.
    const after = processRow(store, "digest");
    expect(after.failures ?? 0).toBe(0);
    expect(after.last_error ?? "").toBe("");
    await runCleanups();
  }, 30_000);

  // Tokens bound a process as turns do: the turn that takes usage past the
  // budget is counted, and the next is refused.
  it("counts tokens", async () => {
    const [r, store, sessions] = await liveSetup({
      id: "digest",
      state: "",
      session_id: "digest-session",
      interval_secs: 1,
      budget_tokens: 100,
      report_to: "nobody",
    } as Process);
    sessions.tokens = 60;
    await tickUntil(r, "the budget's pause", () => processRow(store, "digest").stopped_by === "budget");
    const p = processRow(store, "digest");
    expect(p.usage_turns).toBe(2);
    expect(p.usage_tokens).toBe(120);
    await runCleanups();
  }, 30_000);

  // A paused process runs again once its day is over — not before — with its
  // usage back at zero, and the feed says so.
  it("resumes when its day is over", async () => {
    const [r, store] = await liveSetup({
      id: "digest",
      state: "",
      session_id: "digest-session",
      budget_turns: 1,
    } as Process);
    store.processUsageAdd("digest", 10);
    const now = new Date();
    const err = r.spendTurn("digest", now);
    expect(err).toBe(ErrBudget);

    r.resumeBudgets(new Date(now.getTime() + 3_600_000));
    expect(processRow(store, "digest").state).toBe(ProcessStopped);

    r.resumeBudgets(new Date(now.getTime() + budgetDayMs + 60_000));
    const p = processRow(store, "digest");
    expect(p.state).toBe(ProcessRunning);
    expect(p.stopped_by ?? "").toBe("");
    expect(p.usage_turns ?? 0).toBe(0);
    expect(p.usage_since ?? "").toBe("");
    expect(feedText(store)).toContain("running again");
    await runCleanups();
  }, 20_000);

  // A day that is over starts again at the next turn, so a process that was
  // never paused does not carry yesterday's usage.
  it("starts a new day at the next turn", async () => {
    const [r, store] = await liveSetup({
      id: "digest",
      state: "",
      session_id: "digest-session",
      budget_turns: 1,
    } as Process);
    store.processUsageAdd("digest", 10);
    const err = r.spendTurn("digest", new Date(Date.now() + budgetDayMs + 60_000));
    expect(err).not.toBe(ErrBudget);
    const p = processRow(store, "digest");
    expect(p.usage_turns ?? 0).toBe(0);
    expect(p.state).toBe(ProcessRunning);
    await runCleanups();
  }, 20_000);

  // A process's own budget lowers [processes] budget and never raises it.
  it("sits under the ceiling", async () => {
    const { openTestStore } = await import("../memory/helpers.test.js");
    const store = await openTestStore();
    const r = new StandingRunner(store, 1, 2);
    r.setBudget({ turns_per_day: 10, tokens_per_day: 0 } as BudgetConfig);
    const cases: Array<{ row: Process; want: BudgetConfig }> = [
      { row: { id: "", tool: "", state: "", mode: ProcessLive, owner: true } as Process, want: { turns_per_day: 10, tokens_per_day: DefaultBudgetTokensPerDay } },
      { row: { id: "", tool: "", state: "", mode: ProcessLive, owner: true, budget_turns: 3, budget_tokens: 500 } as Process, want: { turns_per_day: 3, tokens_per_day: 500 } },
      { row: { id: "", tool: "", state: "", mode: ProcessLive, owner: true, budget_turns: 50 } as Process, want: { turns_per_day: 10, tokens_per_day: DefaultBudgetTokensPerDay } },
    ];
    for (const c of cases) {
      expect(r.budgetOf(c.row)).toEqual(c.want);
    }
  });

  // What the program sees when its budget refuses a turn is E_BUDGET, so a
  // program can tell it from a stop.
  it("reaches the program as E_BUDGET", async () => {
    const [r, store] = await liveSetup({
      id: "digest",
      state: "",
      session_id: "digest-session",
      budget_turns: 1,
    } as Process);
    store.processUsageAdd("digest", 0);
    const h = new liveHandler(r, new liveProc(processRow(store, "digest")));
    await expect(h.turn(undefined, "tick")).rejects.toBe(ErrBudget);
    await runCleanups();
  }, 20_000);
});
