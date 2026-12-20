// Port of internal/plugin/process.go.
//
// Process supervision helpers for spawned plugin children live in
// ../proc (adr/agent-processes.md §3) so the agent spawner supervises
// children identically. The names below keep the plugin package's call sites
// and tests unchanged.

import type { ChildProcess } from "node:child_process";
import {
  StopGrace,
  Watch,
  watchProcess as procWatchProcess,
  waitForSocket as procWaitForSocket,
  isStopSignalErr as procIsStopSignalErr,
} from "../proc/proc.js";

// stopGrace is how long stop waits for a SIGTERM'd child before SIGKILL, in
// milliseconds (Go: proc.StopGrace = 2 * time.Second).
export const stopGrace = StopGrace;

// procWatch wraps proc.Watch with the lowercase accessors the plugin package
// uses internally.
export class ProcWatch {
  readonly watch: Watch;

  constructor(watch: Watch) {
    this.watch = watch;
  }

  async wait(): Promise<Error | null> {
    return this.watch.wait();
  }

  exited(): boolean {
    return this.watch.exited();
  }
}

// watchProcess reaps cmd in the background. Call it immediately after spawn.
export function watchProcess(cmd: ChildProcess): ProcWatch {
  return new ProcWatch(procWatchProcess(cmd));
}

// waitForSocket dials the plugin socket until it accepts a connection, the
// process dies, or the budget expires. Throws on failure.
export async function waitForSocket(socketPath: string, timeoutMs: number, watch: ProcWatch): Promise<void> {
  await procWaitForSocket(socketPath, timeoutMs, watch.watch);
}

// isStopSignalErr reports whether err is a process exit caused by the SIGTERM
// or SIGKILL that stop sent.
export function isStopSignalErr(err: unknown): boolean {
  return procIsStopSignalErr(err);
}
