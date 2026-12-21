// Port of internal/runtime/process_control.go.

import { log } from "./log.js";
import type { Store } from "../memory/db.js";
import { type Process, ProcessRunning, ProcessStopped } from "../memory/processes.js";
import { StandingRunner } from "./standing_tools.js";
import { type StandingLogEntry } from "./standing_observe.js";
import { journalTransition, evStandingStarted, evStandingStopped, triggerText } from "./standing_observe.js";
import { decodeEventTrigger, rfc3339 } from "./process_events.js";
import { budgetResetAt } from "./process_budget.js";
import { DefaultMaxRunning } from "./goal_session.js";
import { patchClass } from "../util/patch.js";

// The roster and control of processes (adr/process-sessions.md §9): what a
// model's process tools and the operator's `nine process` both read and act
// through. The difference between the two is who acts, which the start rule
// turns on.

// Who acts on a process. A stop records it, and it decides who may start the
// process again.
export const ByOperator = "operator";
export const ByModel = "model";

// ProcessStatus is one process as the roster reports it.
//
// Wire type: property names are the json tag names.
export interface ProcessStatus {
  id: string;
  tool: string;
  mode: string;
  state: string;
  stopped_by?: string;
  stopped_at?: string;
  trigger: string;
  // Session is the session a live process drives; Attached marks one that
  // runs in another process's session.
  session?: string;
  attached?: boolean;
  goal?: string;
  report_to?: string;
  role?: string;

  budget: ProcessBudgetStatus;

  // On lists the journal events that trigger it; EventContent says whether
  // it receives their content.
  on?: string[];
  event_content?: boolean;

  // Version is the program's version, for a process Nine wrote; Probation
  // says it has not yet run and is rolled back if it fails first.
  version?: number;
  probation?: boolean;

  calls?: number;
  cycles?: number;
  failures?: number;
  last_error?: string;
  last_call_at?: string;
  next_at?: string;
  generated?: boolean;

  recent?: StandingLogEntry[];
}

// ProcessBudgetStatus is a process's budget and what its day has used.
//
// Wire type: property names are the json tag names.
export interface ProcessBudgetStatus {
  turns: number;
  turns_per_day: number;
  tokens: number;
  tokens_per_day: number;
  resets_at?: string;
}

declare module "./standing_tools.js" {
  interface StandingRunner {
    setMaxRunning(n: number): void;
    statusOf(p: Process, recent: StandingLogEntry[] | null): ProcessStatus;
    processes(): ProcessStatus[] | null;
    processOf(id: string, n: number): Promise<[ProcessStatus, boolean]>;
    startProcess(id: string, by: string): Promise<void>;
    stopProcess(id: string, by: string): Promise<void>;
    sendProcess(id: string, text: string, from: string): Promise<void>;
  }
}

// setMaxRunning sets [processes] max_running, which a start counts against.
// <= 0 is the default.
patchClass(() => StandingRunner, "setMaxRunning", function (this: StandingRunner, n: number): void {
  if (this != null) {
    this.maxRunning = n;
  }
});

// zeroProcessStatus is the Go ProcessStatus{} zero value (returned alongside
// ok=false).
function zeroProcessStatus(): ProcessStatus {
  return {
    id: "",
    tool: "",
    mode: "",
    state: "",
    trigger: "",
    budget: { turns: 0, turns_per_day: 0, tokens: 0, tokens_per_day: 0 },
  };
}

// omit maps a Go zero value to undefined so omitempty fields stay omitted on the
// wire, exactly as encoding/json treats them.
const omit = <T>(v: T | undefined): T | undefined => (v === "" || v === 0 || v === false || v == null ? undefined : v);

patchClass(() => StandingRunner, "statusOf", function (this: StandingRunner, p: Process, recent: StandingLogEntry[] | null): ProcessStatus {
  const lim = this.budgetOf(p);
  const b: ProcessBudgetStatus = {
    turns: p.usage_turns ?? 0,
    turns_per_day: lim.turns_per_day,
    tokens: p.usage_tokens ?? 0,
    tokens_per_day: lim.tokens_per_day,
  };
  const [at, ok] = budgetResetAt(p);
  if (ok) {
    b.resets_at = rfc3339(at); // Go: at.UTC().Format(time.RFC3339)
  }
  const [on] = decodeEventTrigger(p.on_events ?? "", p.event_filter ?? "");
  let version = 0;
  let probation = false;
  if (p.generated) {
    try {
      const [t, tOk] = this.store.generatedToolGet(p.tool);
      if (tOk) {
        version = t.version;
        probation = t.probation ?? false;
      }
    } catch {
      // a read failure leaves the zero values
    }
  }
  return {
    on: on.length > 0 ? on : undefined,
    event_content: omit(p.event_content),
    version: omit(version),
    probation: omit(probation),
    id: p.id,
    tool: p.tool,
    mode: p.mode,
    state: p.state,
    stopped_by: omit(p.stopped_by),
    stopped_at: omit(p.stopped_at),
    trigger: triggerText(p),
    session: omit(p.session_id),
    attached: (p.session_id != null && p.session_id !== "" && !p.owner) || undefined,
    goal: omit(p.goal_id),
    report_to: omit(p.report_to),
    role: omit(p.role),
    budget: b,
    calls: omit(p.calls),
    cycles: omit(p.cycles),
    failures: omit(p.failures),
    last_error: omit(p.last_error),
    last_call_at: omit(p.last_call_at),
    next_at: omit(p.next_at),
    generated: omit(p.generated),
    recent: recent != null && recent.length > 0 ? recent : undefined,
  };
});

// processes returns every process, by id.
patchClass(() => StandingRunner, "processes", function (this: StandingRunner,): ProcessStatus[] | null {
  if (this == null) return null;
  const rows = this.store.processList();
  const out: ProcessStatus[] = [];
  for (const p of rows ?? []) {
    out.push(this.statusOf(p, null));
  }
  return out;
});

// processOf returns one process with up to n recent activity entries.
patchClass(() => StandingRunner, "processOf", async function (this: StandingRunner, id: string, n: number): Promise<[ProcessStatus, boolean]> {
  if (this == null) return [zeroProcessStatus(), false];
  const [_p, ok] = this.store.processGet(id);
  if (!ok) return [zeroProcessStatus(), ok];
  return [this.statusOf(_p, await this.log.recent(id, n)), true];
});

// ErrUnknownProcess is the error for an id no process has.
export const ErrUnknownProcess = new Error("no such process");

// mustGet is the shared read: the zero Process plus an error naming the id.
function mustGet(r: StandingRunner, id: string): Process {
  if (r == null) throw new Error("processes are not enabled here");
  const [p, ok] = r.store.processGet(id);
  if (!ok) {
    throw new Error(`${ErrUnknownProcess.message}: ${JSON.stringify(id)} (process_list shows them)`, { cause: ErrUnknownProcess });
  }
  return p;
}

// startProcess starts a stopped process on behalf of by. The operator may start
// any process. A model may start any stopped process except one the operator
// stopped, one its goal stopped, or one its budget paused until the budget
// resets (adr/process-sessions.md §9). Either way a start counts against
// max_running.
patchClass(() => StandingRunner, "startProcess", async function (this: StandingRunner, id: string, by: string): Promise<void> {
  const p = mustGet(this, id);
  if (p.state === ProcessRunning) {
    throw new Error(`process ${id} is already running`);
  }
  if (p.state === ProcessStopped && by === ByModel) {
    const err = modelMayStart(p, new Date());
    if (err != null) throw err;
  }
  if (p.state === ProcessStopped) {
    let limit = this.maxRunning;
    if (limit <= 0) limit = DefaultMaxRunning;
    const n = this.store.processesRunning();
    if (n >= limit) {
      // "Stop one first" here led models to stop another process they had
      // been told to leave running. Which process to give up is the
      // person's call, so the message sends the model back to them.
      throw new Error(
        `process ${id} not started: ${n} processes are running, the maximum on this instance ([processes] max_running). Report this to the person rather than stopping another process unless they asked you to`,
      );
    }
  }
  // Starting a failing process means "try again now": its failures clear and
  // it runs at once rather than waiting out its backoff.
  this.store.processSetState(id, ProcessRunning);
  if (p.stopped_by === "budget") {
    try {
      this.store.processUsageReset(id);
    } catch (err) {
      log.warn("process start: reset its budget day", "id", id, "err", err);
    }
  }
  journalTransition(this.store, id, evStandingStarted, { by });
  await this.log.add(id, "started", "by " + by);
  log.info("process started", "id", id, "by", by);
  this.wake();
});

// modelMayStart applies the start rule's refusals, each naming its reason.
// Exported for the tests, the way Go's export_test.go exposes it.
export function modelMayStart(p: Process, now: Date): Error | null {
  switch (p.stopped_by) {
    case ByOperator:
      return new Error(`process ${p.id} was stopped by the operator${onDate(p.stopped_at ?? "")}; only the operator can start it`);
    case "goal":
      return new Error(
        `process ${p.id} was stopped by its goal ${p.goal_id}, whose status decides whether it runs; reactivate the goal (goal_update_status) instead`,
      );
    case "budget": {
      const [at, ok] = budgetResetAt(p);
      if (ok && at.getTime() > now.getTime()) {
        return new Error(`process ${p.id} is paused by its budget until ${rfc3339(at)}, when it runs again by itself`);
      }
      return null;
    }
  }
  return null;
}

function onDate(at: string): string {
  const t = new Date(at);
  if (Number.isNaN(t.getTime())) return "";
  return " on " + t.toISOString().slice(0, 10); // Go: t.UTC().Format("2006-01-02")
}

// stopProcess stops a process on behalf of by, which records who stopped it.
// Its instance closes on the next pass.
patchClass(() => StandingRunner, "stopProcess", async function (this: StandingRunner, id: string, by: string): Promise<void> {
  const p = mustGet(this, id);
  if (p.state === ProcessStopped) {
    throw new Error(`process ${id} is already stopped (by ${p.stopped_by})`);
  }
  this.store.processStop(id, by);
  journalTransition(this.store, id, evStandingStopped, { by });
  await this.log.add(id, "stopped", "by " + by);
  log.info("process stopped", "id", id, "by", by);
  this.wake();
});

// sendProcess gives a live process a message as its next trigger, labelled
// with its sender. Unlike a pipe, a send the process cannot take now is
// refused rather than sent to the human feed: the sender is a model that can
// try again.
//
// from names the sender in the label: "conversation <id>", "the operator".
patchClass(() => StandingRunner, "sendProcess", async function (this: StandingRunner, id: string, text: string, from: string): Promise<void> {
  const p = mustGet(this, id);
  if (p.mode !== "live") {
    throw new Error(`process ${id} is a slice process, called on its trigger with no session to message`);
  }
  if (p.state === ProcessStopped) {
    throw new Error(`process ${id} is stopped; start it first`);
  }
  // A person's message starts a new lineage: depth 0, like their own turn.
  const [handled, delivered] = await this.deliver(p.session_id ?? "", `[From ${from}: ${text}]`, from, false, 0);
  if (!handled) {
    throw new Error(`process ${id} is not running yet; try again in a moment`);
  }
  if (!delivered) {
    throw new Error(`process ${id} is busy with a trigger and did not take the message; send it again later`);
  }
});

// modelProcesses is the process tools' view: every action is a model's. The
// runner is assigned after construction (assembly wires it: new modelProcesses()
// then mp.r = runner).
export class modelProcesses {
  r: StandingRunner | null;

  constructor(r?: StandingRunner | null) {
    this.r = r ?? null; // assembly may also assign mp.r after construction
  }

  processList(): ProcessStatus[] | null {
    return this.r?.processes() ?? null;
  }

  async processShow(id: string): Promise<ProcessStatus> {
    const r = this.r;
    if (r == null) throw new Error("processes are not enabled here");
    const [st, ok] = await r.processOf(id, 10);
    if (!ok) {
      throw new Error(`${ErrUnknownProcess.message}: ${JSON.stringify(id)} (process_list shows them)`, { cause: ErrUnknownProcess });
    }
    return st;
  }

  processSend(id: string, text: string, agentID: string): Promise<void> {
    const r = this.r;
    if (r == null) return Promise.reject(new Error("processes are not enabled here"));
    return r.sendProcess(id, text, "conversation " + agentID);
  }

  processStart(id: string): Promise<void> {
    const r = this.r;
    if (r == null) return Promise.reject(new Error("processes are not enabled here"));
    return r.startProcess(id, ByModel);
  }

  processStop(id: string): Promise<void> {
    const r = this.r;
    if (r == null) return Promise.reject(new Error("processes are not enabled here"));
    return r.stopProcess(id, ByModel);
  }
}
