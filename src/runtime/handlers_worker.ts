// Ported from internal/runtime/handlers_worker.go.
//
// Agent-worker channel handlers (adr/agent-processes.md §3): a spawned
// `nine agent-worker` child connects to the daemon socket, registers its
// agent id and pid, streams progress events, and delivers its final result.
// The connection binding set at register is the authority for agent_id on
// everything the child sends afterward — the payload's own agent_id is never
// trusted, so a child cannot forge another agent's journal rows.
//
// Go methods on *Daemon are ported as exported functions taking the daemon as
// their first argument — the shape daemon.ts's dispatch calls them in:
// await handleAgentWorkerRegister(d, conn, enc, r), handleWorkerEvent(d, conn, enc, r),
// await sweepWorkerPids(d), etc. The WorkerSpawner-facing verbs are also attached
// to the Daemon class (augmentation + prototype assignment, the goal_session.ts
// pattern) so a Daemon satisfies the WorkerSpawner interface the builder holds.
//
// Locking note: Go guards the worker maps with workerMu (sync.Mutex). The TS
// Mutex is promise-based, but every critical section here is a synchronous
// block with no await inside, so each mutation is atomic on the JS event loop
// and the unlocked reads in the small accessors are linearizable — they see
// exactly the before- or after-state, as under the Go mutex (daemon.ts's
// emitProgress relies on the same single-read atomicity).

import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import type { Socket } from "node:net";
import path from "node:path";

const execFileAsync = promisify(execFileCb);

import type { Dispatcher } from "../agent/dispatcher.js";
import { BoardQueued, BoardRunning, type BoardTaskPatch } from "../memory/board.js";
import type { AgentStores } from "../memory/agent_stores.js";
import type { Store as MemoryStore } from "../memory/db.js";
import type { SessionEvent } from "../memory/events.js";
import * as protocol from "../protocol/index.js";
import { socketSafe, StopGrace } from "../proc/proc.js";
import { newRelatedIndexer } from "../subscribers/related.js";
import { Channel } from "../util/channel.js";
import { log } from "../util/logger.js";
import { Mutex } from "../util/mutex.js";
import { Daemon, type MsgEncoder } from "./daemon.js";
import { errMsg } from "./handlers_operator.js";
import { llmCompleteToolName } from "./llm_tool.js";
import { patchClass } from "../util/patch.js";

// WorkerSpawner is the daemon surface the agent builder uses to run a sub-agent
// as a child process (adr/agent-processes.md §3, §7 P1). The Daemon implements it.
export interface WorkerSpawner {
  // socketPath is the daemon unix socket children connect to (the Daemon's
  // public socketPath field serves as Go's SocketPath() method).
  readonly socketPath: string;
  // workerRegistered reports whether a child has registered its agent id.
  workerRegistered(agentID: string): boolean;
  // sendWorkerTask delivers one run on the child's registered connection.
  sendWorkerTask(agentID: string, taskID: string, system: string, task: string, role: string): void;
  // registerWorkerWait returns a channel that receives the child's final
  // worker_result for agentID.
  registerWorkerWait(agentID: string): Channel<protocol.WorkerResultReq>;
}

// The worker helper methods hang off the Daemon class from daemon.ts by
// prototype assignment, with the signatures merged onto the class type by the
// augmentation below (the sqldb/browse.ts pattern), so both call styles work:
// daemon.ts dispatch uses the standalone functions (handleWorkerEvent(d, …)),
// handlers.ts uses the methods (d.workerAgentID(conn), d.toolAllowedOnConn(…)).
declare module "./daemon.js" {
  interface Daemon {
    handleAgentWorkerRegister(conn: Socket, enc: MsgEncoder, r: protocol.AgentWorkerRegisterReq): Promise<void>;
    workerRegistered(agentID: string): boolean;
    sendWorkerTask(agentID: string, taskID: string, system: string, task: string, role: string): void;
    registerWorkerWait(agentID: string): Channel<protocol.WorkerResultReq>;
    workerAgentID(conn: Socket): string;
    workerDispatcher(agentID: string): Dispatcher | null;
    toolAllowedOnConn(conn: Socket, tool: string, token: string): boolean;
    workerVerbAllowed(conn: Socket, token: string): boolean;
    sweepWorkerPids(): Promise<string[] | null>;
    requeueOrphanClaims(orphanIDs: string[] | null): Promise<void>;
    handleWorkerEvent(conn: Socket, enc: MsgEncoder, r: protocol.WorkerEventReq): void;
    handleWorkerResult(conn: Socket, enc: MsgEncoder, r: protocol.WorkerResultReq): void;
    handleWorkerToken(conn: Socket, enc: MsgEncoder, r: protocol.WorkerTokenReq): void;
    handleWorkerTokenValidate(enc: MsgEncoder, r: protocol.WorkerTokenValidateReq): void;
    handleWorkerAsk(conn: Socket, enc: MsgEncoder, r: protocol.WorkerAskReq): void;
    handleIndexTurn(conn: Socket, enc: MsgEncoder, r: protocol.IndexTurnReq): Promise<void>;
    handleSupervisorEvent(enc: MsgEncoder, r: protocol.SupervisorEventReq): Promise<void>;
  }
}

// workerConn is a registered worker's connection with its encoder guarded by a
// mutex, so the dispatch loop and out-of-band writers (e.g. a resolved
// worker_ask) can both send safely.
export class workerConn {
  readonly mu = new Mutex();

  constructor(
    readonly conn: Socket,
    private readonly enc: MsgEncoder,
  ) {}

  async write(m: protocol.Msg): Promise<void> {
    await this.mu.withLock(() => {
      this.enc.encode(m); // Go: enc.Encode(m) //nolint:errcheck
    });
  }
}

// handleAgentWorkerRegister binds the connection to the child's agent id,
// records its pid in the pid registry (swept at boot to reap orphans), and
// builds the child's role-scoped dispatcher via the builder-wired factory.
export async function handleAgentWorkerRegister(
  d: Daemon,
  conn: Socket,
  enc: MsgEncoder,
  r: protocol.AgentWorkerRegisterReq,
): Promise<void> {
  await d.workerMu.withLock(() => {
    // Rebind cleanly: if this connection was bound to another agent id, that
    // binding dies with it (its tokens too); if the agent id was bound to a
    // different connection, that connection loses its binding, so its later
    // close cannot tear down this registration.
    const prev = d.workerConnAgent.get(conn);
    if (prev !== undefined && prev !== r.agentID) {
      if (d.workerAgentConn.get(prev) === d.workerConns.get(conn)) {
        d.workerAgentConn.delete(prev);
      }
      d.workerRoles.delete(prev);
      if (d.registry != null) {
        d.registry.workerTokenRevokeAgent(prev);
      }
    }
    const old = d.workerAgentConn.get(r.agentID);
    if (old !== undefined && old != null && old.conn !== conn) {
      d.workerConnAgent.delete(old.conn);
    }
    d.workerConnAgent.set(conn, r.agentID);
    d.workerAgentConn.set(r.agentID, d.workerConns.get(conn) as workerConn);
    d.workerRoles.set(r.agentID, r.role);
  });
  const fn = d.workerDispatcherFn;
  if (fn != null) {
    const disp = fn(r.agentID, r.role, r.parentID);
    if (disp != null) {
      await d.workerMu.withLock(() => {
        d.workerDispatchers.set(r.agentID, disp);
      });
    }
  }
  log.info("agent_worker_register", "agent_id", r.agentID, "role", r.role, "parent", r.parentID, "pid", r.pid);
  enc.encode(protocol.newOKMsg(r.agentID, "agent_worker"));
}

// workerDispatcher returns the per-child dispatcher for a registered worker,
// or null for ordinary connections (which use the operator core dispatcher).
export function workerDispatcher(d: Daemon, agentID: string): Dispatcher | null {
  return d.workerDispatchers.get(agentID) ?? null;
}

// workerPidDir is where agent-worker pidfiles live: beside the daemon socket,
// in a workers/ subdirectory. The daemon owns that directory's lifecycle —
// at boot every pidfile in it belongs to a crashed daemon, so its pid is an
// orphan to reap (adr/agent-processes.md §5).
export function workerPidDir(socketPath: string): string {
  return path.join(path.dirname(socketPath), "workers");
}

// sweepWorkerPids reaps orphan agent-worker children of a crashed daemon: each
// pidfile's pid is SIGTERM'd (SIGKILL after StopGrace, polled — the orphan
// is not our child, so Wait is meaningless here) if still alive, and the file
// removed either way. It returns the agent ids whose pidfiles were present —
// every one of them belonged to the previous daemon instance, so any board
// task they claimed is requeued. Best-effort: unreadable dirs and dead pids
// are logged and skipped. A pid whose /proc cmdline is readable and does not
// look like a worker is left alone (pid reuse must not kill an innocent
// process), but its file is still removed and its id still requeued.
export async function sweepWorkerPids(d: Daemon): Promise<string[] | null> {
  const dir = workerPidDir(d.socketPath);
  let entries: Array<{ name: string }>;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      log.warn("worker pid sweep: read dir", "dir", dir, "err", errMsg(err));
    }
    return null;
  }
  const orphans: string[] = [];
  for (const e of entries) {
    if (!e.name.endsWith(".pid")) {
      continue;
    }
    const filePath = path.join(dir, e.name);
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch {
      continue;
    }
    const t = raw.trim();
    // Go: strconv.Atoi(strings.TrimSpace(...)) — anything non-numeric removes
    // the file and is skipped.
    if (!/^[+-]?\d+$/.test(t)) {
      await rm(filePath).catch(() => {});
      continue;
    }
    const pid = parseInt(t, 10);
    if (pid <= 0) {
      await rm(filePath).catch(() => {});
      continue;
    }
    orphans.push(e.name.slice(0, -".pid".length)); // Go: strings.TrimSuffix(name, ".pid")
    if (pidAlive(pid)) {
      if (!(await pidLooksLikeWorker(pid))) {
        log.warn("worker pid sweep: pid does not look like a worker, not signaling (pid reuse?)", "pid", pid, "file", e.name);
      } else {
        log.info("reaping orphan worker from previous daemon", "pid", pid, "file", e.name);
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // already gone
        }
        if (!(await waitPidExit(pid, StopGrace))) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // already gone
          }
          await waitPidExit(pid, 5000); // 5 * time.Second
        }
      }
    }
    await rm(filePath).catch(() => {});
  }
  return orphans;
}

// pidAlive reports whether pid names a live process. Go: syscall.Kill(pid, 0) == nil.
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// waitPidExit polls until pid is gone or the budget expires.
async function waitPidExit(pid: number, budgetMs: number): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 25)); // 25 * time.Millisecond
  }
  return !pidAlive(pid);
}

// pidLooksLikeWorker is the pid-reuse guard for the boot sweep: the cmdline of
// a real worker child always contains its `-worker` subcommand. Linux reads it
// from /proc; elsewhere (macOS) it falls back to `ps`. Only when both fail is
// it permissive — a sweep that cannot tell must not kill an innocent process,
// but on a host with neither /proc nor ps there is nothing to guard with.
async function pidLooksLikeWorker(pid: number): Promise<boolean> {
  try {
    const raw = await readFile(`/proc/${pid}/cmdline`);
    return raw.toString("utf8").replace(/\0/g, " ").includes("-worker");
  } catch {
    // no /proc (non-Linux): ask ps for the command line
  }
  try {
    const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "command="], { timeout: 2000 });
    return stdout.includes("-worker");
  } catch {
    return true;
  }
}

// requeueOrphanClaims puts board tasks claimed by dead agent-workers back to
// queued, clearing the claim (adr/agent-processes.md §5: a crashed worker never
// strands a task as running forever). Tasks claimed by anyone else are
// untouched. daemon.ts calls `await requeueOrphanClaims(this, await sweepWorkerPids(this))`.
// boardStoresForRequeue collects every board a boot requeue must sweep: the
// registry's legacy rows plus every agent database on disk (§6: boards are
// agent-owned, so orphaned claims sit in whichever agent's board claimed
// them). Opening them all is a boot-time cost the requeue already pays in
// pid sweeps.
async function boardStoresForRequeue(d: Daemon): Promise<MemoryStore[]> {
  const out: MemoryStore[] = [];
  if (d.registry != null) {
    out.push(d.registry);
  }
  const backend = d.store as unknown as { agentStores?: () => AgentStores } | null;
  if (backend != null && typeof backend.agentStores === "function") {
    const mgr = backend.agentStores();
    const ids = (await mgr.agentIDs()) ?? [];
    for (const id of ids) {
      try {
        out.push(await mgr.agentStore(id));
      } catch (err) {
        log.warn("requeue orphan claims: open agent board", "agent", id, "err", errMsg(err));
      }
    }
  }
  return out;
}

export async function requeueOrphanClaims(d: Daemon, orphanIDs: string[] | null): Promise<void> {
  const registry = d.registry;
  if (registry == null || orphanIDs == null || orphanIDs.length === 0) {
    return;
  }
  const dead = new Set(orphanIDs);
  const stores = await boardStoresForRequeue(d);
  // Page through all running tasks; a single capped list could miss claims.
  for (const store of stores) {
    for (let offset = 0; ; offset += 1000) {
      let tasks;
      try {
        tasks = store.boardTaskList(BoardRunning, 1000, offset) ?? [];
      } catch (err) {
        log.warn("requeue orphan claims: list running tasks", "err", errMsg(err));
        break;
      }
      for (const t of tasks) {
        if (t.claimed_by == null || t.claimed_by === "" || !dead.has(t.claimed_by)) {
          continue;
        }
        const queued = BoardQueued;
        const clear = "";
        try {
          store.boardTaskUpdate(t.id, { status: queued, claimed: clear } satisfies BoardTaskPatch);
        } catch (err) {
          log.warn("requeue orphan claim", "task", t.id, "err", errMsg(err));
          continue;
        }
        log.info("requeued board task claimed by dead agent-worker", "task", t.id, "claimed_by", t.claimed_by);
      }
      if (tasks.length < 1000) {
        break;
      }
    }
  }
}

// writeWorkerPid records a spawned child's pid so the next daemon boot can reap
// it if this daemon crashes (adr/agent-processes.md §5).
export async function writeWorkerPid(socketPath: string, agentID: string, pid: number): Promise<void> {
  const dir = workerPidDir(socketPath);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  } catch (err) {
    log.warn("worker pidfile: mkdir", "dir", dir, "err", errMsg(err));
    return;
  }
  const filePath = path.join(dir, socketSafe(agentID) + ".pid");
  try {
    await writeFile(filePath, String(pid), { mode: 0o600 });
  } catch (err) {
    log.warn("worker pidfile: write", "path", filePath, "err", errMsg(err));
  }
}

// workerRegistered reports whether an agent-worker child has registered.
export function workerRegistered(d: Daemon, agentID: string): boolean {
  return d.workerAgentConn.has(agentID);
}

// sendWorkerTask delivers one run to a registered agent-worker child.
export function sendWorkerTask(
  d: Daemon,
  agentID: string,
  taskID: string,
  system: string,
  task: string,
  role: string,
): void {
  const wc = d.workerAgentConn.get(agentID);
  if (wc == null) {
    throw new Error(`agent-worker ${agentID} is not registered`);
  }
  void wc.write(protocol.newWorkerTaskMsg(agentID, taskID, system, task, role)); // Go: wc.write(...) //nolint:errcheck
}

// registerWorkerWait returns a channel that receives the next worker_result
// from the given agent-worker. One wait per child: each run has its own subID.
export function registerWorkerWait(d: Daemon, agentID: string): Channel<protocol.WorkerResultReq> {
  const ch = new Channel<protocol.WorkerResultReq>(1); // Go: make(chan ..., 1)
  d.workerWaits.set(agentID, ch);
  return ch;
}

// Daemon implements WorkerSpawner through these prototype attachments, and the
// other helpers are attached the same way for the method-style call sites.
patchClass(() => Daemon, "workerRegistered", function (this: Daemon, agentID: string): boolean {
  return workerRegistered(this, agentID);
});
patchClass(() => Daemon, "sendWorkerTask", function (this: Daemon,
  agentID: string,
  taskID: string,
  system: string,
  task: string,
  role: string,
): void {
  sendWorkerTask(this, agentID, taskID, system, task, role);
});
patchClass(() => Daemon, "registerWorkerWait", function (this: Daemon, agentID: string): Channel<protocol.WorkerResultReq> {
  return registerWorkerWait(this, agentID);
});

// workerAgentID resolves the agent id a connection registered with, or "" if
// it never did. worker_event and worker_result refuse unregistered
// connections rather than trusting the payload's agent_id.
export function workerAgentID(d: Daemon, conn: Socket): string {
  return d.workerConnAgent.get(conn) ?? "";
}

// toolAllowedOnConn gates process-only tools by connection: llm_complete is
// the daemon-side LLM entry point for agent-worker children
// (adr/agent-processes.md Q1), so it is refused on any connection that has
// neither registered as a worker nor presented a live scoped worker token —
// the operator plugin_call surface must not become a raw LLM pipe.
export function toolAllowedOnConn(d: Daemon, conn: Socket, tool: string, token: string): boolean {
  if (tool !== llmCompleteToolName) {
    return true;
  }
  return workerVerbAllowed(d, conn, token);
}

// handleWorkerEvent appends one progress/journal event from an agent-worker
// child: forced onto the child's agent id, journaled durably, and fanned out
// to the agent's live progress stream — the journal is the sink.
export function handleWorkerEvent(d: Daemon, conn: Socket, enc: MsgEncoder, r: protocol.WorkerEventReq): void {
  const agentID = workerAgentID(d, conn);
  if (agentID === "") {
    enc.encode(protocol.newErrorMsg("worker_event before agent_worker_register"));
    return;
  }
  if (typeof r.event !== "object" || r.event === null || typeof (r.event as protocol.Msg).type !== "string") {
    enc.encode(
      protocol.newErrorMsg("worker_event: invalid event: json: cannot unmarshal value into Go value of type protocol.Msg"),
    );
    return;
  }
  const ev = r.event as protocol.Msg;
  ev.agent_id = agentID;
  const raw = JSON.stringify(ev);
  if (d.sink != null) {
    d.sink.append({
      agent_id: agentID,
      turn: 0,
      span_id: "agent-worker",
      type: String(ev.type),
      payload: raw,
    } satisfies SessionEvent);
  }
  d.emitProgress(agentID, ev);
  enc.encode(protocol.newOKMsg(agentID, "worker_event"));
}

// handleWorkerResult delivers an agent-worker child's final answer. The
// builder wires workerResultFn to complete the board task and notify the
// spawner; the daemon itself journals the outcome.
export function handleWorkerResult(d: Daemon, conn: Socket, enc: MsgEncoder, r: protocol.WorkerResultReq): void {
  const agentID = workerAgentID(d, conn);
  if (agentID === "") {
    enc.encode(protocol.newErrorMsg("worker_result before agent_worker_register"));
    return;
  }
  log.info("worker_result", "agent_id", agentID, "task", r.taskID, "status", r.status, "result_len", r.result.length);
  const ch = d.workerWaits.get(agentID);
  if (ch !== undefined) {
    // Go: select { case ch <- r: default: } — the wait is registered fresh per
    // run and deleted right after, so the cap-1 buffer always has room; a
    // closed channel's send rejects, which is dropped like the default branch.
    void ch.send(r).catch(() => {});
    d.workerWaits.delete(agentID);
  }
  enc.encode(protocol.newOKMsg(agentID, "worker_result"));
}

// defaultWorkerTokenTTL bounds a minted worker token when the request names no
// ttl, and maxWorkerTokenTTL caps one that does (adr/agent-processes.md Q5:
// tokens are short-lived, never open-ended). Milliseconds (Go: time.Hour,
// 24*time.Hour).
const defaultWorkerTokenTTLMS = 3_600_000;
const maxWorkerTokenTTLMS = 86_400_000;

// handleWorkerToken mints a scoped, short-lived bearer token for API access.
// Only a registered agent-worker connection may mint, and only for its own
// bound agent id, with the role it registered under — an ordinary socket
// client must not be able to mint a token that the API bearer check accepts.
// The raw token is returned once; only its sha256 is stored in the registry.
export function handleWorkerToken(d: Daemon, conn: Socket, enc: MsgEncoder, r: protocol.WorkerTokenReq): void {
  const bound = d.workerConnAgent.get(conn);
  let role = d.workerRoles.get(bound ?? "");
  if (bound === undefined || bound === "" || r.agentID !== bound) {
    enc.encode(
      protocol.newErrorMsg("worker_token: only a registered agent-worker connection can mint a token for its own agent id"),
    );
    return;
  }
  if (role == null || role === "") {
    role = r.role;
  }
  const registry = d.registry;
  if (registry == null) {
    enc.encode(protocol.newErrorMsg("worker_token: no registry store wired"));
    return;
  }
  let ttlMs = r.ttl * 1000; // Go: time.Duration(r.TTL) * time.Second
  if (ttlMs <= 0) {
    ttlMs = defaultWorkerTokenTTLMS;
  } else if (ttlMs > maxWorkerTokenTTLMS) {
    ttlMs = maxWorkerTokenTTLMS;
  }
  let raw: string;
  try {
    raw = registry.workerTokenCreate(bound, role, ttlMs);
  } catch (err) {
    enc.encode(protocol.newErrorMsg("worker_token: " + errMsg(err)));
    return;
  }
  enc.encode(protocol.newTextMsg(protocol.TypeWorkerToken, raw));
}

// handleWorkerTokenValidate reports a raw token's scope as JSON, or an error
// when it is not a live worker token. The API server's bearer check calls this
// when the configured [api].auth_token does not match.
export function handleWorkerTokenValidate(d: Daemon, enc: MsgEncoder, r: protocol.WorkerTokenValidateReq): void {
  const registry = d.registry;
  if (registry == null) {
    enc.encode(protocol.newErrorMsg("worker_token_validate: no registry store wired"));
    return;
  }
  let info, ok: boolean;
  try {
    [info, ok] = registry.workerTokenValidate(r.token);
  } catch (err) {
    enc.encode(protocol.newErrorMsg("worker_token_validate: " + errMsg(err)));
    return;
  }
  if (!ok) {
    enc.encode(protocol.newErrorMsg("invalid or expired worker token"));
    return;
  }
  enc.encode(
    protocol.newTextMsg(protocol.TypeWorkerTokenValidate, JSON.stringify({ agent_id: info.agentID, role: info.role })),
  );
}

// handleWorkerAsk raises a human question on behalf of an agent-worker child:
// the pending request is owned by the parent session named in the ask (or the
// child itself when none), so a human watching that session answers it. The
// daemon replies ok at once and delivers the worker_answer on the same
// connection when the HITL coordinator resolves it (adr/agent-processes.md P2).
export function handleWorkerAsk(d: Daemon, conn: Socket, enc: MsgEncoder, r: protocol.WorkerAskReq): void {
  const agentID = workerAgentID(d, conn);
  if (agentID === "") {
    enc.encode(protocol.newErrorMsg("worker_ask before agent_worker_register"));
    return;
  }
  const hitl = d.hitl;
  if (hitl == null) {
    enc.encode(protocol.newErrorMsg("worker_ask: HITL not wired"));
    return;
  }
  let owner = r.parentID;
  if (owner === "") {
    owner = agentID;
  }
  const wc = d.workerAgentConn.get(agentID);
  if (wc == null) {
    enc.encode(protocol.newErrorMsg("worker_ask: worker connection gone"));
    return;
  }
  log.info("worker_ask", "agent_id", agentID, "owner", owner, "question", r.question);
  enc.encode(protocol.newOKMsg(agentID, "worker_ask"));
  void (async () => {
    try {
      const ans = await hitl.askFrom(undefined, agentID, owner, "agent-worker (process)", r.question, r.options);
      await wc.write(protocol.newWorkerAnswerMsg("", ans));
    } catch (err) {
      await wc.write(protocol.newErrorMsg("worker_ask: " + errMsg(err)));
    }
  })();
}

// handleIndexTurn runs the daemon-side related-session indexing for one
// completed turn (adr/agent-processes.md P4): the indexer child process follows
// the journal and forwards turn_end events here, so the embedder and the store
// stay single-owner. Guarded like llm_complete: a registered worker connection
// or a live scoped worker token.
export async function handleIndexTurn(d: Daemon, conn: Socket, enc: MsgEncoder, r: protocol.IndexTurnReq): Promise<void> {
  if (!workerVerbAllowed(d, conn, r.token)) {
    enc.encode(
      protocol.newErrorMsg("index_turn is only available to a registered agent-worker or a live scoped token"),
    );
    return;
  }
  const embedder = d.embedder;
  const registry = d.registry;
  if (embedder == null || registry == null) {
    enc.encode(protocol.newErrorMsg("index_turn: no embedder or registry wired"));
    return;
  }
  const p = r.payload as { seq?: unknown; result?: unknown } | null;
  if (
    typeof p !== "object" ||
    p === null ||
    (p.seq !== undefined && typeof p.seq !== "number") ||
    (p.result !== undefined && p.result !== null && typeof p.result !== "string")
  ) {
    enc.encode(
      protocol.newErrorMsg("index_turn: bad payload: json: cannot unmarshal value into Go value of type struct { Seq int64; Result string }"),
    );
    return;
  }
  const idx = newRelatedIndexer(registry, embedder);
  // Go marshals {"result": …} into the event's json.RawMessage payload; the
  // TS SessionEvent payload holds the parsed JSON value (see
  // subscribers/related.ts), so the object goes in directly.
  try {
    await idx.handle(undefined, {
      agent_id: r.agentID,
      seq: p.seq ?? 0,
      span_id: "",
      type: "turn_end",
      payload: { result: p.result ?? "" },
    } satisfies SessionEvent);
  } catch (err) {
    log.warn("index_turn", "agent_id", r.agentID, "err", errMsg(err));
    enc.encode(protocol.newErrorMsg("index_turn: " + errMsg(err)));
    return;
  }
  enc.encode(protocol.newOKMsg(r.agentID, "index_turn"));
}

// handleSupervisorEvent runs the daemon-side reaction for one supervisor event
// forwarded by a P4 `nine supervisor-worker` child (adr/agent-processes.md P4).
// The unix socket is the trust boundary (local, no auth), so no worker binding
// is required — same as the operator verbs. The journal seq rides along so the
// reaction dedups at-least-once redelivery (R-SUP.1/R-SUP.6).
export async function handleSupervisorEvent(d: Daemon, enc: MsgEncoder, r: protocol.SupervisorEventReq): Promise<void> {
  const supervisor = d.supervisor;
  if (supervisor == null) {
    enc.encode(protocol.newErrorMsg("no supervisor wired"));
    return;
  }
  // Go marshals map[string]any{"kind","agent_id","payload"} — encoding/json
  // sorts map keys, so the insertion order below matches the Go output.
  const payload = JSON.stringify({ agent_id: r.agentID, kind: r.kind, payload: r.payload });
  try {
    await supervisor.handle(undefined, {
      seq: r.seq,
      agent_id: r.agentID,
      span_id: "",
      type: "supervisor",
      payload,
    } satisfies SessionEvent);
  } catch (err) {
    enc.encode(protocol.newErrorMsg("supervisor_event: " + errMsg(err)));
    return;
  }
  enc.encode(protocol.newOKMsg(r.agentID, "supervisor_event"));
}

// workerVerbAllowed reports whether the connection may use a worker-only verb
// (llm_complete, index_turn): a registered worker connection, or a live scoped
// worker token for external callers (P2/P4).
export function workerVerbAllowed(d: Daemon, conn: Socket, token: string): boolean {
  if (workerAgentID(d, conn) !== "") {
    return true;
  }
  const registry = d.registry;
  if (token !== "" && registry != null) {
    try {
      const [, ok] = registry.workerTokenValidate(token);
      return ok;
    } catch {
      return false;
    }
  }
  return false;
}

// Method-style attachments on Daemon for the helpers above.
patchClass(() => Daemon, "workerAgentID", function (this: Daemon, conn: Socket): string {
  return workerAgentID(this, conn);
});
patchClass(() => Daemon, "workerDispatcher", function (this: Daemon, agentID: string): Dispatcher | null {
  return workerDispatcher(this, agentID);
});
patchClass(() => Daemon, "toolAllowedOnConn", function (this: Daemon, conn: Socket, tool: string, token: string): boolean {
  return toolAllowedOnConn(this, conn, tool, token);
});
patchClass(() => Daemon, "workerVerbAllowed", function (this: Daemon, conn: Socket, token: string): boolean {
  return workerVerbAllowed(this, conn, token);
});
patchClass(() => Daemon, "sweepWorkerPids", function (this: Daemon,): Promise<string[] | null> {
  return sweepWorkerPids(this);
});
patchClass(() => Daemon, "requeueOrphanClaims", function (this: Daemon, orphanIDs: string[] | null): Promise<void> {
  return requeueOrphanClaims(this, orphanIDs);
});
patchClass(() => Daemon, "handleAgentWorkerRegister", function (this: Daemon,
  conn: Socket,
  enc: MsgEncoder,
  r: protocol.AgentWorkerRegisterReq,
): Promise<void> {
  return handleAgentWorkerRegister(this, conn, enc, r);
});
patchClass(() => Daemon, "handleWorkerEvent", function (this: Daemon,
  conn: Socket,
  enc: MsgEncoder,
  r: protocol.WorkerEventReq,
): void {
  handleWorkerEvent(this, conn, enc, r);
});
patchClass(() => Daemon, "handleWorkerResult", function (this: Daemon,
  conn: Socket,
  enc: MsgEncoder,
  r: protocol.WorkerResultReq,
): void {
  handleWorkerResult(this, conn, enc, r);
});
patchClass(() => Daemon, "handleWorkerToken", function (this: Daemon,
  conn: Socket,
  enc: MsgEncoder,
  r: protocol.WorkerTokenReq,
): void {
  handleWorkerToken(this, conn, enc, r);
});
patchClass(() => Daemon, "handleWorkerTokenValidate", function (this: Daemon,
  enc: MsgEncoder,
  r: protocol.WorkerTokenValidateReq,
): void {
  handleWorkerTokenValidate(this, enc, r);
});
patchClass(() => Daemon, "handleWorkerAsk", function (this: Daemon, conn: Socket, enc: MsgEncoder, r: protocol.WorkerAskReq): void {
  handleWorkerAsk(this, conn, enc, r);
});
patchClass(() => Daemon, "handleIndexTurn", function (this: Daemon,
  conn: Socket,
  enc: MsgEncoder,
  r: protocol.IndexTurnReq,
): Promise<void> {
  return handleIndexTurn(this, conn, enc, r);
});
patchClass(() => Daemon, "handleSupervisorEvent", function (this: Daemon,
  enc: MsgEncoder,
  r: protocol.SupervisorEventReq,
): Promise<void> {
  return handleSupervisorEvent(this, enc, r);
});
