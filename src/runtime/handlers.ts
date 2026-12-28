// Port of internal/runtime/handlers.go: the main message-dispatch handlers on
// *Daemon (status, context, goals, notifications, workflows, conversations,
// sessions, plugins, tool/plugin calls, processes, grants, …).
//
// The Go file hangs these methods on *Daemon; daemon.ts declares the interface
// and dispatch calls them as `this.handleStatus(enc)` / `handleStatus(this, enc)`.
// This file exports the handlers as standalone functions taking the daemon as
// first argument and installs them on Daemon.prototype at the bottom with
// Object.assign (the pattern daemon.ts documents for this file).
//
// Locking: every Go mutex critical section here is a synchronous block with no
// await inside, so direct Map access is atomic on the JS event loop (the same
// note daemon.ts and handlers_worker.ts make). d.sessions / d.names are Maps.
// Handlers that await (plugin manager, worker turns) are async; the Go
// originals are synchronous only because the Go store/manager are synchronous.

import { Buffer } from "node:buffer";
import type { Socket } from "node:net";

import * as protocol from "../protocol/index.js";
import { PlanModeOff, PlanModePlanOnly, PlanModeAlways } from "../agent/loop.js";
import { InterceptedDefs } from "../agent/intercepted.js";
import { ShippedDefs } from "../agent/register_shipped.js";
import { DefaultAgentID } from "../memory/agent_stores.js";
import type { SessionEvent } from "../memory/events.js";
import type { KVEntry } from "../memory/kv.js";
import type { Process } from "../memory/processes.js";
import { ProcessRunning, ProcessStopped } from "../memory/processes.js";
import { parseDurationMs } from "../config/index.js";
import { parse as parseCron } from "../cron/cron.js";
import type { SessionDeleteCounts } from "../memory/sessions.js";
import type { Store as MemoryStore } from "../memory/db.js";
import { Keys as selfModelKeys } from "../selfmodel/assembler.js";
import { ErrPluginDisabled } from "../plugin/manager.js";

import { Daemon, newUUID, type MsgEncoder, type RoleParams } from "./daemon.js";
import type { AgentWorker, StallConfig, turnResp } from "./agent_worker.js";
import { newAgentWorker } from "./agent_worker.js";
import { SQLCheckpointStore } from "./store.js";
import { errMsg } from "./handlers_operator.js";
import { ProcessStatus, ErrUnknownProcess, ByOperator } from "./process_control.js";
import { OrchestratorRole } from "./roles.js";
import { nameFromPrompt } from "./names.js";
import { llmCompleteToolName, workerAgentIDKey, llmChunkJournalKey, type llmChunkJournal } from "./llm_tool.js";
import { log } from "./log.js";
import { patchClassAssignMethods } from "../util/patch.js";

// Signatures for the methods this file installs on Daemon.prototype below, plus
// the two cross-file ones it calls (goal_session.ts's effectiveMaxRunning,
// session_delete.ts's deleteSession). Interface merging with daemon.ts's
// class/interface; identical duplicate members are fine.
declare module "./daemon.js" {
  interface Daemon {
    handleStatus(enc: MsgEncoder): Promise<void>;
    handleContext(signal: AbortSignal | undefined, enc: MsgEncoder, agentID: string): Promise<void>;
    handleListGoals(enc: MsgEncoder): void;
    handleListNotifications(enc: MsgEncoder, all: boolean): void;
    handleListWorkflows(enc: MsgEncoder): void;
    newConversation(interactive: boolean, role: string): string;
    newConversationFromAgent(interactive: boolean, role: string, agentID: string): Promise<string>;
    handleHumanAnswer(enc: MsgEncoder, req: protocol.HumanAnswerReq): void;
    attach(agentID: string): Error | null;
    makeAgentWorker(id: string, checkpointData: Uint8Array | null, interactive: boolean, role: string): Promise<AgentWorker>;
    makeAgentWorkerFromAgent(id: string, checkpointData: Uint8Array | null, interactive: boolean, role: string, agentID: string): Promise<AgentWorker>;
    knownRole(name: string): boolean;
    handleRolesList(enc: MsgEncoder): void;
    processRole(id: string): [RoleParams, boolean];
    buildWorker(id: string, checkpointData: Uint8Array | null, p: RoleParams): Promise<AgentWorker>;
    userTurn(signal: AbortSignal | undefined, enc: MsgEncoder, agentID: string, text: string, forceThink: boolean): Promise<void>;
    handleConfig(enc: MsgEncoder): void;
    handleSelfModel(enc: MsgEncoder): void;
    handleMemoryList(enc: MsgEncoder): void;
    handleMemoryGet(enc: MsgEncoder, key: string): void;
    handleSessionRename(enc: MsgEncoder, agentID: string, name: string): Promise<void>;
    saveName(id: string, name: string): Promise<Error | null>;
    loadName(id: string): string;
    handleSessionStop(enc: MsgEncoder, agentID: string, all: boolean): void;
    stopSession(id: string): Error | null;
    forgetSession(id: string): boolean;
    handleListTools(enc: MsgEncoder): Promise<void>;
    handlePluginCall(signal: AbortSignal | undefined, conn: Socket, enc: MsgEncoder, toolName: string, args: unknown): Promise<void>;
    handlePluginsList(enc: MsgEncoder): Promise<void>;
    pluginStatuses(): Promise<protocol.PluginStatus[]>;
    resolveID(query: string): string;
    setPlanMode(enc: MsgEncoder, agentID: string, mode: string): void;
    handleToolsList(enc: MsgEncoder): void;
    handleToolsReload(enc: MsgEncoder): void;
    handleSessionsList(enc: MsgEncoder): void;
    handleSessionDelete(enc: MsgEncoder, agentID: string): Promise<void>;
    handleProcessList(enc: MsgEncoder): Promise<void>;
    handleProcessShow(enc: MsgEncoder, id: string, limit: number): Promise<void>;
    handleToolDelete(enc: MsgEncoder, name: string): void;
    handleToolVersions(enc: MsgEncoder, name: string): void;
    handleToolRestore(enc: MsgEncoder, name: string, version: string): void;
    handleProcessControl(enc: MsgEncoder, id: string, action: string): Promise<void>;
    handleProcessSend(enc: MsgEncoder, id: string, text: string): Promise<void>;
    handleProcessUpdate(enc: MsgEncoder, id: string, patch: unknown): Promise<void>;
    handleToolCall(conn: Socket, enc: MsgEncoder, tool: string, args: unknown, liveState: boolean, token: string): Promise<void>;
    handleGrantsList(enc: MsgEncoder): Promise<void>;
    handleGrantsDecide(enc: MsgEncoder, r: protocol.GrantsDecideReq): Promise<void>;
    effectiveMaxRunning(): number;
    deleteSession(signal: AbortSignal | undefined, agentID: string): Promise<SessionDeleteCounts>;
  }
}

// conversationCreator persists a conversation row. queryBackend leaves it out,
// so a test backend need not implement it (same pattern as kvReader below).
export interface conversationCreator {
  conversationCreate(id: string): unknown;
}

// kvReader is the store's key-value read, which the self_model query needs and
// queryBackend leaves out: a test backend need not hold a key-value store.
export interface kvReader {
  kvGetString(key: string): string;
}

// kvStore is the store's key-value listing and read, which the memory queries
// need and queryBackend leaves out: a test backend need not hold one.
export interface kvStore {
  kvEntries(): KVEntry[] | null;
  get(key: string): [string, boolean];
}

// signalValues carries Go context values on the AbortSignal that plays
// context.Context (the mcp/requestid.ts WeakMap pattern). The key is the key
// class itself, mirroring Go's empty-struct key type.
const signalValues = new WeakMap<AbortSignal, Map<unknown, unknown>>();

/** signalWithValue is context.WithValue: returns a signal carrying value under key. */
export function signalWithValue(signal: AbortSignal | undefined, key: object, value: unknown): AbortSignal {
  const s = signal ?? new AbortController().signal;
  let m = signalValues.get(s);
  if (m === undefined) {
    m = new Map();
    signalValues.set(s, m);
  }
  m.set(key, value);
  return s;
}

/** signalValue is ctx.Value(key): the value carried on the signal, or undefined. */
export function signalValue<T>(signal: AbortSignal | undefined, key: object): T | undefined {
  if (signal === undefined) {
    return undefined;
  }
  return signalValues.get(signal)?.get(key) as T | undefined;
}

// goDurationSeconds is time.Since(start).Truncate(time.Second).String(): Go's
// Duration formatting for whole seconds ("0s", "3s", "5m0s", "1h0m0s").
function goDurationSeconds(ms: number): string {
  let s = Math.floor(ms / 1000);
  if (s < 0) {
    s = 0;
  }
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  s -= m * 60;
  if (h > 0) {
    return `${h}h${m}m${s}s`;
  }
  if (m > 0) {
    return `${m}m${s}s`;
  }
  return `${s}s`;
}

// runeCount is utf8.RuneCountInString.
function runeCount(s: string): number {
  return [...s].length;
}

// hasControlChar is strings.IndexFunc(name, unicode.IsControl) >= 0 (Cc category).
function hasControlChar(s: string): boolean {
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) {
      return true;
    }
  }
  return false;
}

// formatRFC3339 renders a Date like Go's t.UTC().Format(time.RFC3339) (second precision).
function formatRFC3339(d: Date): string {
  return d.toISOString().slice(0, 19) + "Z";
}

// bufferedDrop is a channel with Go's `select { case ch <- v: default: }` offer
// semantics: when full, the value is dropped rather than blocking the sender
// (userTurn's progress fan-out).
class bufferedDrop<T> {
  private fifo: T[] = [];
  private waiters: Array<(v: IteratorResult<T>) => void> = [];
  constructor(private cap: number) {}
  offer(v: T): void {
    const w = this.waiters.shift();
    if (w !== undefined) {
      w({ value: v, done: false });
      return;
    }
    if (this.fifo.length < this.cap) {
      this.fifo.push(v);
    }
    // else: dropped, like Go's default branch
  }
  recv(): Promise<IteratorResult<T>> {
    if (this.fifo.length > 0) {
      return Promise.resolve({ value: this.fifo.shift()!, done: false });
    }
    return new Promise((resolve) => this.waiters.push(resolve));
  }
  tryRecv(): T | null {
    return this.fifo.length > 0 ? this.fifo.shift()! : null;
  }
}

// handleStatus responds with daemon uptime, active agents, and loaded plugins.
export async function handleStatus(d: Daemon, enc: MsgEncoder): Promise<void> {
  const agents: protocol.AgentInfo[] = [];
  for (const [id, w] of Object.entries(d.sessions)) {
    agents.push({ id, name: d.names[id], role: w.role(), plan_mode: w.planMode() });
  }

  const plugins: string[] = [];
  if (d.mgr != null) {
    plugins.push(...(await d.mgr.listRunning()));
  }

  let subAgents: protocol.SubAgentInfo[] | undefined;
  if (d.listSubAgents != null) {
    subAgents = d.listSubAgents();
  }

  let queue: protocol.QueueStat | undefined;
  if (d.queueDepth != null) {
    const qd = await d.queueDepth();
    queue = { pending: qd.pending, inflight: qd.inflight, max_concurrent: qd.maxConcurrent };
  }

  const info: protocol.StatusInfo = {
    agents,
    sub_agents: subAgents,
    plugins,
    uptime: goDurationSeconds(Date.now() - d.startedAt.getTime()),
    llm_queue: queue,
    // The cap the runner applies: [processes] max_running or its default.
    max_running: d.effectiveMaxRunning(),
    provider: d.llmProvider,
    model: d.llmModel,
    instance_name: d.instanceName(),
  };
  enc.encode(protocol.newTextMsg(protocol.TypeStatus, JSON.stringify(info)));
}

// handleContext returns a JSON-encoded breakdown of a session's currently
// assembled context (docs/wire-protocol). It performs no LLM call — the worker
// snapshots the same deterministic assembly it runs before each turn. An idle
// but known conversation is revived from its checkpoint first, mirroring
// userTurn.
export async function handleContext(d: Daemon, signal: AbortSignal | undefined, enc: MsgEncoder, agentID: string): Promise<void> {
  const resolved = d.resolveID(agentID);
  let r = d.sessions[resolved];
  if (r === undefined) {
    const aerr = d.attach(resolved);
    if (aerr !== null) {
      enc.encode(protocol.newErrorMsg(`conversation ${agentID} not found`));
      return;
    }
    r = d.sessions[resolved];
  }
  if (r == null) {
    enc.encode(protocol.newErrorMsg(`conversation ${agentID} not found`));
    return;
  }
  let rep;
  try {
    rep = await r.inspectContext(signal);
  } catch (err) {
    enc.encode(protocol.newErrorMsg("inspect context: " + errMsg(err)));
    return;
  }
  enc.encode(protocol.newTextMsg(protocol.TypeContext, JSON.stringify(rep)));
}

// handleListGoals returns a JSON-encoded goal list.
export function handleListGoals(d: Daemon, enc: MsgEncoder): void {
  if (d.store == null) {
    enc.encode(protocol.newTextMsg(protocol.TypeListGoals, `[]`));
    return;
  }
  let goals: unknown;
  try {
    goals = d.store.goalList();
  } catch (err) {
    enc.encode(protocol.newErrorMsg(errMsg(err)));
    return;
  }
  enc.encode(protocol.newTextMsg(protocol.TypeListGoals, JSON.stringify({ goals })));
}

// handleListNotifications returns the human-facing notification feed as JSON.
// By default it returns unseen entries and marks them seen (an inbox that
// drains as it is read); flag "--all" returns the full history and marks
// nothing.
export function handleListNotifications(d: Daemon, enc: MsgEncoder, all: boolean): void {
  if (d.store == null) {
    enc.encode(protocol.newTextMsg(protocol.TypeListNotifications, `{"notifications":[]}`));
    return;
  }
  let ns: Array<{ id: string }>;
  try {
    ns = d.store.userNotificationList(!all) ?? [];
  } catch (err) {
    enc.encode(protocol.newErrorMsg(errMsg(err)));
    return;
  }
  if (!all) {
    for (const n of ns) {
      try {
        d.store.userNotificationMarkSeen(n.id);
      } catch (merr) {
        log.warn("mark notification seen", "id", n.id, "err", merr);
      }
    }
  }
  enc.encode(protocol.newTextMsg(protocol.TypeListNotifications, JSON.stringify({ notifications: ns })));
}

// handleListWorkflows returns a JSON-encoded workflow list.
export function handleListWorkflows(d: Daemon, enc: MsgEncoder): void {
  if (d.store == null) {
    enc.encode(protocol.newTextMsg(protocol.TypeListWorkflows, `[]`));
    return;
  }
  let workflows: unknown;
  try {
    workflows = d.store.workflowList("");
  } catch (err) {
    enc.encode(protocol.newErrorMsg(errMsg(err)));
    return;
  }
  enc.encode(protocol.newTextMsg(protocol.TypeListWorkflows, JSON.stringify({ workflows })));
}

// newConversation creates a conversation. role names the agent it runs as
// (adr/orchestrator-board.md §2.5); empty is the default, orchestrator, and an
// unknown role is refused rather than silently defaulted. Throws on error.
export async function newConversation(d: Daemon, interactive: boolean, role: string): Promise<string> {
  return newConversationCore(d, interactive, role, "");
}

// newConversationFromAgent is newConversation with the stored agent the
// conversation is run from (adr/agents-concept.md A5/Q12): agentID is '' for a
// directly created conversation. The agent's role names the conversation's
// role, and the agent link is persisted so a restart rebuilds the session from
// the same bundle.
export async function newConversationFromAgent(d: Daemon, interactive: boolean, role: string, agentID: string): Promise<string> {
  return newConversationCore(d, interactive, role, agentID);
}

// newConversationCore is the shared body; synchronous like the Go original
// (the store and HITL calls it makes are synchronous).
async function newConversationCore(d: Daemon, interactive: boolean, role: string, agentID: string): Promise<string> {
  if (role !== "" && role !== OrchestratorRole && !d.knownRole(role)) {
    throw new Error(`unknown role ${JSON.stringify(role)} (roles_list shows the registry)`);
  }
  const id = newUUID();
  if (interactive && d.hitl != null) {
    try {
      d.hitl.markInteractive(id);
    } catch (err) {
      log.warn("mark interactive failed", "id", id, "err", err);
    }
  }
  // Persist the session index BEFORE building the worker when the
  // conversation runs from a stored agent, and open the agent's store: the
  // loop binds its memory store from the session index at build time
  // (builder.agentMemory → router.storeFor), so an index written afterwards
  // — or an agent store still closed — leaves the first build on the
  // registry store, and the session's writes (skills, memory, journal) would
  // land in nine.db instead of the agent's database (adr/agent-db-consolidation
  // §3). With the per-agent layout (adr/agents-concept.md A4) the index also
  // decides which agent db the conversation row lands in.
  if (d.store != null && agentID !== "") {
    const si = d.store as { sessionIndexSet?: (id: string, agentID: string, status: string) => unknown };
    if (typeof si.sessionIndexSet === "function") {
      try {
        si.sessionIndexSet(id, agentID, "");
      } catch (err) {
        log.warn("persist session index failed", "id", id, "err", err);
      }
    }
    const router = d.store as unknown as { openAgentStore?: (id: string) => Promise<unknown> };
    if (typeof router.openAgentStore === "function") {
      try {
        await router.openAgentStore(agentID);
      } catch (err) {
        log.warn("open agent store failed", "id", id, "agent", agentID, "err", err);
      }
    }
  }
  const r = await makeAgentWorkerFromAgent(d, id, null, interactive, role, agentID);
  d.sessions[id] = r;
  // Persist the row now: the session list reads the durable store, so without
  // this a fresh conversation is invisible until its first checkpoint — and
  // gone entirely after a daemon restart. The session index is written first:
  // with the per-agent layout (adr/agents-concept.md A4) it decides which
  // agent db the conversation row lands in.
  if (d.store != null) {
    const si = d.store as { sessionIndexSet?: (id: string, agentID: string, status: string) => unknown };
    if (typeof si.sessionIndexSet === "function") {
      let mapAgent = agentID;
      if (mapAgent === "") {
        mapAgent = DefaultAgentID;
      }
      try {
        si.sessionIndexSet(id, mapAgent, "");
      } catch (err) {
        log.warn("persist session index failed", "id", id, "err", err);
      }
    }
    const cc = d.store as Partial<conversationCreator>;
    if (typeof cc.conversationCreate === "function") {
      try {
        cc.conversationCreate(id);
      } catch (err) {
        log.warn("persist new conversation failed", "id", id, "err", err);
      }
    }
    if (agentID !== "") {
      const cs = d.store as { conversationSetAgent?: (id: string, agentID: string) => unknown };
      if (typeof cs.conversationSetAgent === "function") {
        try {
          cs.conversationSetAgent(id, agentID);
        } catch (err) {
          log.warn("persist conversation agent failed", "id", id, "agent", agentID, "err", err);
        }
      }
    }
  }
  // Journal the creation so live subscribers (the web roster) refresh at once.
  if (d.sink != null) {
    const raw = { role, interactive };
    d.sink.append({ agent_id: id, turn: 0, span_id: "standing", type: "session_created", payload: raw });
  }
  log.info("conversation created", "id", id, "interactive", interactive);
  return id;
}

// handleHumanAnswer routes a human's answer to the blocked ask_human call for
// its RequestID. It is a top-level message, not a turn — it never starts a new
// agent loop (R-HITL.6).
export function handleHumanAnswer(d: Daemon, enc: MsgEncoder, req: protocol.HumanAnswerReq): void {
  if (d.hitl == null) {
    enc.encode(protocol.newErrorMsg("human-in-the-loop not available"));
    return;
  }
  if (!d.hitl.answer(req.requestID, req.answer)) {
    // "not found" lets a client tell a stale or mistyped id from a failure.
    enc.encode(
      protocol.newErrorMsg(
        `pending question ${req.requestID} not found: it was answered, timed out, or never asked`,
      ),
    );
    return;
  }
  enc.encode(protocol.newTextMsg(protocol.TypeHumanInputAnswer, "ok"));
}

// attach restores an existing conversation from its checkpoint if not already
// running. Returns an error if the conversation is not found.
export async function attach(d: Daemon, agentID: string): Promise<Error | null> {
  if (d.sessions[agentID] !== undefined) {
    log.debug("conversation already active", "id", agentID);
    return null;
  }

  if (d.ckpt == null) {
    return new Error(`conversation ${agentID} not found`);
  }
  let loaded: [Uint8Array | null, boolean];
  try {
    loaded = d.ckpt.load(agentID);
  } catch (err) {
    return new Error(`load checkpoint: ${errMsg(err)}`, { cause: err });
  }
  const [data, found] = loaded;
  if (!found) {
    return new Error(`conversation ${agentID} not found`);
  }

  // Go: d.isInteractive(agentID) — sync here via the HITL coordinator directly
  // (daemon.ts's isInteractive is the same call wrapped async).
  let interactive = false;
  if (d.hitl != null) {
    try {
      interactive = d.hitl.isInteractive(agentID);
    } catch (err) {
      log.warn("interactive lookup failed", "agent_id", agentID, "err", err);
    }
  }

  const r = await makeAgentWorker(d, agentID, data, interactive, "");

  const name = loadName(d, agentID);

  d.sessions[agentID] = r;
  if (name !== "") {
    d.names[agentID] = name;
  }
  log.info("conversation resumed from checkpoint", "id", agentID);
  return null;
}

// makeAgentWorker creates a AgentWorker for agentID, optionally restoring from
// checkpointData. interactive enables the loop's human-in-the-loop tools.
//
// A session a process drives takes its role from the process that owns it
// (adr/process-sessions.md), so attaching to a goal session or resuming one
// rebuilds the pursue role it runs under; any other session is a conversation,
// under the orchestrator role.
export async function makeAgentWorker(d: Daemon, id: string, checkpointData: Uint8Array | null, interactive: boolean, role: string): Promise<AgentWorker> {
  return makeAgentWorkerFromAgent(d, id, checkpointData, interactive, role, "");
}

// makeAgentWorkerFromAgent is makeAgentWorker with the stored agent the session
// runs from, '' for none (adr/agents-concept.md A5).
export async function makeAgentWorkerFromAgent(d: Daemon, id: string, checkpointData: Uint8Array | null, interactive: boolean, role: string, agentID: string): Promise<AgentWorker> {
  const [p, ok] = processRole(d, id);
  if (ok) {
    return buildWorker(d, id, checkpointData, p);
  }
  if (role === "") {
    role = OrchestratorRole;
  }
  return buildWorker(d, id, checkpointData, { role, interactive, agentID });
}

// knownRole reports whether name is in the role registry.
export function knownRole(d: Daemon, name: string): boolean {
  if (d.agent == null) {
    return false;
  }
  for (const r of d.agent.roles() ?? []) {
    if (r.name === name) {
      return true;
    }
  }
  return false;
}

// handleRolesList returns the role registry as JSON (adr/orchestrator-board.md
// §2.2.1: the UI's agent picker and run_agent's enum both draw on this).
export function handleRolesList(d: Daemon, enc: MsgEncoder): void {
  if (d.agent == null) {
    enc.encode(protocol.newErrorMsg("roles are not enabled here"));
    return;
  }
  // agent.RoleInfo and protocol.RoleInfo share the same wire shape.
  const out: protocol.RoleInfo[] = [...(d.agent.roles() ?? [])];
  enc.encode(protocol.newTextMsg(protocol.TypeRolesList, JSON.stringify(out)));
}

// processRole returns the role parameters of the process owning session id,
// if one does.
export function processRole(d: Daemon, id: string): [RoleParams, boolean] {
  if (d.procs == null) {
    return [{}, false];
  }
  let procs: Process[] | null;
  try {
    procs = d.procs.processesOfSession(id);
  } catch (err) {
    log.warn("look up the process owning a session", "id", id, "err", err);
    return [{}, false];
  }
  for (const p of procs ?? []) {
    if (p.owner) {
      return [processRoleParams(p), true];
    }
  }
  return [{}, false];
}

// processRoleParams is what a session driven by p runs under: p's role, goal
// ownership when p is bound to a goal, and p's delegation opt-in. It is a
// process session, so it holds no process tools.
export function processRoleParams(p: Process): RoleParams {
  return { role: p.role ?? "", ownsGoal: (p.goal_id ?? "") !== "", delegates: p.delegates === true, process: true };
}

// buildWorker creates a worker for id from explicit role parameters, restoring
// checkpointData when given.
export async function buildWorker(d: Daemon, id: string, checkpointData: Uint8Array | null, p: RoleParams): Promise<AgentWorker> {
  const session = await d.agent.newSession(id, p);
  const loop = session.loop;
  if (checkpointData != null) {
    loop.loadState(checkpointData);
  }

  let saveFn: ((id: string, data: Uint8Array) => unknown) | null = null;
  if (d.ckpt != null) {
    const ckpt = d.ckpt;
    saveFn = (id, data) => ckpt.save(id, data);
  }

  const stall: StallConfig = { ...session.stall };
  // A session bound to a goal pauses that goal when it stalls, as the pursue
  // routine did: five turns that call no tool is a pursuit going nowhere.
  if (p.ownsGoal === true && d.procs != null && stall.limit > 0) {
    const next = stall.onStall;
    const procs = d.procs;
    stall.onStall = (agentID: string) => {
      try {
        procs.goalUpdateStatus(agentID, "paused");
      } catch (err) {
        log.warn("pause a stalled session's goal", "goal_id", agentID, "err", err);
      }
      if (next != null) {
        next(agentID);
      }
    };
  }
  const r = newAgentWorker(id, loop, saveFn, session.notifications, stall, d.sink);
  r.workspaceRoot = d.workspaceRoot;
  r.onComplete = session.onComplete;
  if (d.store != null) {
    const store = d.store;
    const agentID = id;
    r.setDrainQueued(() => store.drainQueuedMessage(agentID));
  }
  return r;
}

// userTurn routes a user message to the AgentWorker for agentID, streaming any
// progress events to enc before sending the final response and done messages.
export async function userTurn(d: Daemon, signal: AbortSignal | undefined, enc: MsgEncoder, agentID: string, text: string, forceThink: boolean): Promise<void> {
  let r = d.sessions[agentID];
  let existing = d.names[agentID];
  if (r === undefined) {
    // A turn addressed to a known-but-idle conversation (e.g. after a daemon
    // restart) revives it from its checkpoint rather than erroring — attach
    // loads the checkpoint and registers the worker. It errors only when no
    // such conversation exists.
    const aerr = d.attach(agentID);
    if (aerr !== null) {
      enc.encode(protocol.newAgentErrorMsg(agentID, `conversation ${agentID} not found; use new_conversation first`));
      return;
    }
    r = d.sessions[agentID];
    existing = d.names[agentID];
  }
  if (r === undefined) {
    // attach registered it above; this is only reachable if the checkpoint
    // vanished between the two reads.
    enc.encode(protocol.newAgentErrorMsg(agentID, `conversation ${agentID} not found; use new_conversation first`));
    return;
  }

  if (existing == null || existing === "") {
    const name = nameFromPrompt(text);
    if (name !== "") {
      d.names[agentID] = name;
      const serr = await saveName(d, agentID, name);
      if (serr != null) {
        log.warn("save the conversation's name", "id", agentID, "err", serr);
      }
      enc.encode(protocol.newSetNameMsg(agentID, name));
    }
  }

  // If the worker is mid-turn, queue the message rather than blocking until
  // the turn completes. The model is notified of queued messages via the
  // context builder and can consume them with queued_messages_get (docs/queued-messages.md).
  if (r.isBusy()) {
    if (d.store == null) {
      enc.encode(protocol.newAgentErrorMsg(agentID, "session is busy and queued messages are not available"));
      return;
    }
    try {
      await d.store.queueMessage(agentID, text);
    } catch (err) {
      enc.encode(protocol.newAgentErrorMsg(agentID, `failed to queue message: ${errMsg(err)}`));
      return;
    }
    log.info("message queued", "agent_id", agentID);
    const queued = protocol.newNoticeMsg(agentID, "Your message has been queued and will be available to the agent on its next turn.");
    queued.status = protocol.StatusQueued;
    enc.encode(queued);
    return;
  }

  const progressCh = new bufferedDrop<protocol.Msg>(256);
  r.setProgress((msg: protocol.Msg) => progressCh.offer(msg));
  try {
    const [respCh, terr] = r.turnAsync(signal, text, forceThink) as [ChannelLike<turnResp>, Error | null];
    if (terr != null) {
      enc.encode(protocol.newAgentErrorMsg(agentID, terr.message));
      return;
    }

    let progressPending = progressCh.recv();
    let respPending = respCh.recv();
    for (;;) {
      const winner = await Promise.race([
        progressPending.then((v) => ({ kind: "p" as const, v })),
        respPending.then((v) => ({ kind: "r" as const, v })),
      ]);
      if (winner.kind === "p") {
        if (!winner.v.done) {
          enc.encode(winner.v.value);
        }
        progressPending = progressCh.recv();
        continue;
      }
      const res = winner.v;
      // Drain any progress events that arrived before the response.
      for (;;) {
        const evt = progressCh.tryRecv();
        if (evt === null) {
          break;
        }
        enc.encode(evt);
      }
      if (res.done) {
        return;
      }
      if (res.value.err != null) {
        const failed = protocol.newAgentErrorMsg(agentID, res.value.err.message);
        failed.status = protocol.StatusTurnFailed;
        enc.encode(failed);
      } else {
        enc.encode(protocol.newResponseMsg(agentID, res.value.text));
        enc.encode(protocol.newDoneMsg(agentID));
      }
      return;
    }
  } finally {
    r.setProgress(null);
  }
}

// ChannelLike is the receive half of the channel userTurn selects on (the
// util Channel recv shape); turnAsync hands back a Channel<turnResp>.
interface ChannelLike<T> {
  recv(): Promise<IteratorResult<T>>;
}

// handleConfig returns the configuration the daemon runs with, credentials
// hidden.
export function handleConfig(d: Daemon, enc: MsgEncoder): void {
  if (d.configView === "") {
    enc.encode(protocol.newErrorMsg("this daemon was given no configuration to show"));
    return;
  }
  enc.encode(protocol.newTextMsg(protocol.TypeConfig, d.configView));
}

// handleSelfModel returns the self-model as every turn's block carries it:
// each self/ key the block reads that holds something, in its order. It only
// reads; the self-model is the agent's own, changed by its turns.
export function handleSelfModel(d: Daemon, enc: MsgEncoder): void {
  const kv = d.store as Partial<kvReader> | null;
  if (kv == null || typeof kv.kvGetString !== "function") {
    enc.encode(protocol.newErrorMsg("self-model not available"));
    return;
  }
  const out: protocol.SelfModelEntry[] = [];
  for (const key of selfModelKeys) {
    const v = kv.kvGetString(key);
    if (v !== "") {
      out.push({ key, value: v });
    }
  }
  enc.encode(protocol.newTextMsg(protocol.TypeSelfModel, JSON.stringify(out)));
}

// handleMemoryList lists the key-value memory's keys for the operator, as the
// agent's memory_list sees them, with each one's size. It only reads.
export function handleMemoryList(d: Daemon, enc: MsgEncoder): void {
  const kv = d.store as Partial<kvStore> | null;
  if (kv == null || typeof kv.kvEntries !== "function" || typeof kv.get !== "function") {
    enc.encode(protocol.newErrorMsg("memory not available"));
    return;
  }
  let entries: KVEntry[] | null;
  try {
    entries = kv.kvEntries();
  } catch (err) {
    enc.encode(protocol.newErrorMsg(`list memory: ${errMsg(err)}`));
    return;
  }
  const out: protocol.MemoryEntry[] = (entries ?? []).map((e) => ({ key: e.key, bytes: e.bytes, updated_at: e.updatedAt }));
  enc.encode(protocol.newTextMsg(protocol.TypeMemoryList, JSON.stringify(out)));
}

// handleMemoryGet reads one key of the key-value memory for the operator.
export function handleMemoryGet(d: Daemon, enc: MsgEncoder, key: string): void {
  const kv = d.store as Partial<kvStore> | null;
  if (kv == null || typeof kv.kvEntries !== "function" || typeof kv.get !== "function") {
    enc.encode(protocol.newErrorMsg("memory not available"));
    return;
  }
  let v: string, found: boolean;
  try {
    [v, found] = kv.get(key);
  } catch (err) {
    enc.encode(protocol.newErrorMsg(`read memory: ${errMsg(err)}`));
    return;
  }
  if (!found) {
    enc.encode(protocol.newErrorMsg(`memory key ${key} not found`));
    return;
  }
  const data = JSON.stringify({ key, value: v } satisfies protocol.MemoryValue);
  enc.encode(protocol.newTextMsg(protocol.TypeMemoryGet, data));
}

// handleSessionRename gives a conversation the operator's display name. It
// replaces the name inferred from the first message, and since a conversation
// is named only while it has none, no later turn renames it back.
export async function handleSessionRename(d: Daemon, enc: MsgEncoder, agentID: string, name: string): Promise<void> {
  name = name.trim();
  if (name === "") {
    enc.encode(protocol.newErrorMsg("a conversation's name may not be empty"));
    return;
  }
  if (runeCount(name) > protocol.MaxConversationName) {
    enc.encode(protocol.newErrorMsg(`a conversation's name is at most ${protocol.MaxConversationName} characters`));
    return;
  }
  if (hasControlChar(name)) {
    enc.encode(protocol.newErrorMsg("a conversation's name is one line, with no control characters"));
    return;
  }

  const resolved = d.resolveID(agentID);
  const running = d.sessions[resolved] !== undefined;
  if (!running) {
    let found = false;
    if (d.ckpt != null) {
      try {
        found = d.ckpt.load(resolved)[1];
      } catch {
        found = false;
      }
    }
    if (!found) {
      enc.encode(protocol.newErrorMsg(`conversation ${agentID} not found`));
      return;
    }
  }
  const serr = await saveName(d, resolved, name);
  if (serr != null) {
    enc.encode(protocol.newErrorMsg(`save the name: ${errMsg(serr)}`));
    return;
  }
  d.names[resolved] = name;
  enc.encode({ type: protocol.TypeSessionRename, agent_id: resolved, name });
}

// saveName keeps a conversation's display name across restarts. The store
// keeps it in kv, where the session roster reads it: the conversations table
// holds only a JSON checkpoint and refuses a bare name. A store with no kv —
// the in-memory one tests use — takes it under the "name:" key instead.
export async function saveName(d: Daemon, id: string, name: string): Promise<Error | null> {
  try {
    if (d.ckpt instanceof SQLCheckpointStore) {
      await d.ckpt.nameSave(id, name);
      return null;
    }
    if (d.ckpt != null) {
      const r = d.ckpt.save("name:" + id, Buffer.from(name, "utf8"));
      return r instanceof Error ? r : null;
    }
    return null;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

// loadName is the name saveName kept, or "". Synchronous like the Go original:
// for the SQL checkpoint store the name lives in the store's kv, read
// synchronously (store.ts's nameLoad wrapper is async, but its body is the
// sync conversationNameLoad, so go through forStore to keep this sync).
export function loadName(d: Daemon, id: string): string {
  if (d.ckpt instanceof SQLCheckpointStore) {
    const s = d.ckpt as unknown as { forStore(id: string): MemoryStore };
    return s.forStore(id).conversationNameLoad(id);
  }
  if (d.ckpt != null) {
    try {
      const [b, found] = d.ckpt.load("name:" + id);
      if (found && b != null) {
        return Buffer.from(b).toString("utf8");
      }
    } catch {
      // fall through to ""
    }
  }
  return "";
}

// handleSessionStop terminates one session (or every session, when all is set):
// it stops the running worker, drops it from the active maps, and deletes its
// persisted state so it is neither revived on the next turn/attach nor resumed
// after a daemon restart. It is the operator's escape hatch for a misbehaving or
// accidentally-created session (e.g. one spawned by a mistyped command).
export function handleSessionStop(d: Daemon, enc: MsgEncoder, agentID: string, all: boolean): void {
  if (all) {
    const workers: AgentWorker[] = [];
    const ids: string[] = [];
    for (const [id, w] of Object.entries(d.sessions)) {
      workers.push(w);
      ids.push(id);
      delete d.names[id];
    }
    d.sessions = {};

    for (const w of workers) {
      w.stop();
    }
    for (const id of ids) {
      forgetSession(d, id);
    }
    enc.encode(protocol.newTextMsg(protocol.TypeSessionStop, `stopped ${ids.length} session(s)`));
    return;
  }

  const resolved = d.resolveID(agentID);
  const w = d.sessions[resolved];
  const running = w !== undefined;
  delete d.sessions[resolved];
  delete d.names[resolved];

  if (running) {
    w.stop();
  }
  // Delete persisted state even for an idle session (checkpoint only, no live
  // worker). existed reports whether any trace of the session was found, so a
  // stray id is reported as not-found rather than silently "stopped".
  const existed = forgetSession(d, resolved);
  if (!running && !existed) {
    enc.encode(protocol.newErrorMsg(`session ${agentID} not found`));
    return;
  }
  log.info("session stopped", "id", resolved);
  enc.encode(protocol.newTextMsg(protocol.TypeSessionStop, "stopped " + resolved));
}

// stopSession force-stops one session by id: its worker's in-flight turn is
// cancelled and its durable state removed, exactly as the operator's
// session_stop does (adr/orchestrator-board.md §2.4 — the agent_stop tool).
// It reports not-found as an error so a stray id is never silently "stopped".
// (Go's exported StopSession.)
export function stopSession(d: Daemon, id: string): Error | null {
  const resolved = d.resolveID(id);
  const w = d.sessions[resolved];
  const running = w !== undefined;
  if (running) {
    delete d.sessions[resolved];
    delete d.names[resolved];
  }
  if (!running) {
    let found = false;
    if (d.ckpt != null) {
      try {
        found = d.ckpt.load(resolved)[1];
      } catch {
        found = false;
      }
    }
    if (!found) {
      return new Error(`session ${id} not found`);
    }
  }
  if (running) {
    w.stop();
  }
  forgetSession(d, resolved);
  if (d.sink != null) {
    const raw = { by: "agent_stop" };
    d.sink.append({ agent_id: resolved, turn: 0, span_id: "standing", type: "session_stopped", payload: raw });
  }
  log.info("session stopped", "id", resolved, "by", "agent_stop");
  return null;
}

// forgetSession deletes a session's durable state: its checkpoint and, when a
// process store is configured, the processes driving it (stopped by the
// operator, so they do not recreate it). It reports whether any persisted trace of the session existed.
// Best-effort — persistence errors are logged, not returned.
export function forgetSession(d: Daemon, id: string): boolean {
  let existed = false;
  if (d.ckpt != null) {
    try {
      if (d.ckpt.load(id)[1]) {
        existed = true;
      }
    } catch {
      // fall through to the delete attempt
    }
    try {
      d.ckpt.delete(id);
    } catch (err) {
      log.warn("delete checkpoint failed", "id", id, "err", err);
    }
  }
  // A session processes drive would be recreated by their next turn: stop
  // them, as the operator — an operator's stop stays until an operator undoes
  // it.
  if (d.procs != null) {
    let procs: Process[] | null = null;
    try {
      procs = d.procs.processesOfSession(id);
    } catch (err) {
      log.warn("list the processes of a stopped session", "id", id, "err", err);
    }
    for (const p of procs ?? []) {
      existed = true;
      try {
        d.procs.processStop(p.id, ByOperator);
      } catch (err) {
        log.warn("stop a stopped session's process", "id", id, "process", p.id, "err", err);
      }
    }
    if ((procs ?? []).length > 0 && d.procWake != null) {
      d.procWake();
    }
  }
  return existed;
}

// handleListTools returns all tool definitions from core and all loaded plugins.
export async function handleListTools(d: Daemon, enc: MsgEncoder): Promise<void> {
  let tools: protocol.ToolSummary[] | null = null;
  if (d.mgr != null) {
    tools = [];
    const seen = new Set<string>();
    for (const def of InterceptedDefs) {
      tools.push({ plugin: "core", name: def.name, description: def.description, input_schema: def.input_schema });
      seen.add(def.name);
    }
    // The Go shipped tools (file, http, web, time) are core handlers too
    // (adr/modular_nine.md 9.10); advertise them so the roster is whole.
    for (const def of ShippedDefs()) {
      if (seen.has(def.name)) {
        continue;
      }
      tools.push({ plugin: "core", name: def.name, description: def.description, input_schema: def.input_schema });
      seen.add(def.name);
    }
    for (const p of await d.mgr.running()) {
      for (const t of p.tools) {
        tools.push({ plugin: p.name, name: t.name, description: t.description, input_schema: t.input_schema });
      }
    }
  }
  if (tools == null) {
    tools = [];
  }
  enc.encode(protocol.newTextMsg(protocol.TypeListTools, JSON.stringify(tools)));
}

// handlePluginCall routes a tool call directly to its handler: the core
// dispatcher for core-intercepted tools, otherwise the owning plugin.
//
// Core comes first because those tools are not backed by any subprocess — the
// memory/file/skill/doc handlers live in-process (spec/contracts/plugin.md
// R-PLUG.5) — yet list_tools advertises them under the `core` plugin, so a
// plugin-only lookup would report a tool the client can see as unknown. It also
// cannot collide with a plugin tool: the builder registers both onto one
// dispatcher per loop, so a duplicate name is already a name clash there.
//
// Sandboxed tools are resolved against the host itself rather than through a
// dispatcher, because the host is the live authority: `nine tools reload` swaps
// its registry, and a dispatcher built once at assembly would keep answering
// from the tool set that existed at boot. Agent loops have no such problem —
// they are rebuilt per turn, which is exactly the next-turn visibility R-TVM.11
// specifies — but this surface is built once and must not go stale.
export async function handlePluginCall(d: Daemon, signal: AbortSignal | undefined, conn: Socket, enc: MsgEncoder, toolName: string, args: unknown): Promise<void> {
  if (!d.toolAllowedOnConn(conn, toolName, "")) {
    enc.encode(protocol.newErrorMsg("llm_complete is only available to a registered agent-worker connection"));
    return;
  }
  // A registered agent-worker's calls run through its per-child dispatcher
  // (role-scoped, gated, bound to the child's agent id); a tool outside that
  // dispatcher is refused — there is no fallthrough to the operator surface,
  // so the daemon stays the enforcement point (adr/agent-processes.md review
  // finding 2). llm_complete is the exception and stays on core.
  const agentID: string = d.workerAgentID(conn);
  if (agentID !== "" && toolName !== llmCompleteToolName) {
    const disp = d.workerDispatcher(agentID);
    if (disp == null || !disp.has(toolName)) {
      enc.encode(protocol.newErrorMsg(`tool ${JSON.stringify(toolName)} is outside this agent-worker's role scope`));
      return;
    }
    try {
      const result = await disp.dispatch(signal, toolName, args);
      enc.encode(protocol.newTextMsg(protocol.TypePluginCall, result.output));
    } catch (err) {
      enc.encode(protocol.newErrorMsg(errMsg(err)));
    }
    return;
  }
  if (d.core != null && d.core.has(toolName)) {
    try {
      const result = await d.core.dispatch(signal, toolName, args);
      enc.encode(protocol.newTextMsg(protocol.TypePluginCall, result.output));
    } catch (err) {
      enc.encode(protocol.newErrorMsg(errMsg(err)));
    }
    return;
  }
  if (d.mgr == null) {
    enc.encode(protocol.newErrorMsg("plugin caller not available"));
    return;
  }
  for (const p of await d.mgr.running()) {
    for (const t of p.tools) {
      if (t.name === toolName) {
        try {
          const result = await d.mgr.call(signal, p, toolName, args);
          enc.encode(protocol.newTextMsg(protocol.TypePluginCall, result.output));
        } catch (err) {
          enc.encode(protocol.newErrorMsg(errMsg(err)));
        }
        return;
      }
    }
  }
  enc.encode(protocol.newErrorMsg(`unknown tool: ${toolName}`));
}

// handlePluginsList returns the plugin roster: built-in and user plugins that are
// running, plus user plugins that were skipped at load with the reason.
export async function handlePluginsList(d: Daemon, enc: MsgEncoder): Promise<void> {
  enc.encode(protocol.newTextMsg(protocol.TypePluginsList, JSON.stringify(await pluginStatuses(d))));
}

// pluginStatuses assembles the plugin roster from the manager: every running
// plugin (built-in or MCP server) with its tools, plus the built-ins config
// switched off.
export async function pluginStatuses(d: Daemon): Promise<protocol.PluginStatus[]> {
  const out: protocol.PluginStatus[] = [];
  if (d.mgr == null) {
    return out;
  }
  for (const p of await d.mgr.running()) {
    const names = p.tools.map((t) => t.name);
    out.push({ name: p.name, source: "builtin", loaded: true, tools: names });
  }
  // Default plugins the operator switched off. They are not in Running(),
  // so without this they would simply be absent — and an operator debugging a
  // missing tool would have nothing to read.
  for (const name of await d.mgr.disabledSkipped()) {
    out.push({
      name, source: "builtin", loaded: false,
      error: ErrPluginDisabled.message, disabled: true,
    });
  }
  return out;
}

// resolveID maps a friendly name or UUID prefix to a full agent ID.
// Returns query unchanged if no match is found.
export function resolveID(d: Daemon, query: string): string {
  for (const [id, name] of Object.entries(d.names)) {
    if (name === query) {
      return id;
    }
  }
  for (const id of Object.keys(d.sessions)) {
    if (id.startsWith(query)) {
      return id;
    }
  }
  return query;
}

// setPlanMode changes agentID's reasoning mode live (the set_plan_mode command),
// with no daemon restart. Rejects unknown modes.
export function setPlanMode(d: Daemon, enc: MsgEncoder, agentID: string, mode: string): void {
  switch (mode) {
    case PlanModeOff:
    case PlanModePlanOnly:
    case PlanModeAlways:
      break;
    default:
      enc.encode(protocol.newErrorMsg(`invalid plan mode ${JSON.stringify(mode)} (want off | plan-only | always)`));
      return;
  }
  const w = d.sessions[agentID];
  if (w === undefined) {
    enc.encode(protocol.newAgentErrorMsg(agentID, "conversation not found"));
    return;
  }
  w.setPlanMode(mode);
  enc.encode(protocol.newTextMsg(protocol.TypeSetPlanMode, "plan mode: " + mode));
}

// handleToolsList answers with an empty roster: the sandboxed tier is gone
// (adr/modular_nine.md §9.10). The wire message stays so older clients get an
// answer rather than a dropped connection.
export function handleToolsList(d: Daemon, enc: MsgEncoder): void {
  enc.encode(protocol.newTextMsg(protocol.TypeToolsList, JSON.stringify([] as protocol.SandboxedToolStatus[])));
}

// handleToolsReload: nothing to re-scan; the sandboxed tier is gone.
export function handleToolsReload(d: Daemon, enc: MsgEncoder): void {
  enc.encode(protocol.newErrorMsg("the sandboxed-tool tier is removed (adr/modular_nine.md §9.10); developer tools are MCP user plugins now ([plugins].user_dir)"));
}

// handleSessionsList returns the session roster: every conversation with its
// age, journal size, and whether the retention reaper may take it.
//
// Attached is filled from the daemon's live map rather than the store, because
// "running right now" is not something the database knows.
export function handleSessionsList(d: Daemon, enc: MsgEncoder): void {
  if (d.store == null) {
    enc.encode(protocol.newErrorMsg("sessions require a configured store"));
    return;
  }
  let sessions;
  try {
    sessions = d.store.sessionList() ?? [];
  } catch (err) {
    enc.encode(protocol.newErrorMsg(errMsg(err)));
    return;
  }

  const live = new Set(Object.keys(d.sessions));
  const names = d.names;

  const out: protocol.SessionInfo[] = [];
  for (const s of sessions) {
    let name = s.name ?? "";
    if (name === "") {
      name = names[s.id] ?? "";
    }
    out.push({
      id: s.id,
      name,
      status: s.status,
      age_seconds: s.age_seconds,
      events: s.events,
      protected: s.protected,
      attached: live.has(s.id),
    });
  }
  let payload: string;
  try {
    payload = JSON.stringify(out);
  } catch (err) {
    enc.encode(protocol.newErrorMsg(errMsg(err)));
    return;
  }
  enc.encode(protocol.newTextMsg(protocol.TypeSessionsList, payload));
}

// handleSessionDelete erases a session and reports what it removed.
//
// The reply names the counts rather than saying "deleted": this is the one
// operation in Nine that destroys history, and an operator who has just run it
// should be told what went, not reassured.
export async function handleSessionDelete(d: Daemon, enc: MsgEncoder, agentID: string): Promise<void> {
  // Resolved before the delete, not after: resolveID prefix-matches against the
  // live session map, and by the time deleteSession returns the entry is gone —
  // so resolving afterwards would echo back the operator's prefix instead of
  // the session it actually removed.
  const resolved = d.resolveID(agentID);

  let counts: SessionDeleteCounts;
  try {
    counts = await d.deleteSession(undefined, resolved);
  } catch (err) {
    enc.encode(protocol.newErrorMsg(errMsg(err)));
    return;
  }
  const msg = `deleted ${resolved} — ${counts.total()} rows: ${counts.events} journal events, ${counts.notifications + counts.user_notifications} notifications, ${counts.tool_state} tool-state keys, ${counts.jobs} jobs`;
  enc.encode(protocol.newTextMsg(protocol.TypeSessionDelete, msg));
}

// handleProcessList returns the process roster.
export async function handleProcessList(d: Daemon, enc: MsgEncoder): Promise<void> {
  if (d.standing == null) {
    enc.encode(protocol.newTextMsg(protocol.TypeProcessList, "[]"));
    return;
  }
  let status;
  try {
    status = (await d.standing.processes()) ?? [];
  } catch (err) {
    enc.encode(protocol.newErrorMsg(errMsg(err)));
    return;
  }
  const out = status.map(processInfoOf);
  let payload: string;
  try {
    payload = JSON.stringify(out);
  } catch (err) {
    enc.encode(protocol.newErrorMsg(errMsg(err)));
    return;
  }
  enc.encode(protocol.newTextMsg(protocol.TypeProcessList, payload));
}

// handleProcessShow returns one process with its recent activity.
export async function handleProcessShow(d: Daemon, enc: MsgEncoder, id: string, limit: number): Promise<void> {
  if (d.standing == null) {
    enc.encode(protocol.newErrorMsg("processes are not enabled here"));
    return;
  }
  if (limit <= 0) {
    limit = 20;
  }
  let s: ProcessStatus | null = null;
  let found = false;
  try {
    [s, found] = await d.standing.processOf(id, limit);
  } catch (err) {
    // processOf throws the ErrUnknownProcess-shaped error for a bad id; the
    // wire message for that is the Go `%v: %q` form.
    if (errMsg(err).includes(ErrUnknownProcess.message)) {
      enc.encode(protocol.newErrorMsg(`${ErrUnknownProcess.message}: ${JSON.stringify(id)}`));
    } else {
      enc.encode(protocol.newErrorMsg(errMsg(err)));
    }
    return;
  }
  if (!found || s == null) {
    enc.encode(protocol.newErrorMsg(`${ErrUnknownProcess.message}: ${JSON.stringify(id)}`));
    return;
  }
  let payload: string;
  try {
    payload = JSON.stringify(processInfoOf(s));
  } catch (err) {
    enc.encode(protocol.newErrorMsg(errMsg(err)));
    return;
  }
  enc.encode(protocol.newTextMsg(protocol.TypeProcessShow, payload));
}

// handleToolDelete / handleToolVersions / handleToolRestore: the generated
// tier is gone (adr/modular_nine.md §9.10) — there are no model-written tools.
export function handleToolDelete(d: Daemon, enc: MsgEncoder, name: string): void {
  enc.encode(protocol.newErrorMsg("the generated-tools tier is removed (adr/modular_nine.md §9.10); there are no model-written tools any more"));
}

export function handleToolVersions(d: Daemon, enc: MsgEncoder, name: string): void {
  enc.encode(protocol.newErrorMsg("the generated-tools tier is removed (adr/modular_nine.md §9.10)"));
}

export function handleToolRestore(d: Daemon, enc: MsgEncoder, name: string, version: string): void {
  enc.encode(protocol.newErrorMsg("the generated-tools tier is removed (adr/modular_nine.md §9.10)"));
}

// handleProcessControl starts or stops a process as the operator, who may
// start any process: the start rule binds models, not the operator.
export async function handleProcessControl(d: Daemon, enc: MsgEncoder, id: string, action: string): Promise<void> {
  if (d.standing == null) {
    enc.encode(protocol.newErrorMsg("processes are not enabled here"));
    return;
  }
  let err: Error | null = null;
  switch (action) {
    case "start":
      try {
        await d.standing.startProcess(id, ByOperator);
      } catch (e) {
        err = e instanceof Error ? e : new Error(String(e));
      }
      break;
    case "stop":
      try {
        await d.standing.stopProcess(id, ByOperator);
      } catch (e) {
        err = e instanceof Error ? e : new Error(String(e));
      }
      break;
    default:
      err = new Error(`process control action ${JSON.stringify(action)} is not "start" or "stop"`);
  }
  if (err != null) {
    enc.encode(protocol.newErrorMsg(err.message));
    return;
  }
  const done = action === "start" ? "started" : "stopped";
  enc.encode(protocol.newTextMsg(protocol.TypeProcessControl, id + " " + done));
}

// handleProcessUpdate edits what a process runs — its tool, args, clock —
// as agent-database state (adr/agent-db-consolidation.md §2b): a [[process]]
// block seeds the row once and keeps its lifecycle; from then on this verb
// (and the REST patch over it) is how the definition changes, resolving
// through the per-agent store router so the write lands in the process's
// agent database. Run state, cursor and history are untouched; an args change
// restarts the cycle, exactly as a config edit used to — the cursor belongs to
// the old arguments.
export async function handleProcessUpdate(d: Daemon, enc: MsgEncoder, id: string, patch: unknown): Promise<void> {
  if (d.procs == null) {
    enc.encode(protocol.newErrorMsg("processes are not enabled here"));
    return;
  }
  const req = patch as { tool?: string; args?: unknown; every?: string; schedule?: string };
  if (req == null || (req.tool === undefined && req.args === undefined && req.every === undefined && req.schedule === undefined)) {
    enc.encode(protocol.newErrorMsg("process update requires one of tool, args, every, schedule"));
    return;
  }
  if ((req.every ?? "") !== "" && (req.schedule ?? "") !== "") {
    enc.encode(protocol.newErrorMsg("set every or schedule, not both"));
    return;
  }
  const [p, ok] = d.procs.processGet(id);
  if (!ok) {
    enc.encode(protocol.newErrorMsg(`no process ${JSON.stringify(id)}`));
    return;
  }
  if (req.tool !== undefined) {
    if ((req.tool ?? "") === "") {
      enc.encode(protocol.newErrorMsg("tool cannot be empty"));
      return;
    }
    p.tool = req.tool;
  }
  let argsChanged = false;
  if (req.args !== undefined) {
    let args: string;
    try {
      args = JSON.stringify(req.args ?? {});
    } catch (err) {
      enc.encode(protocol.newErrorMsg(`args: ${(err as Error).message}`));
      return;
    }
    argsChanged = args !== p.args;
    p.args = args;
  }
  if (req.every !== undefined) {
    let interval = 0;
    if ((req.every ?? "") !== "") {
      let dMs: number;
      try {
        dMs = parseDurationMs(req.every);
      } catch (err) {
        enc.encode(protocol.newErrorMsg(`every ${JSON.stringify(req.every)}: ${(err as Error).message}`));
        return;
      }
      if (dMs <= 0) {
        enc.encode(protocol.newErrorMsg(`every ${JSON.stringify(req.every)} must be positive`));
        return;
      }
      interval = Math.floor(dMs / 1000);
    }
    p.interval_secs = interval;
    p.schedule = "";
  }
  if (req.schedule !== undefined) {
    if ((req.schedule ?? "") !== "") {
      try {
        parseCron(req.schedule);
      } catch (err) {
        enc.encode(protocol.newErrorMsg(`schedule ${JSON.stringify(req.schedule)}: ${(err as Error).message}`));
        return;
      }
    }
    p.schedule = req.schedule;
    p.interval_secs = 0;
  }
  try {
    d.procs.processUpsertDefinition(p);
  } catch (err) {
    enc.encode(protocol.newErrorMsg((err as Error).message));
    return;
  }
  if (argsChanged && p.state !== ProcessStopped) {
    // The cursor belongs to the old arguments; start the next cycle clean.
    try {
      d.procs.processSetState(id, ProcessRunning);
    } catch (err) {
      enc.encode(protocol.newErrorMsg((err as Error).message));
      return;
    }
  }
  const wake = (d as unknown as { procWake?: (() => void) | null }).procWake;
  if (wake != null) {
    wake();
  }
  enc.encode(
    protocol.newTextMsg(
      protocol.TypeProcessUpdate,
      `${id}: tool ${p.tool}, every ${p.interval_secs}s, schedule ${JSON.stringify(p.schedule)}`,
    ),
  );
}

// handleProcessSend gives a live process a message from the operator.
export async function handleProcessSend(d: Daemon, enc: MsgEncoder, id: string, text: string): Promise<void> {
  if (d.standing == null) {
    enc.encode(protocol.newErrorMsg("processes are not enabled here"));
    return;
  }
  try {
    await d.standing.sendProcess(id, text, "the operator");
  } catch (err) {
    enc.encode(protocol.newErrorMsg(errMsg(err)));
    return;
  }
  enc.encode(protocol.newTextMsg(protocol.TypeProcessSend, `sent to ${id}; it takes the message as its next trigger`));
}

export function processInfoOf(s: ProcessStatus): protocol.ProcessInfo {
  const out: protocol.ProcessInfo = {
    id: s.id, tool: s.tool, mode: s.mode, state: s.state,
    stopped_by: s.stopped_by, stopped_at: s.stopped_at, trigger: s.trigger,
    session: s.session, attached: s.attached, goal: s.goal, report_to: s.report_to, role: s.role,
    budget_turns: s.budget.turns, budget_turns_per_day: s.budget.turns_per_day,
    budget_tokens: s.budget.tokens, budget_tokens_per_day: s.budget.tokens_per_day,
    budget_resets_at: s.budget.resets_at, calls: s.calls, cycles: s.cycles, failures: s.failures,
    last_error: s.last_error, last_call_at: s.last_call_at, next_at: s.next_at,
    generated: s.generated, version: s.version, probation: s.probation,
  };
  for (const e of s.recent ?? []) {
    out.recent = out.recent ?? [];
    out.recent.push({
      at: formatRFC3339(e.at),
      outcome: e.outcome, detail: e.detail,
    });
  }
  return out;
}

// handleToolCall runs one tool once, for testing: a Go builtin through the
// core dispatcher, a plugin tool through the manager.
export async function handleToolCall(d: Daemon, conn: Socket, enc: MsgEncoder, tool: string, args: unknown, liveState: boolean, token: string): Promise<void> {
  if (!d.toolAllowedOnConn(conn, tool, token)) {
    enc.encode(protocol.newErrorMsg("llm_complete is only available to a registered agent-worker connection"));
    return;
  }
  let ctx: AbortSignal | undefined = undefined; // context.Background()
  // A registered agent-worker's tool calls run through its own role-scoped,
  // gate-wrapped dispatcher — never the operator-wide core dispatcher, and
  // never a fallthrough: a tool outside the child's dispatcher is refused,
  // so the daemon stays the enforcement point even if the child process is
  // compromised (adr/agent-processes.md review finding 2). llm_complete is the
  // one exception: it stays on core, with streamed chunks journaled under the
  // worker's agent id.
  const agentID: string = d.workerAgentID(conn);
  if (agentID !== "") {
    ctx = signalWithValue(ctx, workerAgentIDKey, agentID);
    if (tool === llmCompleteToolName) {
      ctx = signalWithValue(ctx, llmChunkJournalKey, ((m: protocol.Msg) => {
        const raw = JSON.parse(JSON.stringify(m)) as unknown;
        if (d.sink != null) {
          d.sink.append({ agent_id: agentID, type: String(m.type), payload: raw, span_id: "agent-worker" });
        }
        d.emitProgress(agentID, m);
      }) as llmChunkJournal);
    } else {
      const disp = d.workerDispatcher(agentID);
      if (disp == null || !disp.has(tool)) {
        enc.encode(protocol.newErrorMsg(`tool ${JSON.stringify(tool)} is outside this agent-worker's role scope`));
        return;
      }
      try {
        const cr = await disp.dispatch(ctx, tool, args);
        enc.encode(protocol.newTextMsg(protocol.TypeToolCall, cr.output));
      } catch (err) {
        enc.encode(protocol.newErrorMsg(errMsg(err)));
      }
      return;
    }
  }
  if (d.core != null && d.core.has(tool)) {
    try {
      const cr = await d.core.dispatch(ctx, tool, args);
      enc.encode(protocol.newTextMsg(protocol.TypeToolCall, cr.output));
    } catch (err) {
      enc.encode(protocol.newErrorMsg(errMsg(err)));
    }
    return;
  }
  if (d.mgr != null) {
    for (const p of await d.mgr.running()) {
      for (const t of p.tools) {
        if (t.name === tool) {
          try {
            const cr = await d.mgr.call(ctx, p, tool, args);
            enc.encode(protocol.newTextMsg(protocol.TypeToolCall, cr.output));
          } catch (err) {
            enc.encode(protocol.newErrorMsg(errMsg(err)));
          }
          return;
        }
      }
    }
  }
  enc.encode(protocol.newErrorMsg(`unknown tool: ${tool}`));
}

// handleGrantsList returns the generated tier's capability picture: every grant in
// force with its source, and every request the agent has made.
export async function handleGrantsList(d: Daemon, enc: MsgEncoder): Promise<void> {
  if (d.grants == null) {
    enc.encode(protocol.newErrorMsg("capability grants are unavailable: this daemon has no store"));
    return;
  }
  let state: unknown;
  try {
    state = await d.grants.state();
  } catch (err) {
    enc.encode(protocol.newErrorMsg(errMsg(err)));
    return;
  }
  let payload: string;
  try {
    payload = JSON.stringify(state);
  } catch (err) {
    enc.encode(protocol.newErrorMsg(errMsg(err)));
    return;
  }
  enc.encode(protocol.newTextMsg(protocol.TypeGrantsList, payload));
}

// handleGrantsDecide settles a capability request, or revokes a grant in force.
//
// An approval or a revocation takes effect on this running daemon: the ceiling is
// recomputed from the store and installed on the host, and the generated catalog is
// re-projected against it. A tool that could not load for want of a capability
// becomes callable, and one that no longer fits stops being — both on the next turn,
// without a restart.
export async function handleGrantsDecide(d: Daemon, enc: MsgEncoder, r: protocol.GrantsDecideReq): Promise<void> {
  if (d.grants == null) {
    enc.encode(protocol.newErrorMsg("capability grants are unavailable: this daemon has no store"));
    return;
  }
  let text: string;
  try {
    if ((r.agentID ?? "") !== "") {
      // Per-agent grant actions (§7a): the workspace capability's
      // grant/deny/revoke name an agent, not a request.
      text = d.grants.workspace(r.agentID!, r.action);
    } else {
      text = await d.grants.decide(undefined, r.id, r.action);
    }
  } catch (err) {
    enc.encode(protocol.newErrorMsg(errMsg(err)));
    return;
  }
  enc.encode(protocol.newTextMsg(protocol.TypeGrantsDecide, text));
}

// Install the handlers on Daemon.prototype so daemon.ts's dispatch can call
// them method-style (this.handleStatus(enc) === handleStatus(this, enc) — the
// standalone functions take the daemon as their first parameter). Object.assign
// needs no interface augmentation; daemon.ts declares the signatures.
patchClassAssignMethods(() => Daemon, {
  handleStatus,
  handleContext,
  handleListGoals,
  handleListNotifications,
  handleListWorkflows,
  newConversation,
  newConversationFromAgent,
  handleHumanAnswer,
  attach,
  makeAgentWorker,
  makeAgentWorkerFromAgent,
  knownRole,
  handleRolesList,
  processRole,
  buildWorker,
  userTurn,
  handleConfig,
  handleSelfModel,
  handleMemoryList,
  handleMemoryGet,
  handleSessionRename,
  saveName,
  loadName,
  handleSessionStop,
  stopSession, // Go's exported StopSession
  forgetSession,
  handleListTools,
  handlePluginCall,
  handlePluginsList,
  pluginStatuses,
  resolveID,
  setPlanMode,
  handleToolsList,
  handleToolsReload,
  handleSessionsList,
  handleSessionDelete,
  handleProcessList,
  handleProcessShow,
  handleToolDelete,
  handleToolVersions,
  handleToolRestore,
  handleProcessControl,
  handleProcessSend,
  handleProcessUpdate,
  handleToolCall,
  handleGrantsList,
  handleGrantsDecide,
});
