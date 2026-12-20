// Port of internal/runtime/job_tools.go.

import { log } from "./log.js";
import type { JobTools } from "../agent/register_jobs.js";
import type { Store } from "../memory/db.js";
import { type Job, type JobSummary, jobTerminal, JobBackendTool } from "../memory/jobs.js";
import type { Manager } from "../plugin/manager.js";
import { JobCancelled, JobDone, JobFailed } from "../plugin/jobstate.js";
import type { JobWaiters } from "./job_waiters.js";
import type { Channel } from "../util/channel.js";

// jobWaitPoll is how often job_wait re-reads the registry while blocking, in
// milliseconds (Go: 500 * time.Millisecond). The sweeper is the single poller of
// the plugins themselves; job_wait only watches the row it already owns, so a
// short interval here costs a cheap local read, not a plugin round-trip. (A
// sweeper-signalled channel would remove even that; it is a deferred efficiency
// refinement — behaviour is identical either way.)
export const jobWaitPoll = 500;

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

// jobTools implements agent.JobTools against the registry store and the plugin
// manager, scoped to one conversation (ownerID).
export class jobTools implements JobTools {
  store: Store;
  mgr: Manager | null;
  waiters: JobWaiters | null;
  ownerID: string;

  constructor(store: Store, mgr: Manager | null, waiters: JobWaiters | null, ownerID: string) {
    this.store = store;
    this.mgr = mgr;
    this.waiters = waiters;
    this.ownerID = ownerID;
  }

  // Wait blocks until the job is terminal, the timeout elapses, or the turn is
  // cancelled. A timeout is not a failure: it returns the current progress so
  // the model can move on and check back later. With a waiter registry wired it
  // blocks on the sweeper's completion signal; otherwise it falls back to
  // polling.
  async wait(signal: AbortSignal | undefined, handle: string, timeoutMs: number): Promise<string> {
    log.debug("jobTools.Wait start", "handle", handle, "timeout", timeoutMs, "ownerID", this.ownerID);
    // Register before the first read so a completion between the read and the
    // block is not missed; the closed channel then makes the next read return.
    let sig: Channel<void> | null = null;
    let cancel: (() => Promise<void>) | null = null;
    if (this.waiters != null) {
      [sig, cancel] = await this.waiters.register(handle);
      log.debug("jobTools.Wait registered waiter", "handle", handle);
    }
    try {
      const deadline = sleep(timeoutMs);
      for (;;) {
        let j: Job;
        let ok: boolean;
        try {
          [j, ok] = this.store.jobGet(handle);
        } catch (err) {
          log.warn("jobTools.Wait JobGet failed", "handle", handle, "err", err);
          throw asError(err);
        }
        if (!ok) {
          log.debug("jobTools.Wait job not found", "handle", handle);
          return `There is no background job with handle ${handle}.`;
        }
        if (jobTerminal(j.state)) {
          log.debug("jobTools.Wait job terminal", "handle", handle, "state", j.state);
          return renderJob(j);
        }

        // Wait on the sweeper's signal when wired, else on a short poll tick. An
        // absent promise simply never wins the race, standing in for the nil
        // channel that blocks forever in Go's select.
        const sigP = sig != null ? sig.recv().then(() => "signal" as const) : null;
        const pollP = sig == null ? sleep(jobWaitPoll).then(() => "poll" as const) : null;
        const racers: Promise<string>[] = [
          abortPromise(signal).then(() => "ctx"),
          deadline.then(() => "deadline"),
        ];
        if (sigP != null) racers.push(sigP);
        if (pollP != null) racers.push(pollP);
        const w = await Promise.race(racers);
        if (w === "signal") {
          // Signalled (job now terminal); the channel stays closed, so drop to
          // polling for any further iterations.
          log.debug("jobTools.Wait signalled", "handle", handle);
          sig = null;
        } else if (w === "poll") {
          log.debug("jobTools.Wait poll tick", "handle", handle);
        } else {
          log.debug(w === "deadline" ? "jobTools.Wait timeout" : "jobTools.Wait context done", "handle", handle, "state", j.state);
          return stillRunning(j);
        }
      }
    } finally {
      if (cancel != null) await cancel();
    }
  }

  // Check returns the job's current state and result without waiting.
  check(_signal: AbortSignal | undefined, handle: string): string {
    log.debug("jobTools.Check", "handle", handle, "ownerID", this.ownerID);
    let j: Job;
    let ok: boolean;
    try {
      [j, ok] = this.store.jobGet(handle);
    } catch (err) {
      log.warn("jobTools.Check JobGet failed", "handle", handle, "err", err);
      throw asError(err);
    }
    if (!ok) {
      log.debug("jobTools.Check job not found", "handle", handle);
      return `There is no background job with handle ${handle}.`;
    }
    log.debug("jobTools.Check job found", "handle", handle, "state", j.state);
    return renderJob(j);
  }

  // List reports the conversation's outstanding jobs.
  list(_signal: AbortSignal | undefined): string {
    log.debug("jobTools.List", "ownerID", this.ownerID);
    let sums: JobSummary[] | null;
    try {
      sums = this.store.jobsOutstandingSummary(this.ownerID);
    } catch (err) {
      log.warn("jobTools.List JobsOutstandingSummary failed", "ownerID", this.ownerID, "err", err);
      throw asError(err);
    }
    if (sums == null || sums.length === 0) {
      log.debug("jobTools.List no jobs", "ownerID", this.ownerID);
      return "No outstanding background jobs.";
    }
    log.debug("jobTools.List found jobs", "ownerID", this.ownerID, "count", sums.length);
    let b = "Outstanding background jobs:\n";
    for (const s of sums) {
      b += jobSummaryLine(s) + "\n";
    }
    return b.replace(/\n+$/, "");
  }

  // Cancel requests best-effort cancellation of a job via its plugin.
  async cancel(signal: AbortSignal | undefined, handle: string): Promise<string> {
    log.debug("jobTools.Cancel", "handle", handle, "ownerID", this.ownerID);
    let j: Job;
    let ok: boolean;
    try {
      [j, ok] = this.store.jobGet(handle);
    } catch (err) {
      log.warn("jobTools.Cancel JobGet failed", "handle", handle, "err", err);
      throw asError(err);
    }
    if (!ok) {
      log.debug("jobTools.Cancel job not found", "handle", handle);
      return `There is no background job with handle ${handle} to cancel.`;
    }
    if (jobTerminal(j.state)) {
      log.debug("jobTools.Cancel job already terminal", "handle", handle, "state", j.state);
      return `Job ${handle} has already finished (${j.state}).`;
    }

    // A tool job stops exactly, because the daemon owns when the next call
    // happens: marking the row terminal is the cancel. A call already in flight
    // runs out its own deadline and its result is discarded (JobAdvance refuses a
    // terminal row), so the worst case is one call of latency rather than the
    // plugin backend's best-effort request.
    if (j.backend === JobBackendTool) {
      try {
        this.store.jobFinish(handle, JobCancelled, "", "", "cancelled");
      } catch (err) {
        log.warn("jobTools.Cancel JobFinish failed", "handle", handle, "err", err);
        throw new Error(`cancel ${handle}: ${asError(err).message}`, { cause: err });
      }
      if (this.waiters != null) {
        await this.waiters.signal(handle);
        log.debug("jobTools.Cancel signalled waiters", "handle", handle);
      }
      log.debug("jobTools.Cancel tool job cancelled", "handle", handle);
      return `Cancelled ${handle}. It will not be called again.`;
    }

    if (this.mgr == null) {
      log.debug("jobTools.Cancel no plugin manager", "handle", handle);
      return `Cannot cancel ${handle}: it belongs to a plugin and no plugin manager is running.`;
    }
    const p = await this.mgr.pluginByName(j.plugin);
    if (p == null) {
      log.debug("jobTools.Cancel plugin not running", "handle", handle, "plugin", j.plugin);
      return `Cannot cancel ${handle}: its plugin ${JSON.stringify(j.plugin)} is no longer running.`;
    }
    try {
      await this.mgr.jobCancel(signal, p, j.backend_ref);
    } catch (err) {
      log.warn("jobTools.Cancel JobCancel failed", "handle", handle, "plugin", j.plugin, "err", err);
      throw new Error(`cancel ${handle}: ${asError(err).message}`, { cause: err });
    }
    log.debug("jobTools.Cancel plugin job cancellation requested", "handle", handle, "plugin", j.plugin);
    return `Requested cancellation of ${handle}; it will stop shortly.`;
  }
}

export function newJobTools(store: Store, mgr: Manager | null, waiters: JobWaiters | null, ownerID: string): jobTools {
  log.debug("creating jobTools", "ownerID", ownerID);
  return new jobTools(store, mgr, waiters, ownerID);
}

// renderJob is the model-facing rendering of a job row, terminal or live.
export function renderJob(j: Job): string {
  switch (j.state) {
    case JobDone:
      return `Job ${j.handle} (${j.tool}) finished.\n${j.output === "" || j.output == null ? "(no output)" : j.output}`;
    case JobFailed:
      return `Job ${j.handle} (${j.tool}) failed: ${j.error ?? ""}`;
    case JobCancelled:
      return `Job ${j.handle} (${j.tool}) was cancelled.`;
    case "lost":
      return `Job ${j.handle} (${j.tool}) was lost — the daemon restarted while it was running, so its result is unavailable.`;
    default:
      return stillRunning(j);
  }
}

export function stillRunning(j: Job): string {
  let s = `Job ${j.handle} (${j.tool}) is still ${j.state}.`;
  if (j.progress != null && j.progress !== "") {
    s += " Progress: " + j.progress + ".";
  }
  return s;
}

export function jobSummaryLine(s: JobSummary): string {
  let line = `- ${s.handle} · ${s.tool} · ${s.state} · ${humanAge(s.age_seconds)} old`;
  if (s.progress != null && s.progress !== "") {
    line += " · " + s.progress;
  }
  return line;
}

// humanAge renders a whole-second age compactly (e.g. 5s, 3m, 2h).
export function humanAge(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  return `${Math.floor(seconds / 3600)}h`;
}

// jobSurfaceTopN caps how many outstanding jobs the context builder lists, so a
// runaway backlog cannot crowd out the turn.
export const jobSurfaceTopN = 5;

// jobsEnrichmentFn surfaces the conversation's outstanding jobs as one compact
// line each, so a model that forgot about an in-flight job still sees it in
// context next turn (docs/plugin-capabilities.md §5). Returns "" when there are
// none, so nothing is surfaced in the common case.
export function jobsEnrichmentFn(store: Store | null, ownerID: string): (signal: AbortSignal | undefined, queryVec: number[] | undefined) => string {
  return (_signal, _queryVec) => {
    if (store == null) return "";
    let sums: JobSummary[] | null = null;
    try {
      sums = store.jobsOutstandingSummary(ownerID);
    } catch {
      return "";
    }
    if (sums == null || sums.length === 0) return "";
    let b = "Background jobs you started that are still running (their results will reach you on a later turn):";
    for (let i = 0; i < sums.length; i++) {
      if (i >= jobSurfaceTopN) {
        b += `\n- …and ${sums.length - jobSurfaceTopN} more`;
        break;
      }
      b += "\n" + jobSummaryLine(sums[i]!);
    }
    return b;
  };
}
