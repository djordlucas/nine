// Port of internal/runtime/goal_session.go.

import { log } from "./log.js";
import { type Process, ProcessLive, ProcessRunning, ProcessStopped } from "../memory/processes.js";
import { PursueDefaultIntervalSecs } from "../memory/goals.js";
import type { BudgetConfig } from "../config/index.js";
import { parseCadence } from "../cron/cadence.js";
import { Daemon } from "./daemon.js";
import type { Supervisor } from "./supervisor.js";
import { PursueRole } from "./roles.js";
import { patchClass } from "../util/patch.js";

// Goal sessions and standing agents are process sessions (adr/process-sessions.md
// §3): the shipped `pursue` process, bound to the goal, owning a session whose id
// is the goal's. Spawning one writes its process; the process runner starts it.

// PursueIdleIntervalMs is how often a goal session's pursue process wakes to
// assess and act on its goal when the goal has no cadence of its own
// (docs/goal-sessions.md). Go: memory.PursueDefaultIntervalSecs * time.Second.
export const PursueIdleIntervalMs = PursueDefaultIntervalSecs * 1000;

// DefaultMaxRunning is the cap on running processes when the daemon is given
// none: [processes] max_running's default.
export const DefaultMaxRunning = 14;

// ProcessBackend is what the daemon reads and writes about processes. The
// concrete implementation is *memory.Store.
export interface ProcessBackend {
  processUpsertDefinition(p: Process): void;
  processGet(id: string): [Process, boolean];
  processList(): Process[] | null;
  processSetState(id: string, state: string): boolean;
  processStop(id: string, by: string): boolean;
  processDelete(id: string): void;
  processesOfSession(sessionID: string): Process[] | null;
  processesRunning(): number;
  goalUpdateStatus(id: string, status: string): void;
}

// The daemon methods below live in this file in Go (methods on *Daemon); in TS
// they hang off the Daemon class from daemon.js by prototype assignment, with
// the signatures merged onto the class type by the module augmentation below
// (the sqldb/browse.ts pattern).
declare module "./daemon.js" {
  interface Daemon {
    configureSupervisor(s: Supervisor | null): void;
    configureProcesses(store: ProcessBackend | null, wake: (() => void) | null): void;
    setMaxRunning(n: number): void;
    effectiveMaxRunning(): number;
    spawnGoalSession(signal: AbortSignal | undefined, goalID: string, cadence: string, role?: string): Promise<boolean>;
    spawnStandingSession(
      signal: AbortSignal | undefined,
      goalID: string,
      role: string,
      delegates: boolean,
      intervalMs: number,
      schedule: string,
      budget: BudgetConfig,
    ): Promise<boolean>;
    spawnGoalProcess(owner: Process, attached: Process[] | null): Promise<boolean>;
    teardownStandingSession(signal: AbortSignal | undefined, goalID: string): Promise<void>;
  }
}

// configureSupervisor wires the supervisor the supervisor_event verb reacts
// through (Assemble does this).
patchClass(() => Daemon, "configureSupervisor", function (this: Daemon, s: Supervisor | null): void {
  this.supervisor = s;
});

// configureProcesses gives the daemon its process store, and wake, which asks
// the process runner for a pass now rather than at its next tick.
patchClass(() => Daemon, "configureProcesses", function (this: Daemon, store: ProcessBackend | null, wake: (() => void) | null): void {
  this.procs = store;
  this.procWake = wake;
});

// setMaxRunning configures [processes] max_running, the cap a new goal
// session counts against. A value <= 0 falls back to DefaultMaxRunning.
patchClass(() => Daemon, "setMaxRunning", function (this: Daemon, n: number): void {
  this.maxRunning = n;
});

// effectiveMaxRunning is the cap a start counts against: [processes]
// max_running, or DefaultMaxRunning when it is unset.
patchClass(() => Daemon, "effectiveMaxRunning", function (this: Daemon,): number {
  if (this.maxRunning <= 0) return DefaultMaxRunning;
  return this.maxRunning;
});

// goalProcessID names the pursue process of a goal's session.
export function goalProcessID(goalID: string): string {
  return "goal:" + goalID;
}

// spawnGoalSession starts the pursue process for goalID (docs/goal-sessions.md).
// cadence, when set, makes the goal recurring: a duration ("24h") or a cron
// expression the process wakes on instead of every PursueIdleInterval
// (cron.ParseCadence). It is idempotent: a goal that already has its process
// returns true. At the max_running cap it returns false; the goal
// itself is still recorded by the caller (goal_create) either way.
patchClass(() => Daemon, "spawnGoalSession", async function (this: Daemon, _signal: AbortSignal | undefined, goalID: string, cadence: string, role: string = ""): Promise<boolean> {
  const { everyMs, schedule } = parseCadence(cadence);
  const p: Process = {
    id: goalProcessID(goalID),
    tool: "pursue",
    mode: ProcessLive,
    state: "", // run state is the runtime's; ProcessUpsertDefinition leaves it alone
    session_id: goalID,
    owner: true,
    role: role === "" ? PursueRole : role,
    goal_id: goalID,
    schedule,
  };
  // The schedule as given marks the goal recurring; a wake cadence alone
  // does not (a [[process]] block's every is how often it is checked).
  if (cadence !== "") {
    p.args = JSON.stringify({ schedule: cadence.trim() });
  }
  if (schedule !== "") {
    // schedule set; no interval
  } else if (everyMs > 0) {
    p.interval_secs = Math.floor(everyMs / 1000); // int(every.Seconds())
  } else {
    p.interval_secs = Math.floor(PursueIdleIntervalMs / 1000);
  }
  return this.spawnGoalProcess(p, null);
});

// goalCadence is the schedule a goal process's args carry, which
// spawnGoalSession writes for a recurring goal; "" for any other process.
export function goalCadence(args: string): string {
  if (args === "") return "";
  try {
    const a = JSON.parse(args) as { schedule?: unknown };
    return typeof a.schedule === "string" ? a.schedule : "";
  } catch {
    return "";
  }
}

// spawnStandingSession writes the pursue process for a pre-defined standing
// agent (docs/predefined-agents.md): the configured work role, delegation
// opt-in and wake trigger. The trigger is a cron schedule when schedule is
// non-empty, otherwise the fixed interval (PursueIdleIntervalMs when neither is
// set). Configuration owns the definition, so a config edit takes effect on the
// next pass; the run state is left alone.
//
// budget is the block's own budget; zero fields take [processes] budget.
patchClass(() => Daemon, "spawnStandingSession", async function (this: Daemon,
  _signal: AbortSignal | undefined,
  goalID: string,
  role: string,
  delegates: boolean,
  intervalMs: number,
  schedule: string,
  budget: BudgetConfig,
): Promise<boolean> {
  if (intervalMs <= 0 && schedule === "") {
    intervalMs = PursueIdleIntervalMs;
  }
  if (role === "") {
    role = PursueRole;
  }
  const owner: Process = {
    id: goalProcessID(goalID),
    tool: "pursue",
    mode: ProcessLive,
    state: "",
    session_id: goalID,
    owner: true,
    role,
    delegates,
    goal_id: goalID,
    schedule,
    budget_turns: budget.turns_per_day,
    budget_tokens: budget.tokens_per_day,
  };
  if (schedule === "") {
    owner.interval_secs = Math.floor(intervalMs / 1000);
  }
  return this.spawnGoalProcess(owner, null);
});

// spawnGoalProcess writes a goal session's processes, bounded by the
// max_running cap, and asks the runner to start them.
patchClass(() => Daemon, "spawnGoalProcess", async function (this: Daemon, owner: Process, attached: Process[] | null): Promise<boolean> {
  if (this.procs == null) {
    throw new Error("goal sessions require a configured process store");
  }
  const [existing, found] = this.procs.processGet(owner.id);
  if (!found) {
    const limit = this.effectiveMaxRunning();
    const n = this.procs.processesRunning();
    if (n >= limit) {
      return false;
    }
  }
  const all = [owner, ...(attached ?? [])];
  for (const p of all) {
    try {
      this.procs.processUpsertDefinition(p);
    } catch (err) {
      throw new Error(`write process ${p.id}: ${(err as Error).message}`, { cause: err });
    }
  }
  // Spawning is what makes the goal's session run, as it always was: a
  // process its goal or an earlier spawn left stopped runs again.
  if (found && existing.state === ProcessStopped) {
    for (const p of all) {
      this.procs.processSetState(p.id, ProcessRunning);
    }
  }
  log.info("goal session spawned", "goal_id", owner.goal_id, "role", owner.role);
  if (this.procWake != null) {
    this.procWake();
  }
  return true;
});

// teardownStandingSession removes a standing agent's processes, so it never
// runs again, and stops its session (subtractive reconciliation —
// adr/predefined-agents-design.md §7 v3). Idempotent. The caller archives the
// goal, and only calls this for config-origin goals.
patchClass(() => Daemon, "teardownStandingSession", async function (this: Daemon, _signal: AbortSignal | undefined, goalID: string): Promise<void> {
  if (this.procs != null) {
    let procs: Process[] | null;
    try {
      procs = this.procs.processesOfSession(goalID);
    } catch (err) {
      throw new Error(`list processes of ${goalID}: ${(err as Error).message}`, { cause: err });
    }
    for (const p of procs ?? []) {
      try {
        this.procs.processDelete(p.id);
      } catch (err) {
        throw new Error(`remove process ${p.id}: ${(err as Error).message}`, { cause: err });
      }
    }
  }
  let w: { stop(): void } | undefined;
  let running = false;
  await this.mu.withLock(() => {
    w = this.sessions[goalID];
    running = w != null;
    if (running) {
      delete this.sessions[goalID];
    }
  });
  if (running) {
    w!.stop();
    log.info("standing session stopped", "goal_id", goalID);
  }
  if (this.procWake != null) {
    this.procWake();
  }
});
