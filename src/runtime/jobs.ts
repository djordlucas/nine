// Port of internal/runtime/jobs.go.

import { randomBytes } from "node:crypto";

import { log } from "./log.js";
import type { JobStarter } from "../agent/dispatcher.js";
import type { Store } from "../memory/db.js";
import { type Job, jobTerminal } from "../memory/jobs.js";
import type { Manager, Plugin } from "../plugin/manager.js";
import { JobCancelled, JobDone, JobFailed, JobRunning } from "../plugin/jobstate.js";
import { newID } from "../util/ids.js";
import { DefaultJobMinDelayMS } from "./standing_tools.js";
import type { JobWaiters } from "./job_waiters.js";
import { spillPath } from "./spill.js";

// DefaultMaxJobsTotal bounds the daemon's outstanding jobs across every
// conversation and both backends when [plugins].max_jobs_total is unset. Four
// conversations at the per-conversation cap of 8.
export const DefaultMaxJobsTotal = 32;

// DefaultJobPollSeconds is how often the sweeper polls running plugin jobs when
// [plugins].job_poll_seconds is unset.
export const DefaultJobPollSeconds = 2;

// DefaultJobMaxSeconds bounds a single job's lifetime when
// [plugins].job_max_seconds is unset: one hour.
export const DefaultJobMaxSeconds = 3600;

// Job-poll backoff (docs/plugin-capabilities.md §5): a job is polled every
// base interval for its first minute, then every jobPollBackoffSeconds, so a
// long-running job stops being hammered once it is clearly slow.
export const jobPollBackoffSeconds = 30;
export const jobPollYoungWindow = 60;

// DefaultMaxJobsPerConversation caps a conversation's outstanding jobs when
// [plugins].max_jobs_per_conversation is unset.
export const DefaultMaxJobsPerConversation = 8;

// jobInlineCap is how many characters of a job's terminal output are kept inline
// in the registry row; a larger result is spilled to the file store, mirroring
// tool-output handling (adr/tool-output-spill.md).
export const jobInlineCap = 8192;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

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

// newJobHandle returns a short, stable, model-facing job id (job_<8 hex>).
export function newJobHandle(): string {
  return "job_" + randomBytes(4).toString("hex");
}

// jobStarter implements agent.JobStarter: it records a plugin job keyed to the
// owning conversation and returns the observation the model sees.
export class jobStarter implements JobStarter {
  store: Store;
  mgr: Manager | null;
  ownerID: string;
  maxJobs: number;
  // maxTotal bounds the daemon's outstanding jobs across every conversation and
  // both backends. maxJobs bounds one agent; this bounds the machine.
  maxTotal: number;
  // minDelayMs floors the first call's delay, as it floors every later one.
  minDelayMs: number;

  constructor(store: Store, mgr: Manager | null, ownerID: string, maxJobs: number, maxTotal: number) {
    this.store = store;
    this.mgr = mgr;
    this.ownerID = ownerID;
    this.maxJobs = maxJobs;
    this.maxTotal = maxTotal;
    this.minDelayMs = DefaultJobMinDelayMS;
  }

  // atCapacity reports whether a new job would exceed either bound, and the
  // sentence to hand the model when it would.
  //
  // Both caps are checked here rather than at the two call sites, so the plugin
  // and tool backends cannot drift on which limits they honour.
  atCapacity(): [string, boolean] {
    let n = -1;
    try {
      n = this.store.jobCountOutstanding(this.ownerID);
    } catch {
      // Go: err == nil && n >= maxJobs — a read failure skips the check.
    }
    if (n >= 0 && n >= this.maxJobs) {
      return [
        `Not started: you already have ${this.maxJobs} background jobs running, the maximum. Wait for one to finish (job_wait/job_check) or cancel one (job_cancel), then try again.`,
        true,
      ];
    }
    let total = -1;
    try {
      total = this.store.jobsCountRunning();
    } catch {
      // same
    }
    if (total >= 0 && total >= this.maxTotal) {
      return [`Not started: this Nine is running ${this.maxTotal} background jobs, its daemon-wide maximum. Try again once some finish.`, true];
    }
    return ["", false];
  }

  // StartJob writes the registry row and returns a one-line observation naming the
  // handle. The job is recorded as running; the sweeper reconciles its true state
  // (queued/running/done…) on the next poll.
  //
  // The per-conversation cap is enforced here, on admission: the plugin has already
  // started the goroutine by the time its id reaches us, so an over-cap job is
  // cancelled rather than refused, and no row is written
  // (docs/plugin-capabilities.md §5).
  async startJob(
    signal: AbortSignal | undefined,
    pluginName: string,
    tool: string,
    pluginJobID: string,
    ack: string,
  ): Promise<string> {
    const [msg, full] = this.atCapacity();
    if (full) {
      // The plugin has already started its goroutine by the time its id reaches
      // us, so an over-cap plugin job is admitted and then cancelled rather than
      // refused. That asymmetry with the tool backend is the transport's, not a
      // choice (docs/plugin-capabilities.md §5).
      if (this.mgr != null) {
        const p = await this.mgr.pluginByName(pluginName);
        if (p != null) {
          try {
            await this.mgr.jobCancel(signal, p, pluginJobID);
          } catch {
            // best-effort; we are declining it
          }
        }
      }
      return msg;
    }

    const handle = newJobHandle();
    try {
      this.store.jobCreate({
        handle,
        backend: "", // jobCreate defaults "" to the plugin backend
        plugin: pluginName,
        tool,
        backend_ref: pluginJobID,
        owner_id: this.ownerID,
        state: JobRunning,
        ack,
      });
    } catch (err) {
      throw new Error(`record background job: ${asError(err).message}`, { cause: err });
    }
    return `Started background job ${handle}: ${ack}. It runs detached — its result will reach you on a later turn.`;
  }
}

export function newJobStarter(store: Store, mgr: Manager | null, ownerID: string, maxJobs: number): jobStarter {
  return newJobStarterWithTotal(store, mgr, ownerID, maxJobs, 0);
}

export function newJobStarterWithTotal(store: Store, mgr: Manager | null, ownerID: string, maxJobs: number, maxTotal: number): jobStarter {
  if (maxJobs <= 0) maxJobs = DefaultMaxJobsPerConversation;
  if (maxTotal <= 0) maxTotal = DefaultMaxJobsTotal;
  return new jobStarter(store, mgr, ownerID, maxJobs, maxTotal);
}

// --- the sweeper ---

// jobSweeper polls the plugins for the state of every running registry job and,
// on completion, records the result and notifies the owning conversation
// (docs/plugin-capabilities.md §5). It is a single daemon-level component, not a
// goroutine per job.
export class jobSweeper {
  store: Store;
  mgr: Manager | null;
  waiters: JobWaiters | null;
  maxSeconds: number;
  baseSeconds: number;

  constructor(store: Store, mgr: Manager | null, waiters: JobWaiters | null, maxSeconds: number, baseSeconds: number) {
    this.store = store;
    this.mgr = mgr;
    this.waiters = waiters;
    this.maxSeconds = maxSeconds;
    this.baseSeconds = baseSeconds;
  }

  // sweepOnce expires over-age jobs, then polls the running jobs that are due
  // under the backoff and reconciles the registry.
  async sweepOnce(signal: AbortSignal | undefined): Promise<void> {
    await this.expireOverAge(signal);

    // A job older than the base cadence never wants a shorter backoff, so the
    // backoff is at least the base — an operator raising job_poll_seconds past 30s
    // simply polls everything at that rate rather than inverting young and old.
    const backoff = Math.max(jobPollBackoffSeconds, this.baseSeconds);
    let jobs: Job[] | null;
    try {
      jobs = this.store.jobsDueForPoll(this.baseSeconds, backoff, jobPollYoungWindow);
    } catch (err) {
      log.warn("job sweep: list due", "err", err);
      return;
    }
    for (const j of jobs ?? []) {
      await this.reconcile(signal, j);
    }
  }

  // expireOverAge fails jobs past their lifetime bound, attempts a best-effort
  // cancel of each, and notifies its owner.
  async expireOverAge(signal: AbortSignal | undefined): Promise<void> {
    let expired: Job[] | null;
    try {
      expired = this.store.jobsExpire(this.maxSeconds, `exceeded job_max_seconds (${this.maxSeconds}s)`);
    } catch (err) {
      log.warn("job sweep: expire", "err", err);
      return;
    }
    for (const j of expired ?? []) {
      const p = await this.pluginFor(j);
      if (p != null && this.mgr != null) {
        try {
          await this.mgr.jobCancel(signal, p, j.backend_ref);
        } catch {
          // best-effort
        }
      }
      const msg = `Background job ${j.handle} (${j.tool}) was stopped after exceeding its ${this.maxSeconds}s time limit.`;
      try {
        this.store.notificationCreate(newID(), j.owner_id, msg, false);
      } catch (err) {
        log.warn("job sweep: expire notify", "handle", j.handle, "err", err);
      }
      await this.wake(j.handle);
      log.info("plugin job expired", "handle", j.handle, "plugin", j.plugin);
    }
  }

  // reconcile polls one job and updates its row: live jobs get their state and
  // progress refreshed; a terminal job is finished (cap-or-spill), and its owner
  // is notified so the next turn learns of it even if nothing waited.
  async reconcile(signal: AbortSignal | undefined, j: Job): Promise<void> {
    const p = await this.pluginFor(j);
    if (p == null) {
      // The plugin is gone (reload, crash). Phase 6 marks such rows lost at boot;
      // mid-run we simply leave it for the next tick rather than guess.
      return;
    }
    let st;
    try {
      st = await this.mgr!.jobStatus(signal, p, j.backend_ref);
    } catch (err) {
      log.warn("job sweep: poll", "handle", j.handle, "plugin", j.plugin, "err", err);
      return;
    }

    const state = st.state;
    if (!jobTerminal(state)) {
      try {
        this.store.jobUpdateLive(j.handle, state, st.progress ?? "");
      } catch (err) {
        log.warn("job sweep: update live", "handle", j.handle, "err", err);
      }
      return;
    }

    await this.finishJob(j, state, st.output ?? "", st.error ?? "");
  }

  // finishJob records a terminal result and tells the owner, for either backend.
  //
  // Delivery is pull-only, unchanged: the notification waits for the owner's next
  // turn rather than waking anything (adr/reactive-events.md). What differs
  // between backends is only who produced the result — a plugin we polled, or a
  // tool we called.
  async finishJob(j: Job, state: string, output: string, errMsg: string): Promise<void> {
    const [inline, spilled] = this.storeResult(j, output);
    try {
      this.store.jobFinish(j.handle, state, inline, spilled, errMsg);
    } catch (err) {
      log.warn("job sweep: finish", "handle", j.handle, "err", err);
      return;
    }
    this.journal(j, state);
    try {
      this.store.notificationCreate(newID(), j.owner_id, completionMessage(j, state, errMsg), false);
    } catch (err) {
      log.warn("job sweep: notify", "handle", j.handle, "err", err);
    }
    await this.wake(j.handle);
    log.info("job finished", "handle", j.handle, "backend", j.backend, "plugin", j.plugin, "tool", j.tool, "state", state);
  }

  // pluginFor resolves a job's plugin, tolerating a daemon with no plugin manager
  // at all — a deployment can run processes without plugins.
  async pluginFor(j: Job): Promise<Plugin | null> {
    if (this.mgr == null) return null;
    return this.mgr!.pluginByName(j.plugin);
  }

  // storeResult caps or spills a job's terminal output, mirroring the tool-output
  // path: a small result stays inline in the row, a large one goes to the file
  // store with a short preview kept inline.
  storeResult(j: Job, output: string): [inline: string, spilled: string] {
    if (runeCount(output) <= jobInlineCap) {
      return [output, ""];
    }
    const p = spillPath(j.owner_id, "job-" + j.tool);
    try {
      this.store.fileStore(p, output);
    } catch (err) {
      log.warn("job sweep: spill", "handle", j.handle, "err", err);
      return [clipRunes(output, jobInlineCap) + "\n[output truncated]", ""];
    }
    return [clipRunes(output, jobInlineCap) + "\n[full output at " + p + "]", p];
  }

  // journal records a terminal-job event on the owner's execution journal.
  // Best-effort: journaling must never take the sweeper down.
  journal(j: Job, state: string): void {
    try {
      this.store.sessionEventsAppend([
        {
          agent_id: j.owner_id,
          span_id: "job-" + j.handle,
          type: "plugin_job_" + state,
          payload: JSON.stringify({ handle: j.handle, plugin: j.plugin, tool: j.tool }),
        },
      ]);
    } catch (err) {
      log.warn("job sweep: journal", "handle", j.handle, "err", err);
    }
  }

  // wake signals any job_wait blocked on this handle, when a waiter registry is
  // wired. A no-op otherwise (the waiter falls back to polling).
  async wake(handle: string): Promise<void> {
    if (this.waiters != null) {
      await this.waiters.signal(handle);
    }
  }
}

// runJobSweeper polls running plugin jobs until signal aborts, completing
// finished ones and expiring over-age ones (maxSeconds, 0 = DefaultJobMaxSeconds).
// intervalMs is the base poll cadence; a job is polled at that rate for its first
// minute, then every jobPollBackoffSeconds. waiters, when non-null, is signalled
// on each completion so a blocked job_wait wakes at once. Production-only, like
// the spill sweeper. A null store or manager is a no-op.
export async function runJobSweeper(
  signal: AbortSignal | undefined,
  store: Store | null,
  mgr: Manager | null,
  waiters: JobWaiters | null,
  intervalMs: number,
  maxSeconds: number,
): Promise<void> {
  // The tool backend went with the toolvm (adr/modular_nine.md §9.10); plugin
  // jobs are suspended with the envelope (R-PLUG.12), so the sweeper's live
  // work is expiry and orphan marking.
  if (store == null || mgr == null) return;
  if (intervalMs <= 0) intervalMs = DefaultJobPollSeconds * 1000;
  if (maxSeconds <= 0) maxSeconds = DefaultJobMaxSeconds;
  const s = new jobSweeper(store, mgr, waiters, maxSeconds, Math.max(Math.floor(intervalMs / 1000), 1));
  for (;;) {
    // A sleep-then-sweep loop drops ticks while a sweep runs, exactly like Go's
    // time.Ticker.
    const tick = sleep(intervalMs).then(() => false as const);
    const aborted = abortPromise(signal).then(() => true as const);
    if (await Promise.race([tick, aborted])) return;
    await s.sweepOnce(signal);
  }
}

// markOrphanedJobsLost marks every still-running job lost at boot and notifies
// each owner. A job runs as a goroutine inside a plugin process, and this daemon
// spawns fresh plugins on fresh sockets, so any row still running belongs to a
// plugin the previous daemon left behind and is unreachable
// (docs/plugin-capabilities.md §5). Returns the number marked. Best-effort.
export function markOrphanedJobsLost(store: Store | null): number {
  if (store == null) return 0;
  let lost: Job[] | null;
  try {
    lost = store.jobsMarkLost("the daemon restarted while this job was running, so its result is unavailable");
  } catch (err) {
    log.warn("mark orphaned jobs lost", "err", err);
    return 0;
  }
  for (const j of lost ?? []) {
    const msg = `Background job ${j.handle} (${j.tool}) was lost when the daemon restarted; its result is unavailable. You may start it again if you still need it.`;
    try {
      store.notificationCreate(newID(), j.owner_id, msg, false);
    } catch (err) {
      log.warn("mark lost: notify", "handle", j.handle, "err", err);
    }
  }
  if (lost != null && lost.length > 0) {
    log.info("marked orphaned plugin jobs lost", "count", lost.length);
  }
  return lost?.length ?? 0;
}

// shutdownJobs cancels every running plugin job before the daemon stops its
// plugins, so a graceful shutdown asks jobs to stop rather than orphaning them.
// Best-effort and bounded by signal. Callers run Manager.StopAll afterwards.
export async function shutdownJobs(signal: AbortSignal | undefined, store: Store | null, mgr: Manager | null): Promise<void> {
  if (store == null || mgr == null) return;
  let jobs: Job[] | null;
  try {
    jobs = store.jobsRunning();
  } catch (err) {
    log.warn("shutdown: list running jobs", "err", err);
    return;
  }
  for (const j of jobs ?? []) {
    const p = await mgr!.pluginByName(j.plugin);
    if (p != null) {
      try {
        await mgr!.jobCancel(signal, p, j.backend_ref);
      } catch {
        // best-effort on the way down
      }
    }
  }
}

// completionMessage is what the owner reads on its next turn. It is written from
// the registry's own vocabulary rather than a backend's, so a tool job and a
// plugin job read identically — which is correct, since the difference is an
// implementation detail of where the work ran.
export function completionMessage(j: Job, state: string, errMsg: string): string {
  switch (state) {
    case JobDone:
      return `Background job ${j.handle} (${j.tool}) finished. Its result is ready.`;
    case JobFailed:
      return `Background job ${j.handle} (${j.tool}) failed: ${oneLine(errMsg)}`;
    case JobCancelled:
      return `Background job ${j.handle} (${j.tool}) was cancelled.`;
    default:
      return `Background job ${j.handle} (${j.tool}) ended: ${state}`;
  }
}

// oneLine keeps a message to its first line, so a multi-line plugin error does
// not blow up the notification.
export function oneLine(s: string): string {
  const i = s.indexOf("\n");
  return i < 0 ? s : s.slice(0, i);
}

// runeCount is utf8.RuneCountInString: JS code points are Go runes.
function runeCount(s: string): number {
  return [...s].length;
}

// clipRunes returns the first n runes of s.
export function clipRunes(s: string, n: number): string {
  const runes = [...s];
  if (runes.length <= n) return s;
  return runes.slice(0, n).join("");
}
