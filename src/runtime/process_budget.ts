import { budgetOrDefault, within, type BudgetConfig, type ProcessesConfig } from "../config/config.js";
import { ProcessRunning, type Process } from "../memory/processes.js";
import { log } from "../util/logger.js";
import { journalTransition } from "./standing_observe.js";
import { StandingRunner } from "./standing_tools.js";
import { patchClass } from "../util/patch.js";

// Budgets (adr/process-sessions.md §5, §6). Every process has one: the model
// turns its live program runs through turn() over a rolling day, and the
// tokens those turns spend. A turn the budget no longer covers is refused with
// ErrBudget, the process is paused — stopped by its budget — and the pause
// reaches the human feed. The day starts at the first counted turn; when it is
// over, the process runs again on its own, since the pause was the budget's
// and not anyone's decision.

// budgetDayMs is how long a budget's period lasts from its first counted turn
// (Go: 24 * time.Hour; durations are milliseconds in TS).
export const budgetDayMs = 24 * 60 * 60 * 1000;

// Journal event types of a budget's pause and resume, alongside the standing
// transitions (standing_observe.go).
export const evProcessPaused = "process_paused";
export const evProcessResumed = "process_resumed";
export const evProcessDeleted = "process_deleted";

// ErrBudget is what a process's Turn returns when its budget is spent.
export const ErrBudget = new Error("process budget spent");

declare module "./standing_tools.js" {
  interface StandingRunner {
    // setBudget sets [processes] budget, the ceiling every process's own
    // budget sits under. Unset fields take their defaults.
    setBudget(b: BudgetConfig): void;
    // pauseForBudget stops p for its budget and tells the human feed when it
    // runs again. The next pass closes its instance.
    pauseForBudget(p: Process, lim: BudgetConfig): void;
  }
}

patchClass(() => StandingRunner, "setBudget", function (this: StandingRunner, b: BudgetConfig): void {
  this.budget = budgetOrDefault({ budget: b } as ProcessesConfig);
});

// budgetOf returns p's limits: what its definition sets, under the ceiling.
patchClass(() => StandingRunner, "budgetOf", function (this: StandingRunner, p: Process): BudgetConfig {
  const ceiling = budgetOrDefault({ budget: this.budget } as ProcessesConfig);
  return within(
    { turns_per_day: p.budget_turns ?? 0, tokens_per_day: p.budget_tokens ?? 0 },
    ceiling,
  );
});

// budgetResetAt returns when p's budget day ends, and false when none is under
// way.
export function budgetResetAt(p: Process): [Date, boolean] {
  if (p.usage_since === undefined || p.usage_since === "") {
    return [new Date(0), false];
  }
  const since = new Date(p.usage_since); // Go: time.Parse(time.RFC3339Nano, p.UsageSince)
  if (Number.isNaN(since.getTime())) {
    return [new Date(0), false];
  }
  return [new Date(since.getTime() + budgetDayMs), true];
}

// spendTurn decides whether process id may run one more turn. A day that is
// over starts again from zero. A process its budget no longer covers is paused
// and the turn refused with ErrBudget.
patchClass(() => StandingRunner, "spendTurn", function (this: StandingRunner, id: string, now: Date): Error | null {
  let p: Process;
  let ok: boolean;
  try {
    [p, ok] = this.store.processGet(id);
  } catch {
    // A read failure must not stop a process, nor charge it.
    return null;
  }
  if (!ok) {
    return null;
  }
  const [at, hasDay] = budgetResetAt(p);
  if (hasDay && at.getTime() <= now.getTime()) {
    // Go: !at.After(now)
    try {
      this.store.processUsageReset(id);
    } catch (err) {
      log.warn("process budget: start a new day", "id", id, "err", err);
    }
    return null;
  }
  const lim = this.budgetOf(p);
  if ((p.usage_turns ?? 0) < lim.turns_per_day && (p.usage_tokens ?? 0) < lim.tokens_per_day) {
    return null;
  }
  this.pauseForBudget(p, lim);
  return ErrBudget;
});

// chargeTurn counts one turn of process id and the tokens it spent.
patchClass(() => StandingRunner, "chargeTurn", function (this: StandingRunner, id: string, tokens: number): void {
  try {
    this.store.processUsageAdd(id, tokens);
  } catch (err) {
    log.warn("process budget: count a turn", "id", id, "err", err);
  }
});

// pauseForBudget stops p for its budget and tells the human feed when it runs
// again. The next pass closes its instance.
patchClass(() => StandingRunner, "pauseForBudget", function (this: StandingRunner, p: Process, lim: BudgetConfig): void {
  try {
    this.store.processStop(p.id, "budget");
  } catch (err) {
    log.warn("process budget: pause", "id", p.id, "err", err);
    return;
  }
  let resume = "when its day is over";
  const [at, ok] = budgetResetAt(p);
  if (ok) {
    resume = "at " + rfc3339(at); // Go: at.UTC().Format(time.RFC3339)
  }
  journalTransition(this.store, p.id, evProcessPaused, {
    tool: p.tool,
    by: "budget",
    turns: p.usage_turns ?? 0,
    turns_per_day: lim.turns_per_day,
    tokens: p.usage_tokens ?? 0,
    tokens_per_day: lim.tokens_per_day,
  });
  this.notifyHuman(
    `Process ${p.id} spent its budget for the day (${p.usage_turns ?? 0} of ${lim.turns_per_day} turns, ${p.usage_tokens ?? 0} of ${lim.tokens_per_day} tokens) and is paused. It runs again ${resume}.`,
  );
  this.log.add(p.id, "paused", "budget spent");
  log.info("process paused by its budget", "id", p.id, "turns", p.usage_turns ?? 0, "tokens", p.usage_tokens ?? 0);
  this.wake();
});

// resumeBudgets runs again every process its budget paused whose day is over.
patchClass(() => StandingRunner, "resumeBudgets", function (this: StandingRunner, now: Date): void {
  let paused: Process[] | null;
  try {
    paused = this.store.processesStoppedBy("budget");
  } catch (err) {
    log.warn("process budget: list paused", "err", err);
    return;
  }
  for (const p of paused ?? []) {
    const [at, ok] = budgetResetAt(p);
    if (ok && at.getTime() > now.getTime()) {
      continue;
    }
    try {
      this.store.processUsageReset(p.id);
    } catch (err) {
      log.warn("process budget: start a new day", "id", p.id, "err", err);
      continue;
    }
    try {
      this.store.processSetState(p.id, ProcessRunning);
    } catch (err) {
      log.warn("process budget: resume", "id", p.id, "err", err);
      continue;
    }
    journalTransition(this.store, p.id, evProcessResumed, { tool: p.tool, by: "budget" });
    this.notifyHuman(`Process ${p.id} has a new budget day and is running again.`);
    this.log.add(p.id, "resumed", "new budget day");
  }
});

// rfc3339 formats d the way Go's d.UTC().Format(time.RFC3339) does:
// 2006-01-02T15:04:05Z.
export function rfc3339(d: Date): string {
  const p2 = (n: number): string => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}T${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}Z`;
}
