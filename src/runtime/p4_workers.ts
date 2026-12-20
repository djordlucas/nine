import { spawn } from "node:child_process";
import { spawnMaybeJs } from "../util/ids.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { watchProcess } from "../proc/proc.js";
import { newRelatedIndexer } from "../subscribers/related.js";
import type { Handler as SubscribeHandler } from "../subscribe/subscribe.js";
import { log } from "../util/logger.js";
import { Assembly } from "./assembly.js";
import { patchClass } from "../util/patch.js";

// relatedIndexerHandler adapts a RelatedIndexer to subscribe.Handler (handle
// returns void where the handler protocol wants Error | null) — the same
// adapter assembly.ts uses for the notify dispatcher.
function relatedIndexerHandler(indexer: ReturnType<typeof newRelatedIndexer>): SubscribeHandler {
  return {
    id: () => indexer.id(),
    types: () => indexer.types(),
    handle: async (signal, ev) => {
      await indexer.handle(signal, ev);
      return null;
    },
  };
}

// P4 worker seam (adr/agent-processes.md P4): the supervisor's consumer and the
// related-session indexer can run in-process or as `nine` child processes that
// are only clients of the daemon socket. Both callers — cmd/nine and the eval
// harness — go through startSupervisor/startIndexer so the choice is made in
// one place and the harness can exercise the child path with real models.

declare module "./assembly.js" {
  interface Assembly {
    // startSupervisor starts the supervisor's event consumer. With
    // supervisorProcess it spawns a `nine supervisor-worker` child; otherwise
    // it runs the cursor-backed subscription in-process.
    startSupervisor(signal: AbortSignal | undefined): Promise<void> | void;
    // startIndexer starts the related-session indexer. With indexerProcess
    // (and an embedder, since indexing is useless without one) it spawns a
    // `nine indexer-worker` child; otherwise, when related sessions are on, it
    // registers the in-process subscriber on the daemon.
    startIndexer(signal: AbortSignal | undefined): Promise<void> | void;
  }
}

patchClass(() => Assembly, "startSupervisor", function (this: Assembly, signal: AbortSignal | undefined): void {
  if (this.supervisorProcess && this.workerBin !== "") {
    const err = spawnWorkerChild(this.workerBin, "supervisor-worker", this.socketPath, "supervisor.pid");
    if (err !== null) {
      log.warn("supervisor-worker spawn failed; running the consumer in-process", "err", err);
      void this.supervisor.run(signal); // Go: go a.Supervisor.Run(ctx)
    }
    return;
  }
  void this.supervisor.run(signal);
});

patchClass(() => Assembly, "startIndexer", function (this: Assembly, signal: AbortSignal | undefined): void {
  if (!this.relatedSessions) {
    return;
  }
  if (this.embedder === null) {
    log.warn("related_sessions_index enabled but no embedder configured; skipping");
    return;
  }
  if (this.indexerProcess && this.workerBin !== "") {
    const err = spawnWorkerChild(this.workerBin, "indexer-worker", this.socketPath, "indexer.pid");
    if (err !== null) {
      log.warn("indexer-worker spawn failed; indexing in-process", "err", err);
      this.daemon.addSubscriber(relatedIndexerHandler(newRelatedIndexer(this.store, this.embedder!)));
    }
    return;
  }
  this.daemon.addSubscriber(relatedIndexerHandler(newRelatedIndexer(this.store, this.embedder!)));
});

// spawnWorkerChild execs `bin subcommand --socket socketPath` as a supervised
// child and records its pid under <socket dir>/workers/<pidName> so the boot
// sweep reaps it if the daemon crashes (adr/agent-processes.md §5).
export function spawnWorkerChild(bin: string, subcommand: string, socketPath: string, pidName: string): Error | null {
  //nolint:gosec // bin is this binary or NINE_BINARY in tests
  const cmd = spawnMaybeJs(bin, [subcommand, "--socket", socketPath], {
    stdio: "ignore",
    detached: true, // the child is a daemon client, not tied to this process's lifetime
  });
  cmd.unref();
  // Go's cmd.Start() fails synchronously on a missing binary; node:spawn emits
  // "error" async, but leaves pid undefined when the exec itself failed, which
  // is the synchronous signal we have. The listener keeps the async "error"
  // event from crashing the process.
  let spawnErr: Error | null = null;
  cmd.once("error", (e) => {
    spawnErr = e;
  });
  watchProcess(cmd);
  if (cmd.pid === undefined) {
    // TS narrows spawnErr to null here (the callback assignment is not
    // tracked), so cast before testing.
    const err = spawnErr as Error | null;
    const cause = err instanceof Error ? err : undefined;
    return new Error(`${subcommand}: spawn: ${cause?.message ?? "no pid"}`, { cause });
  }
  const dir = join(dirname(socketPath), "workers");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, pidName), String(cmd.pid), { mode: 0o600 });
  } catch {
    // Go: `if err := os.MkdirAll(...); err == nil { _ = os.WriteFile(...) }` —
    // a pid file that cannot be written is not fatal.
  }
  log.info("worker child started", "subcommand", subcommand, "pid", cmd.pid);
  return null;
}
