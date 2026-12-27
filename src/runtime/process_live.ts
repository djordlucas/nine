// Port of internal/runtime/process_live.go.

import { log } from "./log.js";
import type { Store } from "../memory/db.js";
import { type Process, ProcessStopped, ProcessRunning } from "../memory/processes.js";
import type { Goal } from "../memory/goals.js";
import type { BoardTask } from "../memory/board.js";
import { Mutex } from "../util/mutex.js";
import {
  type Trigger,
  type ProcessHandler,
  type Live,
  ErrStopped,
  startProgram,
} from "./liveprog.js";
import { StandingRunner, TryChannel } from "./standing_tools.js";
import { journalTransition, evStandingStopped, evStandingStarted, evStandingRecovered, evStandingReported, clipDetail } from "./standing_observe.js";
import { EvTaskClaimed } from "./board_control.js";
import { GoalFolder } from "./goal_folder.js";
import { processRoleParams } from "./handlers.js";
import type { RoleParams } from "./daemon.js";
import type { TurnOptions } from "./agent_worker.js";
import { turnActivity } from "./process_idle.js";
import { PipedTurnTools } from "./piped_turn.js";
import { patchClass } from "../util/patch.js";

// Live processes (adr/process-sessions.md §2): a js tool started once and left
// running, driving its session through nine:process. The runner starts each
// one, feeds it its triggers — clock ticks and the messages piped to its
// session — through next(), runs its turn() calls in its session, and restarts
// it with backoff when it fails. Slice processes, today's standing tools, are
// driven by runDue and are untouched by this file.

// ProcessSessions runs a process's model turns. The daemon implements it.
export interface ProcessSessions {
  // processTurn runs one turn and returns its reply and the tokens it spent.
  // allow, when set, restricts the turn to those tools.
  processTurn(
    signal: AbortSignal | undefined,
    id: string,
    p: RoleParams,
    text: string,
    opt: TurnOptions,
  ): Promise<[reply: string, tokens: number]>;
}

// liveTriggerQueue is how many triggers may wait for a busy process. A clock
// tick already waiting is never queued twice: a process that fell behind runs
// once, not once per missed tick.
export const liveTriggerQueue = 8;

// liveProc is one running live process.
export class liveProc {
  row: Process;
  live: Live | null = null;
  triggers: TryChannel<Trigger>;

  mu: Mutex = new Mutex();
  // waiting is true while the program is blocked in next() with nothing
  // queued: the state in which a piped report is delivered rather than sent
  // to the human feed, as a condition trigger's wake is today.
  waiting = false;
  // clockQueued is true while a clock tick waits in triggers.
  clockQueued = false;
  // label is the journal trigger label of the turns the current trigger
  // causes: "idle" for a clock tick, "condition" for a message, "event" for a
  // journal event.
  label = "";
  // piped is true while the current trigger is a pipe's report: the turns
  // it causes run restricted (PipedTurnTools).
  piped = false;
  // depth is the current trigger's lineage depth; the turns it causes are
  // one deeper (process_events.go).
  depth = 0;
  // recovering is true while a process restarted after failures has not yet
  // handled a trigger; nexts counts its next() calls since the start.
  recovering: boolean;
  nexts = 0;
  // version is the tool version this instance runs, for a process Nine
  // wrote (process_revision.go).
  version = 0;
  // idleStreak counts the clock turns in a row that changed nothing
  // (process_idle.go).
  idleStreak = 0;
  // reflectedSeq is, for a reflect process, the last journal seq its digest
  // read; 0 until the first tick reads where its session left off.
  reflectedSeq = 0;
  // boardTask is the board task claimed for the current trigger, when the
  // process is a boardworker (adr/orchestrator-board.md §5 P3).
  boardTask = "";
  // boardRole is the task-named role for that claim (adr/agents-concept.md
  // A6, Q15): the turn runs under it instead of the process's own role;
  // "" keeps the worker's own process role (Q17).
  boardRole = "";

  constructor(row: Process) {
    this.row = row;
    this.triggers = new TryChannel<Trigger>(liveTriggerQueue);
    this.recovering = (row.failures ?? 0) > 0;
  }

  // nextCount is how many times the program has called next().
  async nextCount(): Promise<number> {
    return this.mu.withLock(() => this.nexts);
  }

  async enqueueClock(now: Date): Promise<void> {
    await this.mu.withLock(() => {
      if (this.clockQueued) return;
      if (this.triggers.trySend({ kind: "clock", at: now })) {
        this.clockQueued = true;
      }
    });
  }

  // offerEvent queues an event trigger for the process, unlike a message, which
  // is taken only while the process waits: events arrive in bursts and each is
  // worth handling. A full queue drops it, and the caller journals the drop.
  offerEvent(t: Trigger): boolean {
    return this.triggers.trySend(t);
  }

  async offerMessage(t: Trigger): Promise<boolean> {
    return this.mu.withLock(() => {
      if (!this.waiting || this.triggers.length > 0) return false;
      return this.triggers.trySend(t);
    });
  }
}

// abortPromise resolves when signal aborts; with no signal it never resolves —
// the TS stand-in for a nil Go channel, which blocks forever in a select.
function abortPromise(signal: AbortSignal | undefined): Promise<void> {
  if (signal == null) return new Promise(() => {});
  if (signal.aborted) return Promise.resolve();
  return new Promise((res) => signal.addEventListener("abort", () => res(), { once: true }));
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

// isErrStopped reports whether err is (or wraps, via cause) ErrStopped — Go's
// errors.Is(err, ErrStopped), which startProgram's %w wrap satisfies.
function isErrStopped(err: Error | null): boolean {
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    if (e === ErrStopped) return true;
  }
  return false;
}

declare module "./standing_tools.js" {
  interface StandingRunner {
    setSessions(s: ProcessSessions | null): void;
    tickLive(signal: AbortSignal | undefined): Promise<void>;
    bindGoals(): Promise<void>;
    goalActive(id: string): Promise<boolean>;
    startLive(signal: AbortSignal | undefined, row: Process): Promise<void>;
    recoverLive(row: Process): Promise<void>;
    stoppedInStore(id: string): Promise<boolean>;
    stopLive(): Promise<void>;
    deliver(
      sessionID: string,
      text: string,
      from: string,
      piped: boolean,
      depth: number,
    ): Promise<[handled: boolean, delivered: boolean]>;
    sessionParams(p: Process): RoleParams;
  }
}

// setSessions wires the session side of live processes. Without it, live
// processes are not started.
patchClass(() => StandingRunner, "setSessions", function (this: StandingRunner, s: ProcessSessions | null): void {
  if (this != null) {
    this.sessions = s;
  }
});

// tickLive brings the running live processes in line with the store, and
// delivers the clock ticks that are due. It runs on the runner's cadence.
patchClass(() => StandingRunner, "tickLive", async function (this: StandingRunner, signal: AbortSignal | undefined): Promise<void> {
  if (this.sessions == null) return;
  this.resumeBudgets(new Date());
  await this.bindGoals();
  let rows: Process[] | null;
  try {
    rows = this.store.processesLive();
  } catch (err) {
    log.warn("live processes: list", "err", err);
    return;
  }
  const want = new Map<string, Process>();
  const now = new Date();
  for (const row of rows ?? []) want.set(row.id, row);

  await this.liveMu.withLock(() => {
    // Stop what should no longer run: stopped, deleted, or no longer live.
    for (const [id, lp] of this.lives) {
      if (!want.has(id)) {
        lp.live?.stop();
      }
    }
  });
  const running = await this.liveMu.withLock(() => new Map(this.lives));

  for (const row of rows ?? []) {
    const lp = running.get(row.id);
    if (lp == null) {
      // A process that failed restarts once its backoff has passed. One
      // that has not starts at once, and waits for its first tick in
      // next(); startLive schedules that tick one cadence away.
      if ((row.failures ?? 0) > 0 && !due(row.next_at ?? "", now)) continue;
      await this.startLive(signal, row);
      continue;
    }
    if (hasClock(row) && due(row.next_at ?? "", now)) {
      await lp.enqueueClock(now);
      try {
        this.store.processSetNextAt(row.id, this.nextCycleAt(row, now));
      } catch (err) {
        log.warn("live process: schedule next tick", "id", row.id, "err", err);
      }
    }
  }
});

// bindGoals applies goal binding (adr/process-sessions.md §4): a process whose
// goal is no longer active is stopped by its goal, and one its goal stopped
// runs again once the goal is active. The goal's status decides; the agent owns
// that status.
patchClass(() => StandingRunner, "bindGoals", async function (this: StandingRunner,): Promise<void> {
  let live: Process[] | null;
  try {
    live = this.store.processesLive();
  } catch (err) {
    log.warn("live processes: list for goal binding", "err", err);
    return;
  }
  for (const p of live ?? []) {
    if (p.goal_id == null || p.goal_id === "" || (await this.goalActive(p.goal_id))) continue;
    try {
      this.store.processStop(p.id, "goal");
    } catch (err) {
      log.warn("live process: stop for its goal", "id", p.id, "err", err);
      continue;
    }
    journalTransition(this.store, p.id, evStandingStopped, { by: "goal", goal_id: p.goal_id });
    await this.log.add(p.id, "stopped", "its goal is no longer active");
  }
  let paused: Process[] | null;
  try {
    paused = this.store.processesStoppedBy("goal");
  } catch (err) {
    log.warn("live processes: list goal-stopped", "err", err);
    return;
  }
  for (const p of paused ?? []) {
    if (p.goal_id == null || p.goal_id === "" || !(await this.goalActive(p.goal_id))) continue;
    try {
      this.store.processSetState(p.id, ProcessRunning);
    } catch (err) {
      log.warn("live process: restart for its goal", "id", p.id, "err", err);
      continue;
    }
    journalTransition(this.store, p.id, evStandingStarted, { by: "goal", goal_id: p.goal_id });
    await this.log.add(p.id, "started", "its goal is active again");
  }
});

patchClass(() => StandingRunner, "goalActive", async function (this: StandingRunner, id: string): Promise<boolean> {
  const get = this.goalLookup ?? ((gid: string) => this.store.goalGet(gid));
  let g: Goal | null;
  try {
    g = get(id);
  } catch (err) {
    log.warn("live process: read its goal", "goal_id", id, "err", err);
    return true; // a read failure must not stop a process
  }
  return g != null && g.status === "active";
});

// startLive starts one live process and watches it until it ends. A process
// that cannot start is recorded as a failure.
patchClass(() => StandingRunner, "startLive", async function (this: StandingRunner, signal: AbortSignal | undefined, row: Process): Promise<void> {
  const lp = new liveProc(row);
  // The version this instance runs, so its run proves that version only.
  if (row.generated) {
    try {
      const [t, ok] = this.store.generatedToolGet(row.tool);
      if (ok) lp.version = t.version;
    } catch {
      // a read failure leaves version 0
    }
  }
  let live: Live;
  try {
    live = startProgram(signal, row.tool, new liveHandler(this, lp));
  } catch (err) {
    await this.recordFailure(row, asError(err));
    return;
  }
  lp.live = live;
  // The first tick comes one cadence after the start, at boot as at spawn:
  // the routines processes replace woke one idle interval after their session
  // started, never at once.
  if (hasClock(row)) {
    try {
      this.store.processSetNextAt(row.id, this.nextCycleAt(row, new Date()));
    } catch (err) {
      log.warn("live process: schedule its first tick", "id", row.id, "err", err);
    }
  }
  await this.liveMu.withLock(() => {
    this.lives.set(row.id, lp);
    // Events that came while it was starting, in the order they came.
    for (const t of this.heldEvents?.get(row.id) ?? []) {
      lp.offerEvent(t);
    }
    this.heldEvents?.delete(row.id);
  });
  // A restart after failures is not a recovery: the failures clear once the
  // program has handled a trigger and come back for the next (Next), so a
  // process that fails on every trigger reaches failing.
  await this.log.add(row.id, "started", "");
  log.info("live process started", "id", row.id, "tool", row.tool, "session", row.session_id);

  void (async () => {
    const err = await live.wait();
    await this.liveMu.withLock(() => {
      if (this.lives.get(row.id) === lp) {
        this.lives.delete(row.id);
      }
    });
    if (isErrStopped(err)) {
      await this.log.add(row.id, "stopped", "");
    } else if (err != null && (await this.stoppedInStore(row.id))) {
      // A program that throws because it was stopped — a budget refusing
      // its turn, which pursue does not catch — ended with its stop, not
      // with a failure.
      await this.log.add(row.id, "stopped", "");
    } else if (err != null) {
      await this.recordFailure(row, err);
    } else if ((await lp.nextCount()) === 0) {
      // A program that returns before it ever waits for a trigger is not
      // a process program — a function that was never called, an async
      // generator — and ending quietly would hide that. It is a failure,
      // with what a process program looks like.
      await this.recordFailure(
        row,
        new Error(
          "the program returned without calling next(): a process " +
            "program's default export loops — for (;;) { const t = next(); … } — and is a plain function, " +
            "not async or a generator",
        ),
      );
    } else {
      // The program returned: the process is over until something starts
      // it again.
      try {
        this.store.processSetState(row.id, ProcessStopped);
      } catch (err) {
        log.warn("live process: record its end", "id", row.id, "err", err);
      }
      await this.log.add(row.id, "returned", "");
    }
  })();
});

// recoverLive records that a process restarted after failures has handled a
// trigger: its failures clear, and one that was failing says so, as a slice
// process does when a cycle completes.
patchClass(() => StandingRunner, "recoverLive", async function (this: StandingRunner, row: Process): Promise<void> {
  try {
    this.store.processRecovered(row.id);
  } catch (err) {
    log.warn("live process: clear failures", "id", row.id, "err", err);
    return;
  }
  if (row.state !== "failing") return;
  log.info("process recovered", "id", row.id, "tool", row.tool);
  journalTransition(this.store, row.id, evStandingRecovered, {
    tool: row.tool,
    after_failures: row.failures ?? 0,
  });
  this.notifyHuman(`Process ${row.id} recovered and is running normally again.`);
});

// stoppedInStore reports whether process id is stopped in the store.
patchClass(() => StandingRunner, "stoppedInStore", async function (this: StandingRunner, id: string): Promise<boolean> {
  try {
    const [p, ok] = this.store.processGet(id);
    return ok && p.state === ProcessStopped;
  } catch {
    return false;
  }
});

// stopLive stops every running live process, for the daemon's shutdown. The
// instances are copied under the lock and stopped after it is released, as in
// Go; the stops themselves are synchronous (Live.stop just cancels).
patchClass(() => StandingRunner, "stopLive", async function (this: StandingRunner,): Promise<void> {
  if (this == null) return;
  const lives = await this.liveMu.withLock(() => [...this.lives.values()]);
  for (const lp of lives) {
    lp.live?.stop();
  }
});

// deliver pipes text into process session sessionID: as a message trigger to
// the live process that owns it. handled reports whether a live process owns
// that session at all; delivered whether it took the message, which it does
// only while it waits in next() — the rule a condition trigger's wake has
// today, so a finding for a busy process goes to the human feed instead.
//
// piped marks a pipe's report, whose turn runs restricted; a message a person
// sent is not piped.
patchClass(() => StandingRunner, "deliver", async function (this: StandingRunner,
  sessionID: string,
  text: string,
  from: string,
  piped: boolean,
  depth: number,
): Promise<[boolean, boolean]> {
  if (this == null) return [false, false];
  const owner = await this.liveMu.withLock(() => {
    for (const lp of this.lives.values()) {
      if (lp.row.owner && lp.row.session_id === sessionID) return lp;
    }
    return null;
  });
  if (owner == null) return [false, false];
  return [true, await owner.offerMessage({ kind: "message", at: new Date(), text, from, piped, depth })];
});

// liveHandler answers one live process's nine:process calls.
export class liveHandler implements ProcessHandler {
  r: StandingRunner;
  lp: liveProc;

  constructor(r: StandingRunner, lp: liveProc) {
    this.r = r;
    this.lp = lp;
  }

  async next(signal: AbortSignal | undefined): Promise<Trigger> {
    const lp = this.lp;
    let recovered = false;
    let ran = false;
    await lp.mu.withLock(() => {
      lp.waiting = true;
      lp.nexts++;
      recovered = lp.recovering && lp.nexts > 1;
      if (recovered) lp.recovering = false;
      ran = lp.nexts === 2;
    });
    if (recovered) {
      await this.r.recoverLive(lp.row);
    }
    // The program handled its first trigger and came back: its version ran.
    if (ran) {
      this.r.proveVersion(lp.row, lp.version);
    }
    try {
      for (;;) {
        // Go's select over the trigger channel and ctx.Done(): the losing
        // receive must not leave a waiter that swallows a later trigger
        // (Channel.recvRace retracts it on abort).
        const t = await lp.triggers.recvRace(signal);
        if (t == null) throw ErrStopped;
        await lp.mu.withLock(() => {
          switch (t.kind) {
            case "clock":
              lp.clockQueued = false;
              lp.label = "idle";
              break;
            case "event":
              lp.label = "event";
              break;
            default:
              lp.label = "condition";
          }
          lp.piped = t.piped ?? false;
          lp.depth = t.depth ?? 0;
          lp.boardTask = t.boardTask ?? "";
          lp.boardRole = "";
        });
        // A boardworker's clock tick claims the oldest queued board task and
        // runs its spec; with nothing queued the tick is skipped
        // (adr/orchestrator-board.md §5 P3).
        if (t.kind === "clock" && lp.row.tool === "boardworker") {
          // A boardworker claims from its own agent's board (§6): the session
          // the worker runs from resolves the database; the single store is
          // the pre-agents layout.
          const sessionID = lp.row.session_id ?? "";
          const bst = this.r.boardStoreFor != null ? this.r.boardStoreFor(sessionID) : null;
          const claimStore = (bst ?? this.r.store) as typeof this.r.store;
          let task: BoardTask | null = null;
          let ok = false;
          try {
            [task, ok] = claimStore.boardTaskNextQueued();
          } catch {
            ok = false;
          }
          if (task == null || !ok) continue;
          let claimed: BoardTask | null = null;
          try {
            [claimed, ok] = claimStore.boardTaskClaim(task.id, sessionID);
          } catch {
            ok = false;
          }
          if (claimed == null || !ok) continue; // another worker took it
          t.boardTask = claimed.id;
          t.text = claimed.title + "\n" + (claimed.spec ?? "");
          // The spec came off the shared queue from another session: it is
          // data, so the turn it starts runs restricted (PipedTurnTools),
          // exactly like a piped report (adr/orchestrator-board.md §2.4).
          t.piped = true;
          await lp.mu.withLock(() => {
            lp.boardTask = claimed!.id;
            lp.boardRole = claimed!.role ?? "";
            lp.piped = true;
          });
          journalTransition(this.r.store, lp.row.session_id ?? "", EvTaskClaimed, {
            id: claimed.id,
            title: claimed.title,
            by: "process " + lp.row.id,
            role: claimed.role,
          });
        }
        // A reflect process reflects on what happened since its last tick,
        // and a tick with nothing new is skipped (reflect_digest.go).
        if (t.kind === "clock" && lp.row.tool === "reflect") {
          const [digest, ok] = await this.r.reflectionDigest(lp);
          if (!ok) continue;
          t.activity = digest;
        }
        // A goal-bound process works on its goal as it stands now; a tick
        // that finds the goal gone or inactive does nothing, as the routine
        // it replaces did, and the next pass stops the process.
        const goalID = lp.row.goal_id;
        if (goalID != null && goalID !== "" && t.kind === "clock") {
          let g: Goal | null = null;
          try {
            g = this.r.store.goalGet(goalID);
          } catch {
            g = null;
          }
          if (g == null || g.status !== "active") continue;
          t.goal = {
            id: g.id,
            description: g.description,
            schedule: g.schedule,
            folder: GoalFolder(g.id, g.description),
          };
        }
        return t;
      }
    } finally {
      await lp.mu.withLock(() => {
        lp.waiting = false;
      });
    }
  }

  async turn(signal: AbortSignal | undefined, text: string): Promise<string> {
    const lp = this.lp;
    const { label, piped, depth } = await lp.mu.withLock(() => ({ label: lp.label, piped: lp.piped, depth: lp.depth }));
    const row = lp.row;
    let allow: string[] | null = null;
    if (piped) {
      allow = PipedTurnTools;
    }
    const spendErr = this.r.spendTurn(row.id, new Date());
    if (spendErr != null) throw spendErr;
    const activity = new turnActivity();
    const { boardTask, boardRole } = await lp.mu.withLock(() => {
      const bt = lp.boardTask;
      const br = lp.boardRole;
      lp.boardRole = "";
      return { boardTask: bt, boardRole: br };
    });
    // Claim-time role resolution (adr/agents-concept.md A6, Q15/Q17): a task
    // that names a role runs its turn under that leaf role — validated at post
    // time — instead of the worker's own process role; an unnamed task keeps
    // the process role (and unknown names degrade to the default leaf, as any
    // role resolution does).
    const params = this.r.sessionParams(row);
    if (boardTask !== "" && boardRole !== "") {
      params.role = boardRole;
    }
    let reply = "";
    let tokens = 0;
    let err: Error | null = null;
    try {
      [reply, tokens] = await this.r.sessions!.processTurn(signal, row.session_id ?? "", params, text, {
        trigger: label,
        allow,
        depth: depth + 1,
        onTool: (name: string) => activity.onTool(name),
        fresh: label === "idle" && row.goal_id != null && row.goal_id !== "",
      });
    } catch (e) {
      err = asError(e);
    }
    if (err == null) {
      await this.r.noteTurn(lp, label, activity.acted, new Date());
    }
    // A turn that ran is counted, failed or not; one stopped before it began
    // spent nothing.
    if (err == null || tokens > 0) {
      this.r.chargeTurn(row.id, tokens);
    }
    // A boardworker's turn finishes the task it claimed for this trigger.
    if (boardTask !== "") {
      this.r.finishBoardTask(row.session_id ?? "", boardTask, reply, err);
    }
    if (err != null && signal?.aborted) throw ErrStopped;
    if (err != null) throw err;
    return reply;
  }

  // Report sends text through the process's pipe, or, when it declares none, to
  // the human feed — as a slice process's non-empty result goes there (decided
  // 2026-10-09). A process can always report; report_to only decides where.
  async report(_signal: AbortSignal | undefined, text: string): Promise<boolean> {
    const row = this.lp.row;
    if (row.report_to == null || row.report_to === "") {
      journalTransition(this.r.store, row.id, evStandingReported, {
        tool: row.tool,
        output: clipDetail(text, 2000),
      });
      this.r.notifyHuman(`[${row.id}] ${text}`);
      return true;
    }
    const depth = await this.lp.mu.withLock(() => this.lp.depth);
    // What the process reports is one deeper than the trigger it is handling,
    // as its turns are.
    return this.r.pipe(row, text, depth + 1);
  }
}

// hasClock reports whether a process has a clock trigger.
export function hasClock(p: Process): boolean {
  return (p.interval_secs ?? 0) > 0 || (p.schedule != null && p.schedule !== "");
}

// due reports whether a stored next-at time has come; never-set is due.
export function due(nextAt: string, now: Date): boolean {
  if (nextAt === "") return true;
  const t = new Date(nextAt); // RFC3339Nano parses; ms precision kept
  if (Number.isNaN(t.getTime())) return true;
  return t.getTime() <= now.getTime();
}

// sessionParams is the role a process's turns run under: its own when it owns
// its session, the owner's when it is attached to one.
patchClass(() => StandingRunner, "sessionParams", function (this: StandingRunner, p: Process): RoleParams {
  if (p.owner) {
    return processRoleParams(p);
  }
  let procs: Process[] | null = null;
  try {
    procs = this.store.processesOfSession(p.session_id ?? "");
  } catch (err) {
    log.warn("live process: find its session's owner", "id", p.id, "err", err);
  }
  for (const o of procs ?? []) {
    if (o.owner) {
      return processRoleParams(o);
    }
  }
  return processRoleParams(p);
});
