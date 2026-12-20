/**
 * Port of internal/proc/proc.go: process supervision helpers for spawned
 * child processes (plugins, agent workers): the single reaper for a spawned
 * process, socket-readiness polling, SIGTERM-then-SIGKILL stop semantics, and
 * Unix socket path allocation. It is shared by the plugin manager and the
 * agent spawner so both supervise children identically
 * (adr/agent-processes.md §3).
 */
import net from "node:net";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { Channel } from "../util/channel.js";

/**
 * StopGrace is how long Stop waits for a SIGTERM'd child to exit before
 * SIGKILL. Milliseconds (Go: 2 * time.Second).
 */
export const StopGrace = 2000;

// goSignalName renders a signal the way Go's syscall.Signal.String() does, so
// ExitError messages match Go's ("signal: terminated", not "signal: SIGTERM").
function goSignalName(sig: NodeJS.Signals): string {
  switch (sig) {
    case "SIGHUP": return "hangup";
    case "SIGINT": return "interrupt";
    case "SIGQUIT": return "quit";
    case "SIGABRT": return "aborted";
    case "SIGKILL": return "killed";
    case "SIGPIPE": return "broken pipe";
    case "SIGSEGV": return "segmentation fault";
    case "SIGTERM": return "terminated";
    default: return sig;
  }
}

/**
 * ExitError is the Wait result for a child that exited non-zero or was killed
 * by a signal — the port of Go's *exec.ExitError (os/exec). exitCode is null
 * when the process was signaled.
 */
export class ExitError extends Error {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;

  constructor(exitCode: number | null, signal: NodeJS.Signals | null) {
    super(signal !== null ? `signal: ${goSignalName(signal)}` : `exit status ${exitCode}`);
    this.name = "ExitError";
    this.exitCode = exitCode;
    this.signal = signal;
  }
}

// waitResult maps a Node 'close' event to Go's cmd.Wait() result: nil on a
// clean exit (code 0, no signal), an *ExitError otherwise.
function waitResult(code: number | null, signal: NodeJS.Signals | null): Error | null {
  if (code === 0 && signal === null) return null;
  return new ExitError(code, signal);
}

/**
 * Watch owns the one permitted Wait on a spawned process.
 *
 * exec.Cmd allows Wait to be called exactly once, which used to make the exit
 * status available to anyone but the caller who reaped it. Startup needs it
 * (a child that dies before listening must be reported as dead, not as slow)
 * and so does stop. Reaping once here and fanning the result out over a closed
 * channel gives both, without either racing the other for the single Wait.
 */
export class Watch {
  private readonly doneCh = new Channel<null>(0); // closed once the process has exited and been reaped
  private err: Error | null = null; // the Wait result; safe to read only after done is closed

  /**
   * Constructed via watchProcess, immediately after the child is spawned.
   * Node emits 'close' exactly once, after the process has ended and its
   * stdio streams are closed — the closest analog to cmd.Wait(), which also
   * waits for stdout/stderr copying to finish.
   */
  constructor(cmd: ChildProcess) {
    cmd.once("close", (code: number | null, signal: NodeJS.Signals | null) => {
      this.reap(waitResult(code, signal));
    });
    cmd.once("error", (err: Error) => {
      // A spawn failure (no pid) is the Wait result, like Go's Wait returning
      // the start error. A kill/send failure on an already-running child is
      // not: Wait still waits for the actual exit ('close' above).
      if (cmd.pid === undefined) this.reap(err);
    });
  }

  // reap records the single Wait result and publishes it to every reader.
  private reap(err: Error | null): void {
    if (this.doneCh.isClosed) return; // Wait is permitted exactly once
    this.err = err;
    this.doneCh.close(); // publishes this.err to every later reader
  }

  /** Exited reports whether the process is already gone, without blocking. */
  exited(): boolean {
    return this.doneCh.isClosed;
  }

  /**
   * Done resolves when the process has exited and been reaped; awaitable,
   * unlike Wait, so a supervisor can race a crash against other promises.
   */
  async done(): Promise<void> {
    await this.doneCh.recv();
  }

  /** Wait blocks until the process exits and returns the Wait result. */
  async wait(): Promise<Error | null> {
    await this.doneCh.recv();
    return this.err;
  }
}

/**
 * watchProcess reaps cmd in the background. Call it immediately after spawn.
 */
export function watchProcess(cmd: ChildProcess): Watch {
  return new Watch(cmd);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// tryDialUnix dials the socket once. Resolves null on connect, the dial error
// otherwise.
function tryDialUnix(socketPath: string): Promise<Error | null> {
  return new Promise((resolve) => {
    let settled = false;
    const conn = net.connect(socketPath);
    conn.once("connect", () => {
      if (settled) return;
      settled = true;
      conn.destroy(); // Go: conn.Close()
      resolve(null);
    });
    conn.once("error", (err: Error) => {
      if (settled) return;
      settled = true;
      resolve(err);
    });
  });
}

// formatDurationMs renders a millisecond duration the way Go's
// time.Duration.String() does (30000 -> "30s", 90000 -> "1m30s", 200 -> "200ms").
function formatDurationMs(ms: number): string {
  let d = ms;
  let out = "";
  if (d < 0) {
    out = "-";
    d = -d;
  }
  if (d === 0) return "0s";
  if (d >= 3_600_000) {
    const h = Math.floor(d / 3_600_000);
    const m = Math.floor((d % 3_600_000) / 60_000);
    return `${out}${h}h${m}m${trimSecs((d % 60_000) / 1000)}s`;
  }
  if (d >= 60_000) {
    const m = Math.floor(d / 60_000);
    return `${out}${m}m${trimSecs((d % 60_000) / 1000)}s`;
  }
  if (d >= 1000) return `${out}${trimSecs(d / 1000)}s`;
  return `${out}${d}ms`;
}

// trimSecs formats a fractional second count without trailing zeros, like Go.
function trimSecs(s: number): string {
  if (Number.isInteger(s)) return String(s);
  return s.toFixed(9).replace(/\.?0+$/, "");
}

/**
 * waitForSocket dials the socket until it accepts a connection, the process
 * dies, or the budget expires. Throws on failure.
 *
 * Watching for death matters as much as the timeout. A child that exits during
 * startup — a missing shared library, a bad argument, an immediate panic —
 * used to be reported only after the full budget elapsed, and reported as
 * "socket not ready", which describes the symptom and hides the cause. Now it
 * fails at once and says the process exited.
 *
 * The budget therefore only governs the remaining case: alive, but not
 * listening yet. Waiting longer there costs nothing when things are healthy,
 * because this returns as soon as the dial succeeds — it is a poll, not a
 * sleep.
 */
export async function waitForSocket(
  socketPath: string,
  timeoutMs: number,
  watch: Watch | null,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const err = await tryDialUnix(socketPath);
    if (err === null) return;
    if (watch !== null && watch.exited()) {
      const werr = await watch.wait();
      // Go's fmt.Errorf("...%w", nil) renders a nil Wait result as "%!w(<nil>)";
      // kept verbatim for message fidelity when the child exited cleanly.
      throw new Error(
        `process exited during startup before listening on ${socketPath}: ` +
          (werr === null ? "%!w(<nil>)" : werr.message),
      );
    }
    if (Date.now() > deadline) {
      throw new Error(
        `socket ${socketPath} not ready after ${formatDurationMs(timeoutMs)}: ${err.message}`,
      );
    }
    await sleep(10);
  }
}

/**
 * isStopSignalErr reports whether err is a process exit caused by the SIGTERM
 * or SIGKILL that stop sent.
 */
export function isStopSignalErr(err: unknown): boolean {
  // errors.As: walk the cause chain looking for an ExitError that was signaled
  // with SIGTERM or SIGKILL (Go: ws.Signaled() && (SIGTERM || SIGKILL)).
  let e: unknown = err;
  while (e instanceof Error) {
    if (
      e instanceof ExitError &&
      e.signal !== null &&
      (e.signal === "SIGTERM" || e.signal === "SIGKILL")
    ) {
      return true;
    }
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * allocSocketPath returns a unique short socket path under dir for a child
 * named name. The random suffix keeps concurrent spawns from colliding; the
 * name is sanitized because a name is not a path — a separator in one would
 * silently place the socket somewhere other than dir, which the macOS sun_path
 * limit exists to keep short and predictable.
 */
export function allocSocketPath(dir: string, name: string): string {
  let b: Buffer;
  try {
    b = randomBytes(4);
  } catch (err) {
    throw new Error(`alloc socket path: ${(err as Error).message}`);
  }
  return path.join(dir, `${socketSafe(name)}.${b.toString("hex")}.sock`);
}

/** socketSafe reduces a name to characters safe in a filename. */
export function socketSafe(name: string): string {
  let out = "";
  for (const r of name) {
    // Go strings.Map ranges over runes (code points), so iterate code points.
    const c = r.codePointAt(0)!;
    const ok =
      (c >= 0x61 && c <= 0x7a) || // a-z
      (c >= 0x41 && c <= 0x5a) || // A-Z
      (c >= 0x30 && c <= 0x39) || // 0-9
      r === "-" ||
      r === "_";
    out += ok ? r : "-";
  }
  return out;
}
