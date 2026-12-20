import { log } from "../util/logger.js";
import { Channel } from "../util/channel.js";
import { Mutex } from "../util/mutex.js";

// runnerSupervisor owns the daemon's agent wasm-runner children — one runner
// process per agent (adr/wasm-agent-tools.md P2) — and runs a supervision loop
// over the set of N children: each child's exit is watched, an unexpected exit
// restarts that agent's runner after a bounded backoff, and one agent's runner
// dying never touches the others. Killing one agent's runner leaves the rest
// serving. Ad-hoc tool runs keep their own per-call runner (runWasmTool in
// wasm_tools.go), so the supervised set is exactly the agents' runners.

// runnerSpawnFn starts one runner child for a key and returns its stop func and
// exit channel, plus an error (Go's three-value return, kept as a tuple).
export type runnerSpawnFn = () =>
  | [stop: () => void, exitCh: Channel<Error | null>, err: Error | null]
  | Promise<[stop: () => void, exitCh: Channel<Error | null>, err: Error | null]>;

const runnerMaxRestarts = 3;
// runnerRestartBackoffMs is the wait before respawning a crashed runner.
const runnerRestartBackoffMs = 500; // 500 * time.Millisecond

// runnerHandle is what a caller holds while it drives one agent's runner: the
// fan-out channel receives every exit of that runner, across restarts.
export class runnerHandle {
  exitCh: Channel<Error | null> = new Channel<Error | null>(16);
}

export interface supervisedRunner {
  key: string;
  spawn: runnerSpawnFn;
  handle: runnerHandle;
  stop: (() => void) | null; // stops the current child
  exitCh: Channel<Error | null> | null; // current child's exit
  stopping: boolean; // intentional stop: no respawn
  restarts: number;
}

// runnerSupervisor is the supervision loop over the runner children.
export class runnerSupervisor {
  mu = new Mutex();
  runners: Map<string, supervisedRunner> = new Map();

  // acquire spawns (and supervises) one runner child for key and returns its
  // handle. Every acquire is a fresh runner process: the agent module serves one
  // task per process, so reuse across calls is not possible — the per-agent
  // topology is that each agent's runner is its own supervised child, and
  // release must be called when the caller is done with the handle.
  async acquire(key: string, spawn: runnerSpawnFn): Promise<[handle: runnerHandle | null, err: Error | null]> {
    const r: supervisedRunner = {
      key,
      spawn,
      handle: new runnerHandle(),
      stop: null,
      exitCh: null,
      stopping: false,
      restarts: 0,
    };
    const [stop, exitCh, err] = await spawn();
    if (err !== null) {
      return [null, err];
    }
    await this.mu.withLock(() => {
      r.stop = stop;
      r.exitCh = exitCh;
      this.runners.set(key, r);
    });
    void this.watch(r);
    return [r.handle, null];
  }

  // release stops the runner for key intentionally (no respawn) and forgets it.
  async release(key: string): Promise<void> {
    const r = await this.mu.withLock(() => {
      const r = this.runners.get(key);
      if (r !== undefined) {
        r.stopping = true;
        this.runners.delete(key);
      }
      return r;
    });
    if (r !== undefined && r.stop !== null) {
      r.stop();
    }
  }

  // alive reports whether key has a supervised runner currently registered.
  async alive(key: string): Promise<boolean> {
    return this.mu.withLock(() => this.runners.has(key));
  }

  // count reports how many agent runners the supervisor currently owns.
  async count(): Promise<number> {
    return this.mu.withLock(() => this.runners.size);
  }

  // watch is the per-child supervision loop: it waits on the current child's
  // exit, reports it on the handle, and respawns unless the stop was intentional
  // or the restart budget is spent. Only this coroutine mutates r.stop/r.exitCh
  // after registration, under mu.
  private async watch(r: supervisedRunner): Promise<void> {
    for (;;) {
      const exitCh = await this.mu.withLock(() => r.exitCh);
      if (exitCh === null) {
        return;
      }
      const res = await exitCh.recv();
      const err = res.done ? null : res.value;
      // Fan the exit out to the caller driving this runner. Go's select-default
      // drops the exit when the buffer is full; here a pending send lands when
      // space frees (cap 16 makes the difference unobservable in practice).
      void r.handle.exitCh.send(err).catch(() => {});

      const decision = await this.mu.withLock(() => {
        if (r.stopping || this.runners.get(r.key) !== r) {
          return "stop" as const;
        }
        if (r.restarts >= runnerMaxRestarts) {
          log.warn("wasm-runner gave up after repeated crashes", "agent", r.key, "restarts", r.restarts);
          this.runners.delete(r.key);
          return "stop" as const;
        }
        r.restarts++;
        return "respawn" as const;
      });
      if (decision === "stop") {
        return;
      }

      await sleepMs(runnerRestartBackoffMs);

      const stillMine = await this.mu.withLock(() => !r.stopping && this.runners.get(r.key) === r);
      if (!stillMine) {
        return;
      }
      let spawned: [stop: () => void, exitCh: Channel<Error | null>, err: Error | null];
      try {
        spawned = await r.spawn();
      } catch (serr) {
        spawned = [() => {}, new Channel<Error | null>(), serr as Error];
      }
      const [stop, nextExit, serr] = spawned;
      const registered = await this.mu.withLock(() => {
        if (r.stopping || this.runners.get(r.key) !== r) {
          return false;
        }
        if (serr !== null) {
          log.warn("wasm-runner respawn failed", "agent", r.key, "err", serr);
          this.runners.delete(r.key);
          return false;
        }
        r.stop = stop;
        r.exitCh = nextExit;
        return true;
      });
      if (!registered) {
        if (serr === null) stop();
        return;
      }
      log.info("wasm-runner restarted", "agent", r.key, "restarts", r.restarts);
    }
  }
}

export function newRunnerSupervisor(): runnerSupervisor {
  return new runnerSupervisor();
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
