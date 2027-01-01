// Port of internal/runtime/daemon.go.
//
// Package runtime implements the Nine daemon: a Unix-socket server that
// routes user turns to per-conversation agent loops and persists state via
// checkpoints. See ../protocol for the wire protocol and the client used by
// the CLI and the API server to connect to it.
//
// Handler methods live in the sibling handlers*.go ports as standalone
// functions taking the daemon as their first argument (the established pattern
// in this package), so dispatch calls them as e.g. handleStatus(this, enc).
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";

import * as protocol from "../protocol/index.js";
import type { Dispatcher } from "../agent/dispatcher.js";
import type { Loop } from "../agent/loop.js";
import type { Embedder } from "../embed/embedder.js";
import type { Provider } from "../llm/index.js";
import { errorMessage, type Store as MemoryStore } from "../memory/db.js";
import type { Agent as MemoryAgent, AgentPatch, AgentVersion } from "../memory/agents.js";
import type { BoardTask, BoardTaskPatch } from "../memory/board.js";
import type { SessionEvent } from "../memory/events.js";
import type { Goal } from "../memory/goals.js";
import type { HumanRequest } from "../memory/hitl.js";
import type { Job } from "../memory/jobs.js";
import type { SessionDeleteCounts, SessionSummary } from "../memory/sessions.js";
import type { Skill } from "../memory/skills.js";
import type { UserNotification } from "../memory/user_notifications.js";
import type { CallResult } from "../plugin/contract.js";
import type { Manager as PluginManager, Plugin } from "../plugin/manager.js";
import type { DB as SQLDB } from "../sqldb/sqldb.js";
import { newSubscription, type Handler as SubscribeHandler, type Subscription } from "../subscribe/subscribe.js";
import type { Workflow } from "../workflow/workflow.js";
import { Channel } from "../util/channel.js";
import { log } from "../util/logger.js";
import { Mutex } from "../util/mutex.js";

// Sibling files ported concurrently; TS2307 (and missing-export errors) for
// the ones that have not landed yet are expected. The landed handler files
// install their methods on Daemon.prototype and augment the Daemon interface
// via `declare module "./daemon.js"`; handlers.ts Object.assigns its methods
// without augmenting, so those signatures are declared in the merged
// `interface Daemon` at the bottom of this file.
import type { Agent } from "./agents.js";
import { replayMaxSend, type AgentWorker } from "./agent_worker.js";
import type { CapabilityService } from "./capability_service.js";
import type { EventSink } from "./eventsink.js";
import type { ProcessBackend } from "./goal_session.js";
import type { HITL } from "./hitl.js";
import type {
  subAgentPayload,
  toolEndPayload,
  toolStartPayload,
  turnEndPayload,
  turnStartPayload,
} from "./journal.js";
import {
  bell,
  daemonFollowJournal,
  daemonHandleListHumanRequests,
  daemonJournalWritten,
} from "./journal_follow.js";
import { daemonResolveInstanceName, type InstanceNameStore } from "./instance_name.js";
import type { RoleRegistry } from "./roles.js";
import type { StandingRunner } from "./standing_tools.js";
import type { Supervisor } from "./supervisor.js";
// Handler modules: standalone functions taking the daemon as first argument —
// the shape dispatch calls them in (see the header comments in those files).
import {
  handleAgentWorkerRegister,
  handleIndexTurn,
  handleSupervisorEvent,
  handleWorkerAsk,
  handleWorkerEvent,
  handleWorkerResult,
  handleWorkerToken,
  handleWorkerTokenValidate,
  requeueOrphanClaims,
  sweepWorkerPids,
  workerConn,
} from "./handlers_worker.js";
import {
  handleGoalCreate,
  handleGoalDelete,
  handleGoalSetStatus,
  handleGoalUpdate,
  handleListSkills,
  handleMemoryDelete,
  handleMemorySet,
  handleSessionEvents,
  handleSessionHistory,
  handleSkillCreate,
  handleSkillDelete,
  handleSkillGet,
  handleSkillUpdate,
  watch,
} from "./handlers_operator.js";
import {
  handleAgentApprove,
  handleAgentLoopGet,
  handleAgentLoopAdopt,
  handleAgentLoopRollback,
  handleAgentLoopWrite,
  handleAgentCreate,
  handleAgentDelete,
  handleAgentExport,
  handleAgentGet,
  handleAgentImport,
  handleAgentList,
  handleAgentRun,
  handleAgentUpdate,
} from "./handlers_agents.js";
import {
  handleBoardCreate,
  handleBoardDelete,
  handleBoardGet,
  handleBoardList,
  handleBoardUpdate,
} from "./handlers_board.js";
import { handleWorkspace } from "./handlers_workspace.js";
import {
  attach,
  handleConfig,
  handleContext,
  handleGrantsDecide,
  handleGrantsList,
  handleHumanAnswer,
  handleListGoals,
  handleListNotifications,
  handleListTools,
  handleListWorkflows,
  handleMemoryGet,
  handleMemoryList,
  handlePluginCall,
  handlePluginsList,
  handleProcessControl,
  handleProcessList,
  handleProcessSend,
  handleProcessUpdate,
  handleProcessShow,
  handleRolesList,
  handleSelfModel,
  handleSessionDelete,
  handleSessionRename,
  handleSessionStop,
  handleSessionsList,
  handleStatus,
  handleToolCall,
  handleToolDelete,
  handleToolRestore,
  handleToolVersions,
  handleToolsList,
  handleToolsReload,
  newConversation,
  resolveID,
  setPlanMode,
  userTurn,
} from "./handlers.js";
import { handleBackup } from "./handlers_backup.js";
import { handleDatabase } from "./handlers_database.js";
import { handleWasmTools } from "./handlers_wasmtools.js";
import { handleTurnCancel } from "./turn_cancel.js";

// LoopFactory creates a fresh agent loop for the given conversation ID from
// the resolved RoleParams. The daemon derives the params from the session's
// plan (roleNameForPlan / planOwnsGoal / planDelegates); unknown role names
// degrade to the default leaf role. The factory is called once per
// new_conversation and once per attach. (The builder's buildForRole is async —
// it may resolve the per-agent store — so the factory may return a promise.)
export type LoopFactory = (agentID: string, params: RoleParams) => Loop | Promise<Loop>;

// RoleParams carries the per-session role-resolution inputs the daemon derives
// from a session plan and passes to the loop factory. Fields are optional
// because callers build partial values and Go zero-fills the rest.
export interface RoleParams {
  // Role is the role name to resolve (adr/roles-design.md §6).
  role?: string;
  // Interactive enables human-in-the-loop tools; effective only for
  // HITL-eligible roles (R-HITL.1). AND-ed with the role's Interactive flag.
  interactive?: boolean;
  // OwnsGoal marks a pursue-shell session that steers its own goal, granting
  // the goal self-management tools regardless of the role's allowlist
  // (adr/predefined-agents-design.md §3.1).
  ownsGoal?: boolean;
  // Process marks a process session. Its turns are its process's, so it holds
  // none of the process tools: a process cannot steer processes
  // (adr/process-sessions.md §9).
  process?: boolean;
  // Delegates opts a standing agent into sub-agent fan-out; OR-ed with the
  // resolved role's own Delegates flag (adr/predefined-agents-design.md §3.1).
  delegates?: boolean;
  // AgentID names the stored agent the session was run from, '' for a directly
  // created conversation. The builder resolves the agent's bundle (skills,
  // self-model) from it (adr/agents-concept.md A3).
  agentID?: string;
}

// CheckpointStore persists and retrieves serialised loop state keyed by agent ID.
// save/delete report failure as a returned Error (Go's error return); load
// returns its tuple and throws on a store failure (the handlers destructure it
// synchronously inside try/catch).
export interface CheckpointStore {
  save(agentID: string, data: Uint8Array): Error | null;
  load(agentID: string): [data: Uint8Array | null, found: boolean];
  // Delete removes the persisted state for agentID. Deleting a missing entry
  // is not an error, so terminating an already-gone session is idempotent.
  delete(agentID: string): Error | null;
}

// NotifStore stores and retrieves (and marks as delivered) pending notifications for an agent.
export interface NotifStore {
  // Add is async because the per-agent layout resolves the target store
  // lazily (an async open); awaiting it gives Go's synchronous-insert guarantee.
  add(agentID: string, text: string): Promise<void>;
  fetch(agentID: string): Promise<string[]>;
}

// queryBackend is the slice of the memory store that message handlers query
// on the client's behalf (list_goals, list_workflows, workflow_stop/fail,
// etc.). The daemon doesn't own or reason about this data — it's a thin proxy
// between the Unix-socket clients and the shared backend.
export interface queryBackend {
  goalList(): Goal[] | null;
  // Goal create, delete and status back the operator's goal verbs
  // (goal_create, goal_delete, goal_set_status) — the same rows the agent's
  // goal tools write.
  goalGet(id: string): Goal | null;
  goalCreate(id: string, description: string, parentID: string, parentType: string): void;
  goalDelete(id: string): string[] | null;
  goalUpdateStatus(id: string, status: string): void;
  goalUpdateDescription(id: string, description: string): void;
  journalState(agentID: string, type: string, payload: unknown): void;
  skillList(): Skill[];
  skillGet(name: string): [Skill, boolean];
  // Skill write backs the operator REST verbs (adr/agents-concept.md A8,
  // Q23) — the same store rows the model's skill_write/skill_modify write.
  skillUpsert(sk: Skill): void;
  skillDelete(name: string): void;
  // BackupTo writes a consistent snapshot of the store (the backup message).
  backupTo(path: string): Promise<string>;
  workflowList(agentID: string): Workflow[];
  workflowCancel(id: string): number;
  workflowFail(id: string, all: boolean): number;
  userNotificationList(unseenOnly: boolean): UserNotification[] | null;
  userNotificationMarkSeen(id: string): void;
  sessionEventsByAgent(agentID: string): SessionEvent[] | null;
  // Session listing and deletion. Deletion is the one operation here that
  // destroys history rather than bounding it, which is why it reports what it
  // removed rather than a bare error (spec/contracts/memory-store.md R-MEM.11).
  sessionList(): SessionSummary[] | null;
  sessionGet(id: string): [SessionSummary | null, boolean];
  sessionsReapable(maxAgeMs: number): SessionSummary[] | null;
  sessionDelete(id: string): SessionDeleteCounts;
  // JobsRunning backs the best-effort plugin-job cancel a session delete does
  // before removing its rows.
  jobsRunning(): Job[] | null;
  // Journal subscription read surface (satisfies subscribe.Store) so the
  // daemon can host cursor-backed subscribers (adr/reactive-events.md).
  sessionEventsAfter(afterSeq: number, limit: number): SessionEvent[] | null;
  // SessionEventsBounds places a journal follower's resume point.
  sessionEventsBounds(): [oldest: number, latest: number];
  // HumanRequestListPending backs list_human_requests.
  humanRequestListPending(): HumanRequest[];
  eventCursorGet(subscriberID: string): number;
  eventCursorSet(subscriberID: string, seq: number): void;
  // Queued message support: the daemon queues a user message when the
  // session is mid-turn rather than blocking until the turn completes.
  queueMessage(agentID: string, message: string): Promise<void>;
  // Board operator CRUD backs the board_* wire verbs
  // (adr/orchestrator-board.md §2.6).
  boardTaskCreate(title: string, spec: string, postedBy: string, source: string, role: string, priority: number, depth: number): BoardTask;
  // boardTaskCreateFor posts to a named agent's board (§6: boards are
  // agent-owned), opening its database; optional because a single-store layout
  // has only the one board. The unnamed create posts to the default agent's.
  boardTaskCreateFor?(agentID: string, title: string, spec: string, postedBy: string, source: string, role: string, priority: number, depth: number): Promise<BoardTask>;
  boardTaskList(status: string, limit: number, offset: number): BoardTask[] | null;
  boardTaskGet(id: string): [BoardTask, boolean];
  boardTaskUpdate(id: string, p: BoardTaskPatch): [BoardTask, boolean];
  boardTaskDelete(id: string): boolean;
  unconsumedMessagesCount(agentID: string): number;
  drainQueuedMessage(agentID: string): Promise<string>;
  // Stored agent definitions back the agent_* wire verbs
  // (adr/agents-concept.md A5).
  agentList(): MemoryAgent[] | null;
  agentGet(id: string): [MemoryAgent | null, boolean];
  agentCreate(name: string, role: string, skills: string, selfModel: string, reflection: string, context: string): MemoryAgent;
  agentCreateWithStatus(name: string, role: string, skills: string, selfModel: string, reflection: string, context: string, status: string): MemoryAgent;
  agentUpdate(id: string, p: AgentPatch): [MemoryAgent | null, boolean];
  agentDelete(id: string): boolean;
  agentVersions(id: string): AgentVersion[] | null;
  agentApprove(id: string): [MemoryAgent | null, boolean];
}

// pluginRegistry provides the plugin access needed by message handlers. The
// plugin Manager's accessors are async in this port (they take the manager
// lock), so the interface is async too.
export interface pluginRegistry {
  listRunning(): Promise<string[]>;
  running(): Promise<Plugin[]>;
  call(signal: AbortSignal | undefined, p: Plugin, toolName: string, args: unknown): Promise<CallResult>;
  // DisabledSkipped names default plugins that config switched off. They are
  // in neither running() nor userStatus(), so the roster needs them from here
  // or they read as simply absent (R-PLUG.14).
  disabledSkipped(): Promise<string[]>;
  // PluginByName and JobCancel let a session delete stop the plugin jobs it
  // owned. Best-effort by nature: a plugin job is a goroutine in another
  // process, so asking is the most the daemon can do.
  pluginByName(name: string): Promise<Plugin | null>;
  jobCancel(signal: AbortSignal | undefined, p: Plugin, jobID: string): Promise<void>;
}

// MsgEncoder is the Go json.Encoder over a connection: one JSON object per
// line. encode returns false when the connection is gone (Go's Encode error,
// which the daemon's callers ignore with //nolint:errcheck).
export class MsgEncoder {
  constructor(private readonly conn: Socket) {}

  encode(m: protocol.Msg): boolean {
    if (this.conn.destroyed) return false;
    try {
      return this.conn.write(JSON.stringify(m) + "\n");
    } catch {
      return false;
    }
  }
}

// Daemon accepts connections on a Unix socket and routes messages to
// per-conversation session workers.
export class Daemon {
  // socketPath is the daemon's unix socket path (adr/agent-processes.md: the
  // spawner hands it to each agent-worker child). Go exposes it as both the
  // unexported field and SocketPath(); here the public field serves both.
  readonly socketPath: string;
  // journalBell wakes journal followers after each journal write.
  readonly journalBell = new bell();
  agent: Agent;
  ckpt: CheckpointStore | null;
  readonly startedAt = new Date();
  // sessions/names are plain records (Go maps indexed by agentID; siblings read
  // them as d.sessions[id] / d.names[id]).
  sessions: Record<string, AgentWorker> = {};
  names: Record<string, string> = {}; // agentID → display name (set on first turn)
  instName = ""; // instance display name sent to clients (guarded by mu)

  mgr: pluginRegistry | null = null;
  // standing drives standing tools (see configureStandingTools); null = none.
  standing: StandingRunner | null = null;

  // grants answers and settles capability requests (see configureCapabilities);
  // null on a daemon with no store, which has no ceiling to report or change.
  grants: CapabilityService | null = null;
  core: Dispatcher | null = null; // core-intercepted tools, for plugin_call (see configureCoreTools)
  store: queryBackend | null = null;
  // registry is the cross-agent store when store is an agentStoreRouter
  // (adr/agents-concept.md A4): journaling and anything needing the concrete
  // memory Store go here.
  registry: MemoryStore | null = null;
  // roles validates task-named roles on the operator board path
  // (adr/agents-concept.md A6); null when no registry is wired.
  roles: RoleRegistry | null = null;
  hitl: HITL | null = null;
  sink: EventSink | null = null; // durable session-event journal for new workers (null = disabled)
  // supervisor runs the daemon-side reaction when a P4 supervisor-worker
  // child forwards a journaled event via the supervisor_event verb
  // (adr/agent-processes.md P4); wired by configureSupervisor.
  supervisor: Supervisor | null = null;
  // embedder backs the daemon-side index_turn verb (adr/agent-processes.md P4);
  // null disables it.
  embedder: Embedder | null = null;

  maxRunning = 0; // see setMaxRunning
  // workspaceRoot is [workspace].root (configureWorkspace).
  workspaceRoot = "";
  // database is the database processes write through nine:sql, for the
  // operator's database message (configureDatabase); null when there is none.
  database: SQLDB | null = null;
  // llmProvider and llmModel name the LLM for status (configureModel).
  llmProvider = "";
  llmModel = "";
  // configView is the configuration for the operator to read
  // (configureConfigView); "" when none was given.
  configView = "";
  // wasmToolMaxMemoryMB is the linear-memory cap for the operator's sandboxed
  // tool test-runs (configureWasmTools); 0 = runner default.
  wasmToolMaxMemoryMB = 0;

  // procs is the process backend (see configureProcesses) — the per-agent
  // store router under the per-agent layout, so a process's row resolves to
  // its agent's database (§1); procWake asks the process runner for a pass
  // now. Both null on a daemon with no processes.
  procs: ProcessBackend | null = null;
  procWake: (() => void) | null = null;

  listSubAgents: (() => protocol.SubAgentInfo[]) | null = null;
  queueDepth: (() => Promise<{ pending: number; inflight: number; maxConcurrent: number }>) | null = null;

  subs: Subscription[] = []; // optional journal subscribers (adr/reactive-events.md)

  // Worker channel (adr/wasm-agents.md): spawned wasm workers in the
  // children register on their connection; workerConnAgent binds each
  // connection to the agent id it registered and workerRoles records the role
  // the binding was made with (the scope a minted worker token gets).
  readonly workerMu = new Mutex();
  workerConnAgent = new Map<Socket, string>();
  workerConns = new Map<Socket, workerConn>();
  workerAgentConn = new Map<string, workerConn>();
  workerRoles = new Map<string, string>();
  workerWaits = new Map<string, Channel<protocol.WorkerResultReq>>();
  // workerDispatchers holds the per-child, role-scoped, gate-wrapped
  // dispatcher built at register time (adr/agent-processes.md review finding
  // 2): a worker connection's tool calls dispatch through its own dispatcher,
  // never the operator-wide CoreDispatcher. workerDispatcherFn is wired by
  // the builder.
  workerDispatchers = new Map<string, Dispatcher>();
  workerDispatcherFn: ((agentID: string, role: string, parentID: string) => Dispatcher) | null = null;

  readonly mu = new Mutex(); // Go sync.RWMutex; single-key reads run synchronously below
  listener: Server | null = null;

  constructor(socketPath: string, a: Agent, ckpt: CheckpointStore | null) {
    this.socketPath = socketPath;
    this.agent = a;
    this.ckpt = ckpt;
  }

  // SetWorkerDispatcherFn registers the factory that builds a per-child
  // dispatcher when an agent-worker registers (wired by the builder in assembly).
  setWorkerDispatcherFn(fn: (agentID: string, role: string, parentID: string) => Dispatcher): void {
    // Go locks workerMu; a synchronous assignment is atomic in JS.
    this.workerDispatcherFn = fn;
  }

  // SweepOrphanWorkers reaps a crashed daemon's orphan agent-worker children and
  // requeues any board tasks they had claimed (adr/agent-processes.md §5). It is
  // a boot action, not part of Start: the cmd layer calls it before spawning this
  // boot's own worker children, so their pidfiles are never swept by mistake.
  sweepOrphanWorkers(): void {
    // sweepWorkerPids/requeueOrphanClaims are standalone exports of
    // handlers_worker.ts taking the daemon as first argument.
    void (async () => {
      await requeueOrphanClaims(this, await sweepWorkerPids(this));
    })();
  }

  // SetEventSink registers the durable session-event journal handed to every new
  // AgentWorker (adr/event-log.md). Must be called before the first conversation
  // is created. Passing null disables journaling.
  setEventSink(sink: EventSink | null): void {
    this.sink = sink;
  }

  // SetSubAgentLister registers a function that returns the currently-running
  // sub-agents. Called when handling a "status" request.
  setSubAgentLister(fn: () => protocol.SubAgentInfo[]): void {
    this.listSubAgents = fn;
  }

  // SetQueueStatFn registers a function that reports the shared LLM queue's load
  // (pending, inflight, maxConcurrent). Called when handling a "status" request.
  setQueueStatFn(fn: () => Promise<{ pending: number; inflight: number; maxConcurrent: number }>): void {
    this.queueDepth = fn;
  }

  // asPayload decodes a journal event's payload the way Go's json.Unmarshal into
  // the payload struct does: a non-object (or absent) payload fails the unmarshal
  // and is skipped by the caller. The memory store parses payloads on read, so a
  // stored payload arrives here already parsed (a raw string when it was not
  // valid JSON — Go's Unmarshal of that into a struct fails too).
  private asPayload<T>(e: SessionEvent): T | null {
    if (typeof e.payload !== "object" || e.payload === null || Array.isArray(e.payload)) return null;
    return e.payload as T;
  }

  // journalReplay reconstructs a reattach snapshot from the durable journal: the
  // most recent turn's tool and sub-agent events (as protocol.Msgs, matching what
  // the in-memory ring holds) plus that turn's final response. Used when the live
  // ring is empty — e.g. a session revived after a daemon restart (adr/event-log.md
  // §7.6). Best-effort: any error yields an empty snapshot.
  private journalReplay(agentID: string): [msgs: protocol.Msg[] | null, response: string] {
    const events = this.store ? this.store.sessionEventsByAgent(agentID) : null;
    if (!events || events.length === 0) {
      return [null, ""];
    }
    // Scope to the last turn recorded.
    const lastTurn = events[events.length - 1]!.turn ?? 0;
    const msgs: protocol.Msg[] = [];
    let response = "";
    for (const e of events) {
      if ((e.turn ?? 0) !== lastTurn) {
        continue;
      }
      switch (e.type) {
        case "tool_start": {
          const p = this.asPayload<toolStartPayload>(e);
          if (p) msgs.push(protocol.newToolStartMsg(agentID, p.name, "", "", p.input));
          break;
        }
        case "tool_end": {
          const p = this.asPayload<toolEndPayload>(e);
          if (p) msgs.push(protocol.newToolEndMsg(agentID, p.name, "", "", p.input, p.output));
          break;
        }
        case "sub_agent_start": {
          const p = this.asPayload<subAgentPayload>(e);
          if (p) msgs.push(protocol.newSubAgentStartMsg(agentID, p.sub_id, p.task ?? "", p.role ?? ""));
          break;
        }
        case "sub_agent_end": {
          const p = this.asPayload<subAgentPayload>(e);
          if (p) msgs.push(protocol.newSubAgentEndMsg(agentID, p.sub_id, p.task ?? "", p.status ?? "", p.role ?? ""));
          break;
        }
        case "turn_end": {
          const p = this.asPayload<turnEndPayload>(e);
          if (p) response = p.result ?? "";
          break;
        }
      }
    }
    // Match the live ring's reattach cap so a long turn doesn't flood the client.
    if (msgs.length > replayMaxSend) {
      return [msgs.slice(msgs.length - replayMaxSend), response];
    }
    return [msgs.length > 0 ? msgs : null, response];
  }

  // historyMaxTurns bounds how many recent turns are reconstructed for a
  // reattaching client, so a very long session doesn't flood the transcript.
  private static readonly historyMaxTurns = 100;

  // journalHistory is the reattach transcript: journalHistoryTurns capped at
  // historyMaxTurns.
  private journalHistory(agentID: string): protocol.Msg[] | null {
    return this.journalHistoryTurns(agentID, Daemon.historyMaxTurns);
  }

  // journalHistoryTurns reconstructs the full multi-turn transcript for agentID from
  // the durable journal — user prompts, tool/sub-agent activity, and assistant
  // responses, in chronological order — as the ordered protocol messages a
  // reattaching client renders. This makes the reconnected conversation look as
  // it did before the client detached, rather than blank. Only the most recent
  // maxTurns turns are included; maxTurns <= 0 includes every turn.
  private journalHistoryTurns(agentID: string, maxTurns: number): protocol.Msg[] | null {
    const events = this.store ? this.store.sessionEventsByAgent(agentID) : null;
    if (!events || events.length === 0) {
      return null;
    }
    let minTurn = 0;
    if (maxTurns > 0) {
      minTurn = (events[events.length - 1]!.turn ?? 0) - maxTurns + 1;
    }
    const out: protocol.Msg[] = [];
    for (const e of events) {
      const turn = e.turn ?? 0;
      if (turn < minTurn) {
        continue;
      }
      const ts = e.ts ? e.ts.getTime() : 0; // Go: e.TS.UnixMilli()
      let m: protocol.Msg;
      switch (e.type) {
        case "turn_start": {
          const p = this.asPayload<turnStartPayload>(e);
          // Only user-initiated turns get a prompt bubble; idle/background turns
          // have no human input, but their activity and response still show.
          if (!p || p.trigger !== "user" || p.input === "") {
            continue;
          }
          m = protocol.newHistoryUserMsg(agentID, p.input);
          break;
        }
        case "tool_start": {
          const p = this.asPayload<toolStartPayload>(e);
          if (!p) continue;
          m = protocol.newToolStartMsg(agentID, p.name, "", "", p.input);
          break;
        }
        case "tool_end": {
          const p = this.asPayload<toolEndPayload>(e);
          if (!p) continue;
          m = protocol.newToolEndMsg(agentID, p.name, "", "", p.input, p.output);
          break;
        }
        case "sub_agent_start": {
          const p = this.asPayload<subAgentPayload>(e);
          if (!p) continue;
          m = protocol.newSubAgentStartMsg(agentID, p.sub_id, p.task ?? "", p.role ?? "");
          break;
        }
        case "sub_agent_end": {
          const p = this.asPayload<subAgentPayload>(e);
          if (!p) continue;
          m = protocol.newSubAgentEndMsg(agentID, p.sub_id, p.task ?? "", p.status ?? "", p.role ?? "");
          break;
        }
        case "turn_end": {
          const p = this.asPayload<turnEndPayload>(e);
          if (!p) continue;
          if (p.result) {
            m = protocol.newResponseMsg(agentID, p.result);
          } else if (p.error) {
            // A failed or cancelled turn keeps its outcome in the transcript.
            m = protocol.newHistoryErrorMsg(agentID, p.error);
          } else {
            continue;
          }
          break;
        }
        default:
          continue;
      }
      m.ts = ts;
      m.turn = turn;
      out.push(m);
    }
    return out.length > 0 ? out : null;
  }

  // EmitProgress forwards msg to agentID's progress stream, if that
  // conversation has an active session and a turn in progress listening for
  // progress events. Safe to call from any goroutine; no-op if agentID has no
  // active session.
  emitProgress(agentID: string, msg: protocol.Msg): void {
    // Go takes d.mu.RLock for this read; a single synchronous property read is
    // atomic in JS, which is the same guarantee (records are only ever
    // assigned/deleted, never mutated in place).
    const w = this.sessions[agentID];
    if (w !== undefined) {
      w.emitEvent(msg);
    }
  }

  // InstanceName returns the daemon's current display name (the instance name
  // sent to clients). Empty until resolveInstanceName has run.
  instanceName(): string {
    return this.instName;
  }

  // SetInstanceName sets the daemon's display name and, when it changes,
  // broadcasts a set_instance_name event to every active session so a connected
  // client's header updates live (e.g. after the async naming call resolves).
  // A blank name is ignored. Safe from any goroutine.
  setInstanceName(name: string): void {
    name = name.trim();
    if (name === "") {
      return;
    }
    // Go guards the check-and-set with d.mu.Lock; this synchronous block is
    // atomic in JS (no await between the read and the write), which is the
    // same guarantee the mutex buys there.
    if (this.instName === name) {
      return;
    }
    this.instName = name;
    const workers = Object.values(this.sessions);
    const msg = protocol.newSetInstanceNameMsg(name);
    for (const w of workers) {
      w.emitEvent(msg);
    }
  }

  // Start removes any stale socket file, opens the Unix socket, and begins
  // accepting connections. It blocks until the signal aborts or a fatal error
  // occurs.
  async start(signal: AbortSignal | undefined): Promise<void> {
    // Refuse to start if another daemon is already serving this socket. Removing
    // and rebinding a live socket would hijack it from the running daemon and
    // split state across two processes — e.g. a turn's HITL pending request would
    // live in one daemon while the answer routes to the other ("no pending
    // question for that request"). Only a stale socket (no listener) is cleared.
    if (await protocol.canConnect(this.socketPath)) {
      throw new Error(`daemon already listening on ${this.socketPath}`);
    }
    await rm(this.socketPath, { force: true }).catch(() => {}); // best-effort stale socket removal

    const connCh = new Channel<Socket>(1024);
    // Held in an object so the closure assignment is visible to the accept loop
    // below (TS narrows a bare `let` captured in a callback to its initial null).
    const acceptState: { err: Error | null } = { err: null };
    const server = createServer((conn) => {
      void connCh.send(conn);
    });
    await new Promise<void>((resolve, reject) => {
      const onErr = (err: Error) => reject(new Error(`listen ${this.socketPath}: ${err.message}`));
      server.once("error", onErr);
      server.listen(this.socketPath, () => {
        server.off("error", onErr);
        server.on("error", (err) => {
          acceptState.err = err;
          connCh.close();
        });
        resolve();
      });
    });
    await this.mu.withLock(() => {
      this.listener = server;
    });

    // Start any registered journal subscribers (off the turn path).
    this.startSubscribers(signal);

    // Go: go func() { <-ctx.Done(); ln.Close() }()
    const onAbort = () => {
      server.close();
      connCh.close();
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }

    for (;;) {
      const r = await connCh.recv();
      if (r.done) {
        if (signal?.aborted) {
          return;
        }
        throw new Error(`accept: ${acceptState.err ? acceptState.err.message : "listener closed"}`);
      }
      void this.handleConn(signal, r.value); // goroutine per connection
    }
  }

  // CheckpointAll triggers a checkpoint for all active sessions, forcing
  // their current state to be persisted. This is called during graceful shutdown
  // to prevent message loss. It does not wait for workers to finish processing.
  async checkpointAll(): Promise<void> {
    const workers = await this.mu.withLock(() => Object.values(this.sessions));
    for (const w of workers) {
      await w.checkpoint();
    }
  }

  // Stop closes the listener and terminates all AgentWorkers gracefully.
  async stop(): Promise<void> {
    const workers = await this.mu.withLock(() => {
      if (this.listener) {
        this.listener.close();
        this.listener = null;
      }
      return Object.values(this.sessions);
    });
    for (const w of workers) {
      await w.stop();
    }
    await rm(this.socketPath, { force: true }).catch(() => {}); // best-effort cleanup on shutdown
  }

  // handleConn processes all messages from one client connection.
  private async handleConn(signal: AbortSignal | undefined, conn: Socket): Promise<void> {
    const enc = new MsgEncoder(conn);
    await this.workerMu.withLock(() => {
      this.workerConns.set(conn, new workerConn(conn, enc));
    });
    let agentID = "";
    let owns = false;
    try {
      const reader = new protocol.LineReader(conn);
      for (;;) {
        // Go's bufio.Scanner.Scan returns false on a read error as on EOF, and
        // the goroutine exits; a rejecting readLine must not become an
        // unhandled rejection when the peer resets the connection.
        let line: Buffer | null;
        try {
          line = await reader.readLine();
        } catch {
          break;
        }
        if (line === null) break; // scanner.Scan() false: EOF or read error
        let msg: protocol.Msg;
        try {
          msg = JSON.parse(line.toString("utf8")) as protocol.Msg;
        } catch (err) {
          enc.encode(protocol.newErrorMsg("invalid JSON: " + errorMessage(err)));
          continue;
        }
        await this.dispatch(signal, conn, enc, msg);
      }
    } finally {
      await this.workerMu.withLock(() => {
        agentID = this.workerConnAgent.get(conn) ?? "";
        // Only tear down the agent binding if this connection still owns it —
        // a re-registered agent id may now belong to a different connection.
        owns = agentID !== "" && this.workerAgentConn.get(agentID) === this.workerConns.get(conn);
        if (agentID !== "") {
          this.workerConnAgent.delete(conn);
        }
        if (owns) {
          this.workerAgentConn.delete(agentID);
          this.workerDispatchers.delete(agentID);
          this.workerRoles.delete(agentID);
        }
        this.workerConns.delete(conn);
      });
      if (owns && this.registry !== null) {
        // The worker is gone; its scoped API tokens die with it
        // (adr/agent-processes.md §5).
        try {
          this.registry.workerTokenRevokeAgent(agentID);
        } catch (err) {
          log.warn("revoke worker tokens", "agent_id", agentID, "err", err);
        }
      }
      conn.end(); // conn.Close()
    }
  }

  // dispatch routes one client message to the appropriate handler. Awaited by
  // handleConn, so a connection's messages are handled in order, as in Go where
  // dispatch is called synchronously from the read loop.
  private async dispatch(signal: AbortSignal | undefined, conn: Socket, enc: MsgEncoder, msg: protocol.Msg): Promise<void> {
    // Decode the flat wire union into the typed request it represents. This both
    // validates presence (R-PROTO.11 — an attach naming no session, a user_turn
    // with no text) and rejects an unroutable type, so every branch below reads
    // a struct carrying exactly its own fields, already populated.
    let req: protocol.Request;
    try {
      req = protocol.decodeRequest(msg);
    } catch (err) {
      enc.encode(protocol.newErrorMsg(errorMessage(err)));
      return;
    }
    switch (req.requestType()) {
      case protocol.TypeNewConversation: {
        const r = req as protocol.NewConversationReq;
        let id: string;
        try {
          id = await newConversation(this, r.interactive, r.role);
        } catch (err) {
          enc.encode(protocol.newErrorMsg(errorMessage(err)));
          return;
        }
        const cid = protocol.newConversationIDMsg(id);
        // Go reads sessions/instName under d.mu.RLock; synchronous reads are
        // atomic in JS.
        const w0 = this.sessions[id];
        if (w0 !== undefined) {
          cid.role = w0.role();
        }
        cid.instance_name = this.instName;
        enc.encode(cid);
        return;
      }

      case protocol.TypeAttach: {
        const r = req as protocol.AttachReq;
        const resolved = resolveID(this, r.agentID);
        const aerr = await attach(this, resolved);
        if (aerr !== null) {
          enc.encode(protocol.newErrorMsg(aerr.message));
          return;
        }
        // Go reads these under d.mu.RLock; synchronous reads are atomic in JS.
        const name = this.names[resolved] ?? "";
        const worker = this.sessions[resolved] ?? null;
        const instName = this.instName;
        let replayEvents: protocol.Msg[] | null = null;
        let pendingResponse = "";
        if (worker !== null) {
          [replayEvents, pendingResponse] = worker.replay.snapshot();
        }
        // After a daemon restart the worker's in-memory ring is empty; source the
        // reattach replay from the durable journal so it still shows real history
        // (adr/event-log.md §7.6).
        if ((replayEvents === null || replayEvents.length === 0) && pendingResponse === "" && this.store !== null) {
          [replayEvents, pendingResponse] = this.journalReplay(resolved);
        }
        // The full transcript (all turns, incl. user prompts) is sourced from the
        // durable journal so reattaching shows the whole conversation, not a blank
        // screen. It supersedes the single-turn replay when available.
        const ok = protocol.newOKMsgWithReplay(resolved, name, replayEvents ?? [], pendingResponse);
        ok.instance_name = instName;
        if (worker !== null) {
          ok.role = worker.role();
        }
        if (this.store !== null) {
          ok.history = this.journalHistory(resolved) ?? undefined;
        }
        enc.encode(ok);
        return;
      }

      case protocol.TypeSetPlanMode: {
        const r = req as protocol.SetPlanModeReq;
        setPlanMode(this, enc, r.agentID, r.mode);
        return;
      }

      case protocol.TypeUserTurn: {
        const r = req as protocol.UserTurnReq;
        await userTurn(this, signal, enc, r.agentID, r.text, r.forceThink);
        return;
      }

      case protocol.TypeContext: {
        const r = req as protocol.ContextReq;
        await handleContext(this, signal, enc, r.agentID);
        return;
      }

      case protocol.TypeSessionRename: {
        const r = req as protocol.SessionRenameReq;
        handleSessionRename(this, enc, r.agentID, r.name);
        return;
      }
      case protocol.TypeSessionStop: {
        const r = req as protocol.SessionStopReq;
        handleSessionStop(this, enc, r.agentID, r.all);
        return;
      }

      case protocol.TypeSessionDelete: {
        const r = req as protocol.SessionDeleteReq;
        handleSessionDelete(this, enc, r.agentID);
        return;
      }

      case protocol.TypeProcessShow: {
        const r = req as protocol.ProcessShowReq;
        handleProcessShow(this, enc, r.id, r.limit);
        return;
      }

      case protocol.TypeProcessControl: {
        const r = req as protocol.ProcessControlReq;
        handleProcessControl(this, enc, r.id, r.action);
        return;
      }

      case protocol.TypeProcessSend: {
        const r = req as protocol.ProcessSendReq;
        handleProcessSend(this, enc, r.id, r.text);
        return;
      }
      case protocol.TypeProcessUpdate: {
        const r = req as protocol.ProcessUpdateReq;
        await this.handleProcessUpdate(enc, r.id, r.patch);
        return;
      }

      case protocol.TypeBoardList: {
        const r = req as protocol.BoardListReq;
        handleBoardList(this, enc, r.status);
        return;
      }
      case protocol.TypeBoardGet: {
        const r = req as protocol.BoardGetReq;
        handleBoardGet(this, enc, r.id);
        return;
      }
      case protocol.TypeBoardCreate: {
        const r = req as protocol.BoardCreateReq;
        await handleBoardCreate(this, enc, r.title, r.spec, r.role, r.priority, r.postedBy, r.agentID ?? "");
        return;
      }
      case protocol.TypeBoardUpdate: {
        const r = req as protocol.BoardUpdateReq;
        handleBoardUpdate(this, enc, r.id, r.patch);
        return;
      }
      case protocol.TypeBoardDelete: {
        const r = req as protocol.BoardDeleteReq;
        handleBoardDelete(this, enc, r.id);
        return;
      }

      case protocol.TypeAgentList: {
        handleAgentList(this, enc);
        return;
      }
      case protocol.TypeAgentGet: {
        const r = req as protocol.AgentGetReq;
        handleAgentGet(this, enc, r.id);
        return;
      }
      case protocol.TypeAgentCreate: {
        const r = req as protocol.AgentCreateReq;
        handleAgentCreate(this, enc, r.definition);
        return;
      }
      case protocol.TypeAgentUpdate: {
        const r = req as protocol.AgentUpdateReq;
        handleAgentUpdate(this, enc, r.id, r.patch);
        return;
      }
      case protocol.TypeAgentDelete: {
        const r = req as protocol.AgentDeleteReq;
        handleAgentDelete(this, enc, r.id);
        return;
      }
      case protocol.TypeAgentRun: {
        const r = req as protocol.AgentRunReq;
        await handleAgentRun(this, enc, r.id, r.interactive);
        return;
      }
      case protocol.TypeAgentExport: {
        const r = req as protocol.AgentExportReq;
        await handleAgentExport(this, enc, r.id);
        return;
      }
      case protocol.TypeAgentImport: {
        const r = req as protocol.AgentImportReq;
        await handleAgentImport(this, enc, r.bundle);
        return;
      }
      case protocol.TypeAgentApprove: {
        const r = req as protocol.AgentApproveReq;
        await handleAgentApprove(this, enc, r.id);
        return;
      }
      case protocol.TypeAgentLoopGet: {
        const r = req as protocol.AgentLoopGetReq;
        await this.handleAgentLoopGet(enc, r.id);
        return;
      }
      case protocol.TypeAgentLoopAdopt: {
        const r = req as protocol.AgentLoopAdoptReq;
        await this.handleAgentLoopAdopt(enc, r.id, r.blob);
        return;
      }
      case protocol.TypeAgentLoopRollback: {
        const r = req as protocol.AgentLoopRollbackReq;
        await this.handleAgentLoopRollback(enc, r.id);
        return;
      }
      case protocol.TypeAgentLoopWrite: {
        const r = req as protocol.AgentLoopWriteReq;
        await this.handleAgentLoopWrite(enc, r.id, r.loop);
        return;
      }

      case protocol.TypeAgentWorkerRegister: {
        const r = req as protocol.AgentWorkerRegisterReq;
        await handleAgentWorkerRegister(this, conn, enc, r);
        return;
      }
      case protocol.TypeWorkerEvent: {
        const r = req as protocol.WorkerEventReq;
        handleWorkerEvent(this, conn, enc, r);
        return;
      }
      case protocol.TypeWorkerResult: {
        const r = req as protocol.WorkerResultReq;
        handleWorkerResult(this, conn, enc, r);
        return;
      }
      case protocol.TypeWorkerToken: {
        const r = req as protocol.WorkerTokenReq;
        handleWorkerToken(this, conn, enc, r);
        return;
      }
      case protocol.TypeWorkerTokenValidate: {
        const r = req as protocol.WorkerTokenValidateReq;
        handleWorkerTokenValidate(this, enc, r);
        return;
      }
      case protocol.TypeWorkerAsk: {
        const r = req as protocol.WorkerAskReq;
        handleWorkerAsk(this, conn, enc, r);
        return;
      }
      case protocol.TypeIndexTurn: {
        const r = req as protocol.IndexTurnReq;
        await handleIndexTurn(this, conn, enc, r);
        return;
      }
      case protocol.TypeSupervisorEvent: {
        const r = req as protocol.SupervisorEventReq;
        await handleSupervisorEvent(this, enc, r);
        return;
      }

      case protocol.TypeRolesList: {
        handleRolesList(this, enc);
        return;
      }

      case protocol.TypeToolCall: {
        const r = req as protocol.ToolCallReq;
        handleToolCall(this, conn, enc, r.tool, r.args, r.liveState, r.token);
        return;
      }
      case protocol.TypeToolDelete: {
        const r = req as protocol.ToolDeleteReq;
        handleToolDelete(this, enc, r.tool);
        return;
      }
      case protocol.TypeToolVersions: {
        const r = req as protocol.ToolVersionsReq;
        handleToolVersions(this, enc, r.tool);
        return;
      }
      case protocol.TypeToolRestore: {
        const r = req as protocol.ToolRestoreReq;
        handleToolRestore(this, enc, r.tool, r.version);
        return;
      }
      case protocol.TypeWasmTools: {
        const r = req as protocol.WasmToolsReq;
        await handleWasmTools(this, signal, enc, r);
        return;
      }

      case protocol.TypeListNotifications: {
        const r = req as protocol.ListNotificationsReq;
        handleListNotifications(this, enc, r.all);
        return;
      }

      case protocol.TypeWorkflowStop: {
        const r = req as protocol.WorkflowStopReq;
        if (this.store === null) {
          enc.encode(protocol.newErrorMsg("workflow stop not available"));
          return;
        }
        try {
          this.store.workflowCancel(r.id);
          enc.encode(protocol.newTextMsg(protocol.TypeWorkflowStop, "stopped"));
        } catch (err) {
          enc.encode(protocol.newErrorMsg(errorMessage(err)));
        }
        return;
      }

      case protocol.TypeWorkflowFail: {
        const r = req as protocol.WorkflowFailReq;
        if (this.store === null) {
          enc.encode(protocol.newErrorMsg("workflow fail not available"));
          return;
        }
        try {
          this.store.workflowFail(r.id, r.all);
          enc.encode(protocol.newTextMsg(protocol.TypeWorkflowFail, "failed"));
        } catch (err) {
          enc.encode(protocol.newErrorMsg(errorMessage(err)));
        }
        return;
      }

      case protocol.TypePluginCall: {
        const r = req as protocol.PluginCallReq;
        await handlePluginCall(this, signal, conn, enc, r.tool, r.args);
        return;
      }

      case protocol.TypeHumanInputAnswer: {
        const r = req as protocol.HumanAnswerReq;
        handleHumanAnswer(this, enc, r);
        return;
      }

      case protocol.TypeGoalCreate: {
        const r = req as protocol.GoalCreateReq;
        await handleGoalCreate(this, signal, enc, r);
        return;
      }

      case protocol.TypeGoalDelete: {
        const r = req as protocol.GoalDeleteReq;
        await handleGoalDelete(this, signal, enc, r.id);
        return;
      }

      case protocol.TypeGoalSetStatus: {
        const r = req as protocol.GoalSetStatusReq;
        handleGoalSetStatus(this, enc, r);
        return;
      }

      case protocol.TypeGoalUpdate: {
        const r = req as protocol.GoalUpdateReq;
        await handleGoalUpdate(this, signal, enc, r);
        return;
      }

      case protocol.TypeSkillGet: {
        const r = req as protocol.SkillGetReq;
        handleSkillGet(this, enc, r.name);
        return;
      }
      case protocol.TypeSkillCreate: {
        const r = req as protocol.SkillCreateReq;
        handleSkillCreate(this, enc, r);
        return;
      }
      case protocol.TypeSkillUpdate: {
        const r = req as protocol.SkillUpdateReq;
        handleSkillUpdate(this, enc, r.id, r.patch);
        return;
      }
      case protocol.TypeSkillDelete: {
        const r = req as protocol.SkillDeleteReq;
        handleSkillDelete(this, enc, r.id);
        return;
      }
      case protocol.TypeMemoryGet: {
        const r = req as protocol.MemoryGetReq;
        handleMemoryGet(this, enc, r.key);
        return;
      }
      case protocol.TypeMemorySet: {
        const r = req as protocol.MemorySetReq;
        handleMemorySet(this, enc, r.key, r.value);
        return;
      }
      case protocol.TypeMemoryDelete: {
        const r = req as protocol.MemoryDeleteReq;
        handleMemoryDelete(this, enc, r.key);
        return;
      }

      case protocol.TypeBackup: {
        const r = req as protocol.BackupReq;
        await handleBackup(this, enc, r);
        return;
      }

      case protocol.TypeWorkspace: {
        const r = req as protocol.WorkspaceReq;
        await handleWorkspace(this, enc, r);
        return;
      }

      case protocol.TypeDatabase: {
        const r = req as protocol.DatabaseReq;
        await handleDatabase(this, signal, enc, r);
        return;
      }

      case protocol.TypeSessionHistory: {
        const r = req as protocol.SessionHistoryReq;
        await handleSessionHistory(this, enc, r.agentID);
        return;
      }

      case protocol.TypeSessionEvents: {
        const r = req as protocol.SessionEventsReq;
        await handleSessionEvents(this, enc, r.agentID, r.turn);
        return;
      }

      case protocol.TypeWatch: {
        const r = req as protocol.WatchReq;
        // Terminal: the watch owns the connection until it ends, then closes it.
        await watch(this, signal, conn, enc, r.agentID);
        return;
      }

      case protocol.TypeTurnCancel: {
        const r = req as protocol.TurnCancelReq;
        handleTurnCancel(this, enc, r.agentID);
        return;
      }

      case protocol.TypeJournalFollow: {
        const r = req as protocol.JournalFollowReq;
        // Terminal, like watch.
        await this.followJournal(signal, conn, enc, r.after, r.tail);
        return;
      }

      // The field-less verbs. They share one request type, so the inner switch is
      // on which verb rather than on which shape — there is only one shape.
      case protocol.TypeStatus:
      case protocol.TypeConfig:
      case protocol.TypeSelfModel:
      case protocol.TypeMemoryList:
      case protocol.TypeListGoals:
      case protocol.TypeListWorkflows:
      case protocol.TypeListTools:
      case protocol.TypeListSkills:
      case protocol.TypePluginsList:
      case protocol.TypeSessionsList:
      case protocol.TypeProcessList:
      case protocol.TypeToolsList:
      case protocol.TypeToolsReload:
      case protocol.TypeGrantsList:
      case protocol.TypeListHumanRequests: {
        const r = req as protocol.QueryReq;
        switch (r.kind) {
          case protocol.TypeStatus:
            await handleStatus(this, enc);
            break;
          case protocol.TypeConfig:
            handleConfig(this, enc);
            break;
          case protocol.TypeSelfModel:
            handleSelfModel(this, enc);
            break;
          case protocol.TypeMemoryList:
            handleMemoryList(this, enc);
            break;
          case protocol.TypeListGoals:
            handleListGoals(this, enc);
            break;
          case protocol.TypeListWorkflows:
            handleListWorkflows(this, enc);
            break;
          case protocol.TypeListTools:
            handleListTools(this, enc);
            break;
          case protocol.TypeListSkills:
            handleListSkills(this, enc);
            break;
          case protocol.TypePluginsList:
            handlePluginsList(this, enc);
            break;
          case protocol.TypeSessionsList:
            handleSessionsList(this, enc);
            break;
          case protocol.TypeProcessList:
            handleProcessList(this, enc);
            break;
          case protocol.TypeToolsList:
            handleToolsList(this, enc);
            break;
          case protocol.TypeToolsReload:
            handleToolsReload(this, enc);
            break;
          case protocol.TypeGrantsList:
            handleGrantsList(this, enc);
            break;
          case protocol.TypeListHumanRequests:
            this.handleListHumanRequests(enc);
            break;
        }
        return;
      }

      case protocol.TypeGrantsDecide: {
        const r = req as protocol.GrantsDecideReq;
        handleGrantsDecide(this, enc, r);
        return;
      }
    }
  }

  // ConfigureMemory stores the memory backend used by goal, reflection, and workflow handlers.
  // When the backend is an agentStoreRouter (per-agent layout, adr/agents-concept.md
  // A4), the registry store is kept aside for the concrete-memory-Store call sites.
  configureMemory(store: queryBackend | null): void {
    this.store = store;
    const withRegistry = store as { registryStore?: () => MemoryStore } | null;
    if (withRegistry && typeof withRegistry.registryStore === "function") {
      this.registry = withRegistry.registryStore();
    }
  }

  // ConfigureRoles wires the role registry so operator board writes can admit a
  // task-named role the same way board_post does (adr/agents-concept.md A6,
  // Q16/Q18).
  configureRoles(r: RoleRegistry | null): void {
    this.roles = r;
  }

  // ConfigureHITL wires the human-in-the-loop coordinator used to route
  // human_input_answer messages and resolve session interactivity on attach.
  configureHITL(h: HITL | null): void {
    this.hitl = h;
  }

  // isInteractive reports whether agentID was started as an interactive session.
  // Defaults to false when no HITL coordinator is configured (e.g. in tests).
  isInteractive(agentID: string): boolean {
    if (this.hitl === null) {
      return false;
    }
    try {
      return this.hitl.isInteractive(agentID);
    } catch (err) {
      log.warn("interactive lookup failed", "agent_id", agentID, "err", err);
      return false;
    }
  }

  // AddSubscriber registers an optional journal subscriber (adr/reactive-events.md).
  // Subscribers are hosted off the turn path and started by Start; a null store
  // (unconfigured) makes this a no-op. Call before Start.
  addSubscriber(h: SubscribeHandler): void {
    if (this.store === null) {
      log.warn("cannot add subscriber without a configured store", "subscriber", h.id());
      return;
    }
    // Adapt queryBackend to subscribe.Store: the memory store returns null for
    // an empty read where subscribe.Store wants a (possibly empty) array.
    const store = this.store;
    const sub = newSubscription(
      {
        sessionEventsAfter: (afterSeq, limit) => store.sessionEventsAfter(afterSeq, limit) ?? [],
        eventCursorGet: (subscriberID) => store.eventCursorGet(subscriberID),
        eventCursorSet: (subscriberID, seq) => store.eventCursorSet(subscriberID, seq),
      },
      h,
    );
    // Go appends under d.mu.Lock; a synchronous push is atomic in JS.
    this.subs.push(sub);
  }

  // NotifySubscribers wakes every registered subscriber to drain. Wired to the
  // event sink's flush so subscribers react promptly to newly journaled events.
  // Safe from any goroutine.
  notifySubscribers(): void {
    for (const s of this.subs) {
      s.notify();
    }
  }

  // startSubscribers launches each registered subscriber's run loop.
  private startSubscribers(signal: AbortSignal | undefined): void {
    for (const s of this.subs) {
      void s.run(signal);
    }
  }

  // ConfigurePlugins stores the plugin manager used by tool listing and direct plugin calls.
  configurePlugins(mgr: PluginManager): void {
    this.mgr = mgr;
  }

  // WakeAgent runs a turn on agentID now, with text as its input — the delivery
  // half of a condition trigger (docs/scheduling.md).
  //
  // It reports whether the agent took it. A session that is not running cannot be
  // woken, and one that is mid-turn declines: both are cases where the honest
  // answer is "not now" rather than a queue, since a predicate's finding is about
  // the world rather than about a request that must not be lost. The caller falls
  // back to the human feed, so a refusal is never a dropped finding.
  wakeAgent(agentID: string, text: string, depth: number): boolean {
    // Go takes d.mu.RLock; a synchronous record read is atomic in JS.
    const w = this.sessions[agentID];
    if (w === undefined) {
      return false;
    }
    return w.wake(text, depth);
  }

  // ConfigureStandingTools stores the standing-run driver so the operator surface
  // (standing_list / standing_show / standing_control) can reach it. Null leaves
  // those messages answering that no standing tools exist here.
  configureStandingTools(r: StandingRunner | null): void {
    this.standing = r;
  }

  // ConfigureWorkspace gives the daemon [workspace].root, which a piped turn's
  // write guard checks paths against (pipedTurn).
  configureWorkspace(root: string): void {
    this.workspaceRoot = root;
  }

  // ConfigureDatabase gives the daemon the database, which the operator reads
  // and edits through the database message.
  configureDatabase(db: SQLDB | null): void {
    this.database = db;
  }

  // ConfigureConfigView gives the daemon its configuration as the operator may
  // see it: TOML with credentials hidden (config.Config.RedactedTOML).
  configureConfigView(toml: string): void {
    this.configView = toml;
  }

  // ConfigureWasmTools sets the memory cap for operator sandboxed tool test-runs
  // (adr/wasm-agent-tools.md §6); mirrors [agents].max_memory_mb.
  configureWasmTools(maxMemoryMB: number): void {
    this.wasmToolMaxMemoryMB = maxMemoryMB;
  }

  // ConfigureModel names the LLM the daemon calls, for its status.
  configureModel(provider: string, model: string): void {
    this.llmProvider = provider;
    this.llmModel = model;
  }

  // ConfigureEmbedder wires the embedder behind the index_turn verb
  // (adr/agent-processes.md P4: the indexer child embeds daemon-side, so embedding
  // credentials never leave the daemon).
  configureEmbedder(e: Embedder | null): void {
    this.embedder = e;
  }

  // ConfigureCapabilities installs the capability surface behind `grants_list` and
  // `grants_decide`. Null leaves those messages answering that no store is present.
  configureCapabilities(s: CapabilityService | null): void {
    this.grants = s;
  }

  // Capabilities exposes the capability surface so the API server can serve the same
  // decision path the CLI and the API use rather than reimplementing it.
  capabilities(): CapabilityService | null {
    return this.grants;
  }

  // ConfigureCoreTools stores the dispatcher carrying the core-intercepted tools
  // (memory/file/skill/doc — the ones handled in-process rather than by a
  // subprocess plugin) so `plugin_call` can reach them. `list_tools` advertises
  // them under the `core` plugin, so without this a client can see them but not
  // call them. Passing null leaves plugin_call plugin-only.
  configureCoreTools(disp: Dispatcher | null): void {
    this.core = disp;
  }

  // --- journal_follow.go, defined here as thin wrappers so journal_follow.ts
  // never needs the Daemon class value at module scope (it would hit a TDZ
  // error under the daemon ↔ journal_follow import cycle). ---

  // JournalWritten wakes the journal's followers. The store calls it after every
  // journal write (memory Store.onJournal); it never blocks and takes no daemon
  // lock, so it is safe from inside any handler.
  journalWritten(): void {
    daemonJournalWritten(this);
  }

  // followJournal sends the journal to conn from where followStart says until
  // the client hangs up or the daemon shuts down. It owns conn and closes it on
  // return, as watch does.
  private async followJournal(signal: AbortSignal | undefined, conn: Socket, enc: MsgEncoder, after: number, tail: number): Promise<void> {
    await daemonFollowJournal(this, signal, conn, enc, after, tail);
  }

  // handleListHumanRequests returns the ask_human questions still waiting.
  private handleListHumanRequests(enc: MsgEncoder): void {
    daemonHandleListHumanRequests(this, enc);
  }

  // --- instance_name.go, same wrapper pattern. ---

  // ResolveInstanceName determines this daemon's display name and applies it via
  // setInstanceName. See instance_name.ts for the precedence rules.
  resolveInstanceName(signal: AbortSignal | undefined, configName: string, store: InstanceNameStore | null, provider: Provider | null): void {
    daemonResolveInstanceName(this, signal, configName, store, provider);
  }
}

// New creates a Daemon whose sessions a builds. ckpt may be null, which
// disables persistence.
export function newDaemon(socketPath: string, a: Agent, ckpt: CheckpointStore | null): Daemon {
  return new Daemon(socketPath, a, ckpt);
}

// newUUID returns a random UUID v4.
export function newUUID(): string {
  return randomUUID();
}
