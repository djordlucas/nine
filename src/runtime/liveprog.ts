// Port of internal/runtime/liveprog.go.
//
// Live programs (adr/process-sessions.md §2, adr/modular_nine.md §9.10): the
// toolvm is gone, so the two shipped process programs — pursue and reflect —
// are Go loops here, driven through the same ProcessHandler the runner
// implements. A live program waits for triggers with Next, runs model turns
// with Turn, and hands results on with Report. Ordinary tool calls never see
// this: only programs started by the runner run.

// Trigger is what Next returns to a live program. The tagged fields keep the
// exact Go json names (the trigger is marshaled into journal event payloads);
// the `json:"-"` fields are internal and camelCase here.
export interface Trigger {
  // Kind is "clock", "event" or "message".
  kind: string;
  at: Date;
  // Text is a message's text, or a pipe's report.
  text?: string;
  // Event is the journal event an event trigger carries.
  event?: unknown; // Go json.RawMessage
  // From names who sent a message: an operator, a session, or a process.
  from?: string;
  // Piped marks a message a process's pipe delivered, as opposed to one a
  // person sent; the turn it causes is restricted. The program does not see it.
  piped?: boolean;
  // Depth is the trigger's lineage depth; the turns it causes journal one
  // deeper. The program does not see it.
  depth?: number;
  // Goal is the goal a goal-bound process works on, as it stands now.
  goal?: TriggerGoal;
  // Activity is, for a reflect process's clock tick, a digest of what the
  // journal recorded since its last reflection.
  activity?: string;
  // BoardTask is set on a boardworker process's clock tick when the runner
  // claimed a queued board task for it: the task id, so the turn's outcome
  // finishes the task (adr/orchestrator-board.md §5 P3).
  boardTask?: string;
}

// TriggerGoal is the goal a trigger carries to a goal-bound process.
export interface TriggerGoal {
  id: string;
  description: string;
  // Schedule is how often a recurring goal runs; empty for a goal worked on
  // until it is done.
  schedule?: string;
  // Folder is the workspace folder for what the goal produces, ending in a
  // slash (GoalFolder).
  folder?: string;
}

// ProcessHandler is the runner side of a live program: the session the program
// drives.
export interface ProcessHandler {
  // Next blocks until the process's next trigger, or the signal aborts.
  next(signal: AbortSignal | undefined): Promise<Trigger>;
  // Turn runs one model turn in the process's session and returns the reply.
  turn(signal: AbortSignal | undefined, text: string): Promise<string>;
  // Report delivers text to the session the process pipes to, reporting
  // whether it was delivered.
  report(signal: AbortSignal | undefined, text: string): Promise<boolean>;
}

// ProcessToolCaller calls one tool by name on a process's behalf — a standing
// tool's tick. The daemon wires it to the core dispatcher (Go builtins) and the
// plugin manager (MCP plugins).
export interface ProcessToolCaller {
  callProcessTool(signal: AbortSignal | undefined, tool: string, args: unknown): Promise<string>;
}

// ErrStopped is what a ProcessHandler returns when the process has been
// stopped. Compare with === (Go's errors.Is on this sentinel).
export const ErrStopped = new Error("process stopped");

// Live is one running live program.
export class Live {
  err: Error | null = null;
  private readonly ctrl = new AbortController();
  private readonly doneP: Promise<void>;
  private resolveDone!: () => void;

  constructor() {
    this.doneP = new Promise<void>((r) => {
      this.resolveDone = r;
    });
  }

  // abortSignal is the program's context: cancelled only by Stop (Go's
  // context.WithoutCancel(parent) + WithCancel), never by the parent signal.
  get abortSignal(): AbortSignal {
    return this.ctrl.signal;
  }

  // Stop ends the program: its pending Next or Turn fails with ErrStopped.
  stop(): void {
    this.ctrl.abort();
  }

  // Wait blocks until the program ends and returns why.
  async wait(): Promise<Error | null> {
    await this.doneP;
    return this.err;
  }

  /** @internal finish is called by startProgram's goroutine when the program returns. */
  finish(err: Error | null): void {
    this.err = err;
    this.resolveDone();
    this.ctrl.abort(); // Go's cancel() at the end of the goroutine
  }
}

// Program is one live program: a loop over Next/Turn until stopped. Errors
// throw (Go returns error).
export type Program = (signal: AbortSignal | undefined, h: ProcessHandler) => Promise<void>;

// livePrograms is the registry of built-in live programs. pursue drives goal
// sessions and standing agents; reflect drives self-reflection. These were the
// two Live shipped tools; everything else that ran in the sandbox is gone with
// the toolvm (adr/modular_nine.md §9.10).
export const livePrograms: Record<string, Program> = {
  pursue: pursueProgram,
  reflect: reflectProgram,
  boardworker: boardWorkerProgram,
};

// LiveProgram reports whether name is a built-in live program. (Kept
// PascalCase: standing_tools.ts imports it under this name.)
export function LiveProgram(name: string): boolean {
  return name in livePrograms;
}

// startProgram runs name as a live program driven by h, returning once the
// program is running; it runs until it returns, fails, or stop is called.
export function startProgram(parentSignal: AbortSignal | undefined, name: string, h: ProcessHandler): Live {
  const prog = livePrograms[name];
  if (prog === undefined) {
    throw new Error(`unknown live program ${JSON.stringify(name)}`);
  }
  if (h === null || h === undefined) {
    throw new Error("a live process needs a process handler");
  }
  // Go: context.WithCancel(context.WithoutCancel(ctx)) — the child context is
  // cancelled only by Stop, never by the parent, so parentSignal is unused.
  void parentSignal;
  const l = new Live();
  void (async () => {
    let err: Error | null = null;
    try {
      await prog(l.abortSignal, h);
    } catch (e) {
      err = e instanceof Error ? e : new Error(String(e));
    }
    if (l.abortSignal.aborted) {
      l.finish(ErrStopped); // Go: ctx.Err() != nil
    } else if (err === ErrStopped) {
      l.finish(ErrStopped); // Go: errors.Is(err, ErrStopped)
    } else if (err !== null) {
      l.finish(new Error(`live process ${JSON.stringify(name)}: ${err.message}`, { cause: err }));
    } else {
      l.finish(null);
    }
  })();
  return l;
}

// --- pursue — the process behind every goal session and standing agent
// (adr/process-sessions.md §4), ported from the shipped pursue.js. It is bound
// to its goal: Nine starts it while the goal is active and stops it otherwise,
// and hands it the goal with each clock tick. A tick asks the session to work
// on the goal; a message — a condition trigger's finding, piped to this
// session — is put to the session as it is.

async function pursueProgram(signal: AbortSignal | undefined, h: ProcessHandler): Promise<void> {
  for (;;) {
    const t = await h.next(signal);
    if (t.kind === "clock" && t.goal !== undefined && t.goal !== null) {
      await h.turn(signal, pursuePrompt(t.goal));
    } else if (t.kind === "message" && t.text !== "" && t.text !== undefined) {
      await h.turn(signal, t.text);
    }
  }
}

function pursuePrompt(g: TriggerGoal): string {
  if (g.schedule) {
    return recurringGoalPrompt(g);
  }
  return ongoingGoalPrompt(g);
}

function goalFolderNote(g: TriggerGoal): string {
  if (!g.folder) {
    return "";
  }
  return ` Unless the goal names where its output goes, keep what it produces in ${g.folder}: ` +
    "look there first for what earlier turns wrote, and update those files rather than writing new copies elsewhere. " +
    `Earlier turns are not in your context: ${g.folder}notes.md says what they did, if it exists. ` +
    "Before you end, rewrite it in a few lines: what you did, what you found, what is left.";
}

function ongoingGoalPrompt(g: TriggerGoal): string {
  return `Check on goal ${g.id} (${JSON.stringify(g.description)}) and its subtree (goal_get). ` +
    "Take any useful action toward it, including spawning sub-goals or sub-agents. " +
    "If its status should change (e.g. done once attained, or paused if you're stuck), call goal_update_status." +
    goalFolderNote(g);
}

function recurringGoalPrompt(g: TriggerGoal): string {
  let cadence = `on the cron schedule ${JSON.stringify(g.schedule)} (UTC)`;
  if (g.schedule && isSimpleCadence(g.schedule)) {
    cadence = "every " + g.schedule;
  }
  return `This is a scheduled run of recurring goal ${g.id} (${JSON.stringify(g.description)}), which runs ${cadence}. ` +
    "Do the whole job now: find what is new since the last run, then write or update its result. " +
    "Once the result is written and the notes below are updated, end the turn. " +
    "A recurring goal is never done: leave its status active, unless it cannot go on (paused) or should stop for good (archived)." +
    goalFolderNote(g);
}

// isSimpleCadence reports whether s is the <n><unit> form (120s, 30m, 12h).
function isSimpleCadence(s: string): boolean {
  if (s.length < 2) {
    return false;
  }
  const unit = s[s.length - 1]!;
  if (unit !== "s" && unit !== "m" && unit !== "h") {
    return false;
  }
  for (const r of s.slice(0, -1)) {
    if (r < "0" || r > "9") {
      return false;
    }
  }
  return true;
}

// --- reflect — the process behind self-reflection (adr/process-sessions.md
// §4), ported from the shipped reflect.js: on each clock tick, ask the session
// to reflect and update its self-model. Nine hands each tick a digest of what
// the journal recorded since the last reflection, and skips the tick when
// nothing happened.

async function reflectProgram(signal: AbortSignal | undefined, h: ProcessHandler): Promise<void> {
  for (;;) {
    const t = await h.next(signal);
    if (t.kind === "clock") {
      await h.turn(signal, reflectPrompt(t.activity ?? ""));
    }
  }
}

// boardWorkerProgram is the process-backed board worker
// (adr/orchestrator-board.md §5 P3): a live process whose clock tick claims the
// oldest queued board task — the runner does the claiming in Next and stuffs
// the spec into the trigger's Text — and runs one turn on it. The outcome
// finishes the task (process_live.go Turn). With nothing queued, the tick is
// skipped and costs nothing.
async function boardWorkerProgram(signal: AbortSignal | undefined, h: ProcessHandler): Promise<void> {
  for (;;) {
    const t = await h.next(signal);
    if (t.text !== "" && t.text !== undefined) {
      await h.turn(signal, t.text);
    }
  }
}

function reflectPrompt(activity: string): string {
  let head = "Reflect on your recent sessions.\n";
  if (activity !== "") {
    head = "Since your last reflection, the journal recorded:\n" + activity + "\n";
  }
  return head +
    "Use memory_set to update:\n" +
    "- `self/capabilities`: a concise description of what you can currently do\n" +
    "- `self/learned`: append a short dated entry with what this activity teaches about how you work: " +
    "what failed and why, what wasted effort or tokens, what worked. Skip what earlier entries already say.\n" +
    "Be brief and factual. Do not ask questions.";
}
