// Port of internal/runtime/wasm_subagent.go.

import { Buffer } from "node:buffer";
import { patchClass } from "../util/patch.js";
import { patchClassAssign } from "../util/patch.js";
import { readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";

import { log } from "./log.js";
import type { SubAgentResult } from "../agent/types.js";
import { newDispatcher, type Dispatcher } from "../agent/dispatcher.js";
import { materializeRunner, checkRunnerPerms } from "../wasmassets/materialize.js";
import { agentModule } from "../wasmassets/embed.js";
import { loopForStore, loopProbationOutcome } from "./loop_blob.js";
import type { Store } from "../memory/db.js";
import "../memory/loop_blobs.js";
import { StopGrace, watchProcess, socketSafe } from "../proc/proc.js";
import type { WorkerResultReq } from "../protocol/request.js";
import { Channel } from "../util/channel.js";
import { AgentBuilder, coreToolNames, gateCtx } from "./builder.js";
import type { Role } from "./roles.js";
import type { WorkerSpawner } from "./handlers_worker.js";
import { writeWorkerPid, workerPidDir } from "./handlers_worker.js";
import { sanitizedRunnerEnv } from "./wasm_tools.js";

// fileExists is the small stat probe shared with wasm_oneshot.go.
export async function fileExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

// workerSpawnStartupTimeoutMs bounds how long the spawner waits for the wasm
// worker to register before failing the run (Go: 10 * time.Second).
export const workerSpawnStartupTimeoutMs = 10_000;

// The builder methods below live in this file in Go (methods on *AgentBuilder);
// in TS they hang off the AgentBuilder class from builder.js by prototype
// assignment. The cast keeps this compiling while builder.js is ported by a
// sibling agent.
// The methods below are defined in wasm_subagent.go in Go; here they hang on
// AgentBuilder by prototype assignment, with the signatures merged onto the
// class by this augmentation (builder.ts declares only runSubAgentWasm and
// runSubAgentInProcess itself).
declare module "./builder.js" {
  interface AgentBuilder {
    setWorkerSpawner(sp: WorkerSpawner): void;
    setWorkerBin(path: string): void;
    workerDispatcher(agentID: string, roleName: string, parentID: string): Dispatcher;
    spawnWasmWorker(
      sp: WorkerSpawner,
      subID: string,
      role: string,
      parentID: string,
      runnerBin: string,
      moduleBytes: Uint8Array | null,
      format: string,
    ): Promise<[stop: () => void, crashCh: Channel<Error | null>, err: Error | null]>;
    driveWasmWorker(
      signal: AbortSignal | undefined,
      sp: WorkerSpawner,
      parentID: string,
      task: string,
      subID: string,
      taskID: string,
      leaf: Role,
      prompt: string,
      stop: () => void | Promise<void>,
      crashCh: Channel<Error | null>,
    ): Promise<[SubAgentResult, boolean]>;
    setSpawnWorkerHook(
      hook: ((socketPath: string, subID: string, role: string, parentID: string) => [() => void, Channel<Error>, Error | null]) | null,
    ): void;
    setInProcessSpawnForTests(): void;
  }
}


// The wasm-spawn methods below hang on AgentBuilder by prototype assignment;
// builder.ts only declares runSubAgentWasm/runSubAgentInProcess, so the rest are
// reached through this structural view.
interface builderWasmExt {
  spawnWasmWorker(
    sp: WorkerSpawner,
    subID: string,
    role: string,
    parentID: string,
    runnerBin: string,
    moduleBytes: Uint8Array | null,
    format: string,
  ): Promise<[stop: () => void, crashCh: Channel<Error | null>, err: Error | null]>;
  driveWasmWorker(
    signal: AbortSignal | undefined,
    sp: WorkerSpawner,
    parentID: string,
    task: string,
    subID: string,
    taskID: string,
    leaf: Role,
    prompt: string,
    stop: () => void | Promise<void>,
    crashCh: Channel<Error | null>,
  ): Promise<[SubAgentResult, boolean]>;
}
const wasmExt = (b: AgentBuilder): builderWasmExt => b as unknown as builderWasmExt;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// abortPromise resolves when signal aborts; with no signal it never resolves —
// the TS stand-in for a nil Go channel, which blocks forever in a select.
function abortPromise(signal: AbortSignal | undefined): Promise<void> {
  if (signal == null) return new Promise(() => {});
  if (signal.aborted) return Promise.resolve();
  return new Promise((res) => signal.addEventListener("abort", () => res(), { once: true }));
}

// setWorkerSpawner wires the daemon's worker-spawner surface into the builder
// (called from assembly, where both exist).
patchClass(() => AgentBuilder, "setWorkerSpawner", function (this: AgentBuilder, sp: WorkerSpawner): void {
  this.workerSpawner.set(sp);
});

// setWorkerBin overrides the nine binary used for worker children (tests).
patchClass(() => AgentBuilder, "setWorkerBin", function (this: AgentBuilder, p: string): void {
  this.workerBin = p;
});

// workerDispatcher builds the dispatcher a registered wasm worker's tool calls
// run through (adr/wasm-agents.md): the same core tools a loop gets, bound to
// the worker's agent id and pruned to its leaf role's allowlist, with approval
// gates owned by the parent session — the wasm module forwards every tool call
// here over the bridged socket.
patchClass(() => AgentBuilder, "workerDispatcher", function (this: AgentBuilder, agentID: string, roleName: string, parentID: string) {
  const leaf = this.roles.resolveLeaf(roleName);
  const lc = this.cfg.loop;
  const d = newDispatcher();
  if (lc.mgr != null) {
    // runningPlugins is the sync snapshot field (running() is the async mutex
    // accessor); workerDispatcher must stay sync — daemon.workerDispatcherFn
    // expects a Dispatcher, not a Promise.
    for (const p of lc.mgr.runningPlugins) {
      if (p != null) {
        d.registerPlugin(lc.mgr, p);
      }
    }
  }
  this.registerCoreTools(d, lc, agentID, null, null);
  if (!leaf.allTools) {
    const allow = ["gap_report", ...(leaf.tools ?? []), ...coreToolNames, "tool_list", "doc_read", "doc_search"];
    d.restrictTo(allow);
  }
  // Approval gates inherit the parent session as owner (R-HITL.5), so a gated
  // tool a wasm worker reaches for is still put to the human watching the
  // spawning conversation — delegation is not a way around require_approval.
  let gate = new gateCtx({ owner: parentID, origin: `sub-agent ${JSON.stringify(leaf.name)} (wasm)` });
  if (!gate.gated() || !this.cfg.gateSubAgents) {
    gate = new gateCtx();
  }
  if (gate.gated() && this.cfg.hitl != null && this.cfg.approvalTools.length > 0) {
    this.registerApprovalGates(d, agentID, gate);
  }
  return d;
});

// runSubAgentWasm runs one sub-agent loop as a Wasm module inside the
// wasm-runner child (adr/wasm-agents.md, spawn = "wasm"). The daemon execs the
// runner binary, hands it the embedded agent module over stdin, and the
// runner bridges the daemon's worker socket to the module's stdio — so from
// here on the protocol is identical to spawn = "process".
patchClass(() => AgentBuilder, "runSubAgentWasm", async function (
  this: AgentBuilder,
  signal: AbortSignal | undefined,
  parentID: string,
  task: string,
  subID: string,
  taskID: string,
  leaf: Role,
  prompt: string,
): Promise<[SubAgentResult, boolean]> {
  const sp = this.workerSpawner.get();
  if (sp == null) {
    return [{ task, result: "", err: null }, false];
  }

  // A test hook replaces the runner exec entirely, so skip runner/module
  // resolution when one is installed.
  if (this.spawnWorkerHook != null) {
    const [h, err] = await this.runners.acquire(subID, () =>
      this.spawnWasmWorker(sp, subID, leaf.name, parentID, "", null, ""),
    );
    if (err != null || h == null) {
      return [{ task, result: "", err: err ?? new Error("runner acquire failed") }, true];
    }
    try {
      return await this.driveWasmWorker(signal, sp, parentID, task, subID, taskID, leaf, prompt, () => {}, h.exitCh);
    } finally {
      await this.runners.release(subID); // Go: defer f.runners.release(subID)
    }
  }

  // Resolution order: configured path, then next to the nine binary, then
  // the assets embedded at build time (wasmassets tag) — the runner binary
  // is materialized to a 0700 temp file, removed on shutdown
  // (adr/wasm-agents.md).
  let runnerBin: string = this.cfg.wasmRunnerBin;
  let runnerCleanup = "";
  let runnerCleanupFn: () => void | Promise<void> = () => {};
  if (runnerBin === "") {
    runnerBin = path.join(path.dirname(process.execPath), "nine-wasm-runner"); // os.Executable()
  }
  if (runnerBin === "" || !(await fileExists(runnerBin))) {
    // Embedded assets materialize into a private 0700 dir with a 0500
    // (read-only) binary — never a loose file in the shared temp dir.
    const [p, cleanupFn, err] = await materializeRunner();
    if (err != null) {
      return [{ task, result: "", err }, true];
    }
    if (p !== "") {
      runnerBin = p;
      runnerCleanupFn = cleanupFn ?? (() => {});
    }
  }
  if (runnerBin === "" || !(await fileExists(runnerBin))) {
    return [
      { task, result: "", err: new Error("wasm-runner binary not found (set NINE_WASM_RUNNER_BIN or build with -tags wasmassets)") },
      true,
    ];
  }
  const w = await checkRunnerPerms(runnerBin);
  if (w !== "") {
    log.warn(w); //nolint:gosec // G706: the path in w went through logsafe.Value
  }

  // The loop the sub-agent runs under is its parent agent's own (§2, §6b):
  // the blob in the parent's database, hash-verified and extracted into the
  // daemon's cache — a hard error surfaces an ABI mismatch or hash failure
  // rather than adapting the agent's code. With no loop (no cache dir, an
  // agent never provisioned, the default build) the daemon's configured
  // module applies, exactly as before.
  let moduleBytes: Uint8Array | null = null;
  let format = "wasip1";
  let probation: { st: Store; sha: string } | null = null;
  if ((this.cfg.loopCacheDir ?? "") !== "" && this.agentMemory != null) {
    const st = this.agentMemory(parentID);
    if (st != null) {
      let loop: Awaited<ReturnType<typeof loopForStore>>;
      try {
        loop = await loopForStore(st, this.cfg.loopCacheDir ?? "");
      } catch (err) {
        return [{ task, result: "", err: asError(err) }, true];
      }
      if (loop !== null) {
        moduleBytes = loop.bytes;
        format = loop.format;
        probation = { st, sha: loop.sha256 };
      }
    }
  }
  if (moduleBytes == null && this.cfg.wasmAgentModule !== "") {
    try {
      moduleBytes = new Uint8Array(await readFile(this.cfg.wasmAgentModule)); // operator-configured path
    } catch (err) {
      return [{ task, result: "", err: new Error(`read wasm agent module: ${(err as Error).message}`, { cause: err }) }, true];
    }
    if (this.cfg.wasmAgentModule.endsWith("wasip2.wasm")) {
      format = "wasip2";
    }
  } else {
    for (const cand of [
      { name: "agent-wasip2.wasm", format: "wasip2" },
      { name: "agent-wasip1.wasm", format: "wasip1" },
    ]) {
      const p = path.join(path.dirname(process.execPath), cand.name);
      try {
        moduleBytes = new Uint8Array(await readFile(p));
        format = cand.format;
        break;
      } catch {
        // try the next candidate
      }
    }
  }
  if (moduleBytes == null) {
    const [b, f2] = await agentModule();
    if (b != null) {
      moduleBytes = b;
      format = f2;
    }
  }
  if (moduleBytes == null) {
    return [
      { task, result: "", err: new Error("wasm agent module not found (set NINE_WASM_AGENT_MODULE or build with -tags wasmassets)") },
      true,
    ];
  }
  try {
    // Spawn the worker through the supervisor: one runner process per agent,
    // supervised — a crash restarts that agent's runner without touching the
    // others (adr/wasm-agent-tools.md P2). Production always execs the
    // wasm-runner; tests may inject spawnWorkerHook to drive a worker over the
    // socket without the runner binary (wasm stays the only production mode).
    const [h, err] = await this.runners.acquire(subID, () =>
      this.spawnWasmWorker(sp, subID, leaf.name, parentID, runnerBin, moduleBytes, format),
    );
    if (err != null || h == null) {
      return [{ task, result: "", err: err ?? new Error("runner acquire failed") }, true];
    }
    try {
      const res = await this.driveWasmWorker(signal, sp, parentID, task, subID, taskID, leaf, prompt, () => {}, h.exitCh);
      // Probation settles on the run's outcome (§2): a passing first run
      // promotes the loop, a failing one rolls the agent back; the operator
      // is told either way.
      if (probation !== null) {
        const outcome = loopProbationOutcome(probation.st, probation.sha, res[0].err == null);
        if (outcome !== "") {
          log.info("loop probation settled", "loop", probation.sha, "passed", res[0].err == null);
          if (this.cfg.notifyUser != null) {
            try {
              this.cfg.notifyUser(parentID, outcome);
            } catch {
              // the feed is best-effort, like every journaling path
            }
          }
        }
      }
      return res;
    } finally {
      await this.runners.release(subID); // Go: defer f.runners.release(subID)
    }
  } finally {
    if (runnerCleanup !== "") {
      await rm(runnerCleanup).catch(() => {}); //nolint:errcheck // Go: os.Remove ignores errors
    }
    await runnerCleanupFn(); // Go: defer runnerCleanupFn()
  }
});

// driveWasmWorker waits for the spawned worker to register, delivers the task,
// and waits for its worker_result.
patchClass(() => AgentBuilder, "driveWasmWorker", async function (
  this: AgentBuilder,
  signal: AbortSignal | undefined,
  sp: WorkerSpawner,
  _parentID: string,
  task: string,
  subID: string,
  taskID: string,
  leaf: Role,
  prompt: string,
  stop: () => void | Promise<void>,
  crashCh: Channel<Error | null>,
): Promise<[SubAgentResult, boolean]> {
  try {
    const deadline = Date.now() + workerSpawnStartupTimeoutMs;
    while (!sp.workerRegistered(subID)) {
      const winner = await Promise.race([
        crashCh.recv().then((r) => ({ kind: "crash" as const, err: r.done ? null : r.value })),
        abortPromise(signal).then(() => ({ kind: "abort" as const })),
        sleep(10).then(() => ({ kind: "tick" as const })),
      ]);
      if (winner.kind === "crash") {
        return [
          {
            task,
            result: "",
            err: new Error(`wasm-runner exited during startup: ${winner.err?.message ?? "unknown error"}`, {
              cause: winner.err ?? undefined,
            }),
          },
          true,
        ];
      }
      if (winner.kind === "abort") {
        return [{ task, result: "", err: new Error("context canceled") }, true]; // Go: ctx.Err()
      }
      if (Date.now() > deadline) {
        return [{ task, result: "", err: new Error("wasm-runner did not register in time") }, true];
      }
    }

    let systemCore = leaf.systemPrompt;
    if (systemCore === "") {
      systemCore = this.cfg.loop.systemPrompt;
    }

    const wait = sp.registerWorkerWait(subID);
    try {
      await sp.sendWorkerTask(subID, taskID, systemCore, prompt, leaf.name);
    } catch (err) {
      return [{ task, result: "", err: err as Error }, true];
    }

    const res = await Promise.race([
      wait.recv().then((r) => ({ kind: "result" as const, res: (r.done ? null : r.value) as WorkerResultReq | null })),
      crashCh.recv().then((r) => ({ kind: "crash" as const, err: r.done ? null : r.value })),
      abortPromise(signal).then(() => ({ kind: "abort" as const })),
    ]);
    if (res.kind === "result" && res.res != null) {
      if (res.res.status === "done") {
        return [{ task, result: res.res.result, err: null }, true];
      }
      return [{ task, result: "", err: new Error(res.res.result) }, true];
    }
    if (res.kind === "crash") {
      return [
        { task, result: "", err: new Error(`wasm-runner crashed: ${res.err?.message ?? "unknown error"}`, { cause: res.err ?? undefined }) },
        true,
      ];
    }
    return [{ task, result: "", err: new Error("context canceled") }, true]; // Go: ctx.Err()
  } finally {
    await stop(); // Go: defer stop()
  }
});

// spawnWasmWorker starts one wasm worker for subID and returns its stop func
// and crash channel. Production execs the wasm-runner with the module on stdin;
// this.spawnWorkerHook (set by the eval harness in unit tests) replaces that with
// an in-process worker over the same socket — wasm remains the only production
// spawn mode either way.
//
// Returns [stop, crashCh, err].
patchClass(() => AgentBuilder, "spawnWasmWorker", async function (
  this: AgentBuilder,
  sp: WorkerSpawner,
  subID: string,
  role: string,
  parentID: string,
  runnerBin: string,
  moduleBytes: Uint8Array | null,
  format: string,
): Promise<[stop: () => void, crashCh: Channel<Error | null>, err: Error | null]> {
  if (this.spawnWorkerHook != null) {
    // The hook's channel is Channel<Error>; Channel is invariant in T (private
    // fifo), so cast the tuple to the nullable-element type used here.
    return this.spawnWorkerHook(sp.socketPath, subID, role, parentID) as unknown as [() => void, Channel<Error | null>, Error | null];
  }
  const cmd = spawn(runnerBin, ["--socket", sp.socketPath, "--agent-id", subID, "--role", role, "--parent", parentID], {
    //nolint:gosec // operator-configured runner
    stdio: ["pipe", "ignore", "ignore"], // Go: StdinPipe; nil Stdout/Stderr connect to /dev/null
    // The agent module inherits the runner's env (WASI), so the child gets only
    // the allowlisted vars — never the daemon's secrets (see wasm_tools.go).
    env: envObject(sanitizedRunnerEnv(null)),
  });
  let spawnErr: Error | null = null;
  cmd.once("error", (e) => {
    spawnErr = e;
  });
  // The runner reads the module handshake as the first stdin line.
  const hs = JSON.stringify({
    module_b64: Buffer.from(moduleBytes ?? new Uint8Array(0)).toString("base64"),
    format,
    max_memory_mb: this.cfg.workerMaxMemoryMB, // linear-memory cap in the runner (adr/wasm-agents.md §2)
  });
  let writeErr: Error | null = null;
  cmd.stdin!.write(hs + "\n", (e) => {
    if (e != null) {
      writeErr = e;
      cmd.kill("SIGKILL");
    }
  });
  const getWriteErr = (): Error | null => writeErr;
  const se = spawnErr as Error | null;
  if (se != null || cmd.pid == null) {
    const err = new Error(`spawn wasm-runner: ${se?.message ?? "no pid"}`, { cause: se ?? undefined });
    return [() => {}, new Channel<Error | null>(1), err];
  }
  const we = getWriteErr();
  if (we != null) {
    const err = new Error(`write module handshake: ${we.message}`, { cause: we });
    return [() => {}, new Channel<Error | null>(1), err];
  }

  await writeWorkerPid(sp.socketPath, subID, cmd.pid);
  const watch = watchProcess(cmd);
  const crashCh = new Channel<Error | null>(1);
  void (async () => {
    await crashCh.send(await watch.wait()); // Go: go func() { crashCh <- watch.Wait() }()
  })();
  const stopAsync = async (): Promise<void> => {
    await rm(path.join(workerPidDir(sp.socketPath), socketSafe(subID) + ".pid"), { force: true }).catch(() => {}); //nolint:errcheck // Go: os.Remove ignores errors
    if (watch.exited()) return;
    cmd.kill("SIGTERM"); // syscall.SIGTERM
    const reaped = await Promise.race([watch.done().then(() => true as const), sleep(StopGrace).then(() => false as const)]);
    if (!reaped) {
      cmd.kill("SIGKILL");
      await watch.done();
    }
  };
  // The stop func is fire-and-forget (its Go signature is func()); the SIGTERM/
  // grace/SIGKILL sequence runs in the background exactly as Go's would when
  // deferred, and driveWasmWorker awaits nothing from it.
  const stop = (): void => {
    void stopAsync();
  };
  return [stop, crashCh, null];
});

// setSpawnWorkerHook installs a test-only replacement for exec'ing the
// wasm-runner (see spawnWasmWorker). Production code never calls it.
patchClass(() => AgentBuilder, "setSpawnWorkerHook", function (
  this: AgentBuilder,
  hook: ((socketPath: string, subID: string, role: string, parentID: string) => [() => void, Channel<Error>, Error | null]) | null,
): void {
  this.spawnWorkerHook = hook;
});

// runSubAgentInProcess is the test-only executor behind inProcessSpawn: it
// builds the sub-agent loop with the same gate inheritance the wasm path gets
// from the parent session, and runs it in-process. Production never takes it.
patchClass(() => AgentBuilder, "runSubAgentInProcess", async function (
  this: AgentBuilder,
  signal: AbortSignal | undefined,
  _parentID: string,
  task: string,
  subID: string,
  _taskID: string,
  leaf: Role,
  prompt: string,
  gate: gateCtx,
  depthGuard: number,
): Promise<SubAgentResult> {
  const loop = await this.build(subID, leaf, depthGuard - 1, this.subGate(gate, leaf.name, task), null);
  try {
    const res = await loop.run(signal, prompt);
    return { task, result: res, err: null };
  } catch (err) {
    return { task, result: "", err: err as Error };
  }
});

// setInProcessSpawnForTests makes sub-agent loops run in-process instead of
// exec'ing the wasm-runner — a test double only; production is wasm-only.
patchClass(() => AgentBuilder, "setInProcessSpawnForTests", function (this: AgentBuilder): void {
  this.inProcessSpawn = true;
});

// envObject converts the Go-style "K=V" allowlist result to spawn's env object;
// values may contain "=".
function envObject(env: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const kv of env) {
    const i = kv.indexOf("=");
    out[kv.slice(0, i)] = kv.slice(i + 1);
  }
  return out;
}
