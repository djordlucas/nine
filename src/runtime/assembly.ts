// Port of internal/runtime/assembly.go.
//
// Assembly is the wired-but-not-started daemon core shared by the production
// entrypoint (cmd/nine/daemon.go) and the in-process eval harness
// (tests/evals/runner/harness.go). Both construct the same stores, supervisor,
// self-model assembler, agent builder, daemon, and event sink over an injected
// store / plugin manager / provider queue; assemble centralizes that wiring so
// the harness cannot silently drift from production (docs/evals.md §5).
//
// assemble deliberately does NOT perform the production-only bootstrap the
// harness omits by design — resume, standing agents, self-reflection,
// journal/workflow scrub, instance-name resolution, or out-of-band subscribers.
// Those stay in cmd/nine/daemon.go and run against the returned Assembly.
//
// assemble is async where Go is sync because the ported memory layer opens
// databases asynchronously (migrateToAgentStores).
import type { Dispatcher } from "../agent/dispatcher.js";
import type { WorkspaceBackend } from "../agent/workspace.js";
import type { CapabilityRequester } from "../agent/register_subagents.js";
import type { SQLReader } from "../agent/register_sql.js";
import type { Store as MemoryStore } from "../memory/db.js";
import { DefaultAgentID, type AgentStores } from "../memory/agent_stores.js";
import { migrateToAgentStores } from "../memory/migrate_agents.js";
import path from "node:path";
import { installEventSeqAllocator } from "../memory/events.js";
import type { SessionEvent } from "../memory/events.js";
import { newID } from "../memory/workflows.js";
import { type BoardConfig, type BudgetConfig, budgetOrDefault, maxQueuedOrDefault, type NotificationSinkConfig } from "../config/config.js";
import type { Embedder } from "../embed/embedder.js";
import type { Queue } from "../llm/index.js";
import { newDispatcher, sinksFromConfig, type Sink } from "../notify/notify.js";
import { Manager as PluginManager } from "../plugin/manager.js";
import { newAssembler, type Assembler } from "../selfmodel/assembler.js";
import { DB as SQLDB } from "../sqldb/sqldb.js";
import type { Handler as SubscribeHandler } from "../subscribe/subscribe.js";
import { log } from "../util/logger.js";

// Sibling files ported concurrently; TS2307 (and missing-export errors) for
// the ones that have not landed yet are expected.
import { InternalAgent } from "./agents.js";
import { newAgentStoreRouter, type agentStoreRouter } from "./agent_stores.js";
import { AgentBuilder, type LoopConfig } from "./builder.js";
import { boardControl, sessionControl } from "./board_control.js";
import { newCapabilityRequester, newCapabilityService } from "./capability_service.js";
import { newDaemon, type Daemon, type LoopFactory } from "./daemon.js";
import type { WorkerSpawner } from "./handlers_worker.js";
import { type EventSink, newSQLEventSink, type sessionEventStore } from "./eventsink.js";
import type { HITL } from "./hitl.js";
import type { JobWaiters } from "./job_waiters.js";
import { type ProcessToolCaller } from "./liveprog.js";
import { modelProcesses } from "./process_control.js";
import { seedSkills, seedUserSkills } from "./skills_seed.js";
import { migrateSkillsToAgentStores } from "./skills_agent_migration.js";
import { migrateBoardsToAgentStores } from "./board_agent_migration.js";
import { migrateProcessesToAgentStores } from "./processes_agent_migration.js";
import { migrateJournalToAgentStores } from "./journal_agent_migration.js";
import { provisionStockLoops } from "./loop_blob.js";
import { migrateWorkspaceBaselines, workspaceAccessFor } from "./agent_workspace.js";
import { migrateAgentVersionsToAgentStores, reconcileAgentIdentities } from "./agent_identity.js";
import { newStandingRunner, type StandingRunner } from "./standing_tools.js";
import { newStores, SQLCheckpointStore } from "./store.js";
import { newSupervisor, type Reactions, type Supervisor, type SupervisorStore } from "./supervisor.js";
import type { ProcessSessions } from "./process_live.js";
import type { ProcessBackend } from "./goal_session.js";

// Methods that wasm_subagent.ts / reflect_agent.ts (not yet landed) attach to
// AgentBuilder's prototype without augmenting the class type, so call them
// through this structural view.
interface builderProto {
  setWorkerSpawner(sp: WorkerSpawner): void;
  workerDispatcher(agentID: string, roleName: string, parentID: string): Dispatcher;
  spawnReflection(signal: AbortSignal | undefined, parentID: string, intervalMs: number): Promise<void> | void;
}

// Assembly is the wired-but-not-started daemon core.
export class Assembly {
  daemon: Daemon;
  builder: AgentBuilder;
  supervisor: Supervisor;
  assembler: Assembler;
  eventSink: EventSink;
  // Core is the dispatcher the daemon's plugin_call path and the process
  // runner's tool caller share; tests can register fixture tools on it.
  core: Dispatcher;
  // Processes runs every process (null when there is no store).
  processes: StandingRunner | null;
  // StoreRouter is the per-agent store router (null under the single-store
  // layout). Callers that reconcile or read process and goal rows at boot
  // (reconcileProcesses, standing agents, genesis) pass it in place of the
  // registry store so rows land in the owning agent's database (§1).
  storeRouter: agentStoreRouter | null;

  // P4 worker seam (adr/agent-processes.md P4): how the supervisor consumer
  // and the related-session indexer run — in-process or as children of
  // WorkerBin. StartSupervisor/StartIndexer encapsulate the choice so
  // production and the eval harness share it.
  store: MemoryStore;
  embedder: Embedder | null;
  socketPath: string;
  workerBin: string;
  relatedSessions: boolean;
  supervisorProcess: boolean;
  indexerProcess: boolean;

  constructor(init: {
    daemon: Daemon;
    builder: AgentBuilder;
    supervisor: Supervisor;
    assembler: Assembler;
    eventSink: EventSink;
    core: Dispatcher;
    processes: StandingRunner | null;
    storeRouter: agentStoreRouter | null;
    store: MemoryStore;
    embedder: Embedder | null;
    socketPath: string;
    workerBin: string;
    relatedSessions: boolean;
    supervisorProcess: boolean;
    indexerProcess: boolean;
  }) {
    this.daemon = init.daemon;
    this.builder = init.builder;
    this.supervisor = init.supervisor;
    this.assembler = init.assembler;
    this.eventSink = init.eventSink;
    this.core = init.core;
    this.processes = init.processes;
    this.storeRouter = init.storeRouter;
    this.store = init.store;
    this.embedder = init.embedder;
    this.socketPath = init.socketPath;
    this.workerBin = init.workerBin;
    this.relatedSessions = init.relatedSessions;
    this.supervisorProcess = init.supervisorProcess;
    this.indexerProcess = init.indexerProcess;
  }
}

// AssemblyConfig carries the inputs to assemble. Values the production daemon and
// the eval harness legitimately source differently (nine.toml vs. an eval Case)
// are fields here; the wiring that must stay identical between the two lives in
// assemble. See LoopConfig and AgentBuilderConfig (builder.ts) for the
// behavioral knobs.
export interface AssemblyConfig {
  socketPath: string;
  store: MemoryStore;
  // AgentStores, when set, is the per-agent layout (adr/agents-concept.md A4):
  // store is its registry db, and agentStores provides the per-agent dbs. The
  // daemon's query backend becomes a router over them.
  agentStores: AgentStores | null;
  plugins: PluginManager;
  embedder: Embedder | null;

  // Loop / builder behavior.
  contextBudget: number;
  // MaxTokens caps one reply of an agent loop's call ([llm] max_tokens);
  // 0 keeps the builder's default.
  maxTokens: number;
  systemPrompt: string;

  // Runtime describes where the daemon is running (config.RuntimeLabel), shown
  // to the model in the self-model's Environment block. Empty omits the line —
  // which is what the eval harness wants, since a case's environment is the
  // harness's, not the operator's.
  runtime: string;
  relatedSessions: boolean;
  surfaceMemories: boolean;
  // MaxToolOutputTokens mirrors [tools] max_output_tokens; 0 keeps the default.
  maxToolOutputTokens: number;
  // ToolExposition, ResidentTools, PromotedBudget, HybridPicks and ToolTopN
  // mirror [context]. contextMode is its mode: the daemon default context-
  // management mode for agents that do not set their own.
  contextMode: string;
  toolExposition: string;
  residentTools: string[];
  promotedBudget: number;
  hybridPicks: number;
  toolTopN: number;
  // MaxJobsPerConversation mirrors [plugins] max_jobs_per_conversation; 0 default.
  maxJobsPerConversation: number;
  // MaxJobsTotal mirrors [plugins] max_jobs_total; 0 default.
  maxJobsTotal: number;
  // JobWaiters is shared with the job sweeper so job_wait blocks on completion
  // signals rather than polling. Production passes one; the harness leaves it null.
  jobWaiters: JobWaiters | null;
  queue: Queue | null;
  taskTimeoutSeconds: number;
  hitl: HITL | null;
  approvalTools: string[];
  // Workspace is the index over [workspace].root, or null when unset.
  workspace: WorkspaceBackend | null;
  // WorkspaceRoot is [workspace].root itself, for the ref resolver.
  workspaceRoot: string;
  gateSubAgents: boolean;
  planApproval: string;
  planMode: string;
  defaultLeafRole: string;
  maxDelegationDepth: number;
  // WasmRunnerBin is the nine-wasm-runner binary exec'd for wasm spawns;
  // empty means "<nine binary dir>/nine-wasm-runner". WasmAgentModule is the
  // agent module passed to the runner; empty means
  // "<nine binary dir>/agent-wasip1.wasm".
  wasmRunnerBin: string;
  wasmAgentModule: string;
  // WorkerMaxMemoryMB mirrors [agents].max_memory_mb.
  workerMaxMemoryMB: number;
  // WorkerBin is the nine binary exec'd for P4 worker children
  // (supervisor-worker, indexer-worker) and agent-worker children when
  // SpawnAgentsAsProcess is set; empty means process.execPath. The eval
  // harness points it at NINE_BINARY (the test binary has no subcommands).
  workerBin: string;
  // SelfReflectionIntervalMs is [daemon].self_reflection in milliseconds (Go
  // time.Duration): the per-session reflection cadence. 0 means off.
  // Reflection runs as a child agent per session (reflect_agent.go), not as
  // one global process.
  selfReflectionIntervalMs: number;
  // SupervisorProcess mirrors [daemon].supervisor_process (P4): the
  // supervisor's consumer runs as a `nine supervisor-worker` child instead
  // of in-process.
  supervisorProcess: boolean;
  // IndexerProcess mirrors [daemon].related_sessions_index_process (P4): the
  // related-session indexer runs as a `nine indexer-worker` child instead of
  // an in-process subscriber.
  indexerProcess: boolean;
  // NotificationSinks mirrors [notifications] sink blocks (F-e): the
  // human-facing feed is also pushed to these outbound sinks.
  notificationSinks: NotificationSinkConfig[];
  maxRunning: number; // [processes] max_running
  // ProcessBudget is [processes] budget; zero fields take the defaults.
  processBudget: BudgetConfig;
  // MaxDepth is [processes] max_depth; <= 0 is the default.
  maxDepth: number;
  // Board is the [board] table (adr/orchestrator-board.md §2.4); zero fields
  // take the defaults.
  board: BoardConfig;
  // Database is the database: written by live processes through nine:sql,
  // read through sql_query. Null leaves both out.
  database: SQLDB | null;
  // JobMinDelayMs and JobWorkers bound the process runner's calls, as they do
  // the job sweeper's ([tools] job_min_delay_ms, job_workers); 0 is the default.
  jobMinDelayMs: number;
  jobWorkers: number;

  // RoleFactory optionally decorates the builder's buildForRole before it is
  // handed to the daemon. Production passes null (buildForRole is used as-is);
  // the eval harness passes a wrapper that forces a case's declared role. The
  // argument is the builder's own buildForRole.
  roleFactory?: ((f: LoopFactory) => LoopFactory) | null;
  // SkillsUserDir is [skills].user_dir: the operator's skill files, provisioned
  // into every agent database as they open (adr/agent-db-consolidation.md §3).
  // "" (the eval harness's zero value) provisions no user skills.
  skillsUserDir?: string;
}

// processToolCaller runs a standing tool's tick: Go builtins through the core
// dispatcher, MCP plugin tools through the plugin manager.
export class processToolCaller implements ProcessToolCaller {
  constructor(
    private readonly core: Dispatcher | null,
    private readonly mgr: PluginManager | null,
  ) {}

  // callProcessTool implements ProcessToolCaller.
  async callProcessTool(signal: AbortSignal | undefined, tool: string, args: unknown): Promise<string> {
    if (this.core !== null && this.core.has(tool)) {
      const cr = await this.core.dispatch(signal, tool, args);
      return cr.output;
    }
    if (this.mgr !== null) {
      for (const p of await this.mgr.running()) {
        for (const t of p.tools) {
          if (t.name === tool) {
            const cr = await this.mgr.call(signal, p, tool, args);
            return cr.output;
          }
        }
      }
    }
    throw new Error(`unknown tool: ${tool}`);
  }
}

// sqlReader is sql_query's view of the database.
export class sqlReader implements SQLReader {
  constructor(private readonly db: SQLDB) {}

  query(signal: AbortSignal | undefined, q: string, ...args: unknown[]): Promise<unknown> {
    return this.db.query(signal, q, ...args);
  }
}

// Assemble builds and wires the daemon core from c and returns it stopped. The
// caller starts the supervisor and the daemon, and (in production) layers on the
// bootstrap Assembly documents as intentionally omitted.
export async function assemble(c: AssemblyConfig): Promise<Assembly> {
  const [ckpt, notif, notifAdd] = newStores(c.store);

  // The human-facing notification feed. Shared by notify_user and by a capability
  // request, which is the one message an operator must see even though no session
  // of theirs produced it.
  const notifyUser = (agentID: string, text: string): void => {
    try {
      c.store.userNotificationCreate(newID(), agentID, text);
    } catch (err) {
      log.warn("post user notification", "agent_id", agentID, "err", err);
    }
  };

  const supervisor = newSupervisor(64);
  // Adapt the journal store to SupervisorStore: its journal reads return null
  // for an empty result where subscribe.Store wants an array. journalBackend
  // starts as the registry and becomes the per-agent router once assemble has
  // built it (§6a): the supervisor's reads and writes must see and reach the
  // agents' own databases, not the registry's copy.
  let journalBackend: MemoryStore | agentStoreRouter = c.store;
  const supStore: SupervisorStore = {
    sessionEventsAppend: (evs) => {
      journalBackend.sessionEventsAppend(evs);
    },
    sessionEventsAfter: (afterSeq, limit) => journalBackend.sessionEventsAfter(afterSeq, limit) ?? [],
    eventCursorGet: (subscriberID) => c.store.eventCursorGet(subscriberID),
    eventCursorSet: (subscriberID, seq) => {
      c.store.eventCursorSet(subscriberID, seq);
    },
  };
  supervisor.attach(supStore);

  // The assembler reads the running-tool list synchronously on each turn, but
  // the plugin manager's listRunning is async in this port (it takes the
  // manager lock), so serve the last resolved snapshot and kick a refresh on
  // every read.
  let toolNames: string[] = [];
  void c.plugins.listRunning().then(
    (n) => {
      toolNames = n;
    },
    () => {},
  );
  const getTools = (): string[] => {
    void c.plugins.listRunning().then(
      (n) => {
        toolNames = n;
      },
      () => {},
    );
    return toolNames;
  };

  const assembler = newAssembler(c.store, c.embedder, getTools, c.runtime);

  const loop: LoopConfig = {
    mgr: c.plugins,
    embedder: c.embedder,
    memory: c.store,
    contextBudget: c.contextBudget,
    contextMode: c.contextMode,
    maxTokens: c.maxTokens,
    systemPrompt: c.systemPrompt,
    assembler,
    relatedSessions: c.relatedSessions,
    surfaceMemories: c.surfaceMemories,
    maxToolOutputTokens: c.maxToolOutputTokens,
    maxJobsPerConversation: c.maxJobsPerConversation,
    maxJobsTotal: c.maxJobsTotal,
    jobWaiters: c.jobWaiters,
    workspace: c.workspace,
    workspaceRoot: c.workspaceRoot,
    toolExposition: c.toolExposition,
    residentTools: c.residentTools,
    promotedBudget: c.promotedBudget,
    hybridPicks: c.hybridPicks,
    toolTopN: c.toolTopN,
  };

  const builder = new AgentBuilder({    loop,
    initialQueue: c.queue,
    notifAdd,
    notifyUser,
    // The path out of a ceiling refusal (capability_grants.go). Wired from the
    // same store and the same notification feed, so a request an agent makes
    // while nobody is watching still reaches `nine notifications`.
    requestCapability: newCapabilityRequester(c.store, notifyUser),
    capabilities: newCapabilityService(c.store),
    // The §2 authoring rule's held-capability lookup: registry grants (§7a)
    // keyed by agent id, resolved here so the loop tools never touch the
    // registry. Held means granted, and keyed to this agent or unscoped.
    loopGrants: (agentID: string, capability: string): boolean => {
      // A grant row is in force by existing (source: default | config |
      // approved); it is held when keyed to this agent or unscoped.
      const grants = c.store.capabilityGrantList() ?? [];
      return grants.some((g) => g.capability === capability && (g.agent_id === "" || g.agent_id === agentID));
    },
    sup: supervisor,
    taskTimeoutSeconds: c.taskTimeoutSeconds,
    hitl: c.hitl,
    approvalTools: c.approvalTools,
    gateSubAgents: c.gateSubAgents,
    planApproval: c.planApproval,
    planMode: c.planMode,
    defaultLeafRole: c.defaultLeafRole,
    maxDelegationDepth: c.maxDelegationDepth,
    workerMaxMemoryMB: c.workerMaxMemoryMB,
    wasmRunnerBin: c.wasmRunnerBin,
    wasmAgentModule: c.wasmAgentModule,
    // The loop cache lives under the daemon's data dir (§2): a session's
    // agent loop blob is extracted there before the wasm runner executes it.
    // Empty on the single-store layout and in-memory tests: the configured
    // module applies to everyone.
    loopCacheDir: c.agentStores !== null ? path.join(path.dirname(c.store.path()), "loop-cache") : "",
  });

  // The daemon resolves each session's role from its plan profile and passes it
  // to the factory (adr/roles-design.md §6). RoleFactory lets a caller intercept that
  // — the harness forces a case's role before delegating to buildForRole.
  let factory: LoopFactory = (agentID, params) => builder.buildForRole(agentID, params);
  if (c.roleFactory != null) {
    factory = c.roleFactory((agentID, params) => builder.buildForRole(agentID, params));
  }
  const bproto = builder as unknown as builderProto;

  const agent = new InternalAgent();
  agent.build = factory;
  agent.notifications = notif;
  agent.supervisor = supervisor;
  agent.roleInfos = () => builder.roleInfos();

  const daemon = newDaemon(c.socketPath, agent, ckpt);
  // configureSupervisor / setMaxRunning / configureProcesses / spawnGoalSession
  // are installed on Daemon.prototype by goal_session.ts, which augments the
  // Daemon interface for them.
  daemon.configureSupervisor(supervisor); // supervisor_event verb reacts through this (P4 child)

  // Outbound notification sinks (F-e): a journal subscriber over
  // `notification` events, so every feed producer fans out without each
  // caller knowing the sinks.
  if (c.notificationSinks.length > 0) {
    let sinks: Sink[] = [];
    try {
      sinks = sinksFromConfig(c.notificationSinks);
    } catch (err) {
      log.warn("notification sinks disabled", "err", err);
    }
    if (sinks.length > 0) {
      const disp = newDispatcher(sinks);
      // Adapt the notify Dispatcher to subscribe.Handler (handle returns void
      // where the handler protocol wants Error | null).
      const handler: SubscribeHandler = {
        id: () => disp.id(),
        types: () => disp.types(),
        handle: async (signal, ev) => {
          await disp.handle(signal, ev);
          return null;
        },
      };
      daemon.addSubscriber(handler);
    }
  }
  supervisor.setOnPost(() => daemon.journalWritten()); // wake journal followers on supervisor events (P4 child)

  // Supervisor reactions (spec/contracts/supervisor.md R-SUP.3): a stalled
  // goal is paused (its process runner wakes to apply it) and every reaction
  // reaches the operator feed. The dedup key is the journal seq, so the
  // at-least-once redelivery R-SUP.1 allows posts to the feed once.
  const reactions: Reactions = {
    notify: (dedupKey, agentID, text) => {
      let id = dedupKey;
      if (id === "") {
        id = newID();
      }
      try {
        c.store.userNotificationCreate(id, agentID, text);
      } catch (err) {
        log.warn("supervisor notification", "agent_id", agentID, "err", err);
      }
    },
    pauseGoal: (goalID) => {
      const g = c.store.goalGet(goalID);
      if (g === null) {
        throw new Error(`no goal ${goalID}`);
      }
      c.store.goalUpdateStatus(goalID, "paused");
      if (daemon.procWake !== null) {
        daemon.procWake(); // apply the pause to the goal's processes now
      }
      log.info("supervisor paused stalled goal", "goal_id", goalID);
    },
    onAgentCompletes: (agentID) => {
      if (c.selfReflectionIntervalMs <= 0) {
        return;
      }
      // Go: go builder.SpawnReflection(context.Background(), agentID, interval)
      void bproto.spawnReflection(undefined, agentID, c.selfReflectionIntervalMs);
    },
  };
  supervisor.setReactions(reactions);

  // Durable session-event journal (adr/event-log.md): every new session worker
  // writes its full execution trajectory through this async batched sink.
  // Under the per-agent layout the journal is split by origin (§6a): agent
  // events are stored in each agent's own database, daemon events in the
  // registry. The wire's journal follow still carries a single `after` seq
  // cursor (R-PROTO.15), so the daemon assigns seqs daemon-wide from one
  // registry counter (memory/events.ts) and the merged reads order every
  // store's rows on that shared seq.
  let router: agentStoreRouter | null = null;
  let journalStore: sessionEventStore = c.store;
  if (c.agentStores !== null) {
    router = newAgentStoreRouter(c.agentStores);
    journalBackend = router;
    // The daemon-wide journal seq source: one registry counter, primed above
    // the seqs the registry's legacy rows already hold, so the merged journal
    // never reuses a seq (§6a; memory/events.ts). Installed before any agent
    // store opens, because a store's first open seeds skills, which journal.
    {
      const [, latest] = c.store.sessionEventsBounds();
      const [cur, ok] = c.store.get("journal/seq");
      if (!ok || Number(cur) < latest) {
        c.store.set("journal/seq", String(latest));
      }
    }
    installEventSeqAllocator((n: number): number => {
      const [v] = c.store.get("journal/seq");
      const cur = Number(v || "0");
      c.store.set("journal/seq", String(cur + n));
      return cur + 1;
    });
    journalStore = {
      sessionEventsAppend: (evs: SessionEvent[]) => {
        router!.sessionEventsAppend(evs);
      },
    };
    // Skills are agent-scoped (adr/agent-db-consolidation.md §3): every agent
    // database is provisioned with the built-in skills and the operator's
    // [skills].user_dir files on first open — provisioning, then ownership:
    // what a session writes through skill_write lands in its agent's database
    // and no other. A journal write into an agent database rings the daemon's
    // journal bell too, so followers wake on agent events as on registry ones.
    c.agentStores.setOnOpen((st: MemoryStore) => {
      st.onJournal(() => daemon.journalWritten());
      void seedSkills(st, c.embedder).catch((err) => {
        log.warn("seed skills into agent store", "err", err);
      });
      void seedUserSkills(st, c.embedder, c.skillsUserDir ?? "").catch((err) => {
        log.warn("seed user skills into agent store", "err", err);
      });
    });
    try {
      await migrateToAgentStores(c.agentStores);
    } catch (err) {
      log.warn("migrate to per-agent stores failed", "err", err);
    }
    // The pre-agents skills rows move into every agent database, once — the
    // registry copy stops being written afterwards.
    try {
      await migrateSkillsToAgentStores(c.agentStores);
    } catch (err) {
      log.warn("migrate skills to agent stores failed", "err", err);
    }
    // Each agent database gets the daemon's ID when it does not carry one
    // (§7a recognition; an import's file keeps its source daemon's ID until
    // approved), and the agents' version history moves into their databases
    // (§1: it travels with the exported file).
    try {
      await reconcileAgentIdentities(c.agentStores);
    } catch (err) {
      log.warn("reconcile agent identities failed", "err", err);
    }
    try {
      await migrateAgentVersionsToAgentStores(c.agentStores);
    } catch (err) {
      log.warn("migrate agent versions to agent stores failed", "err", err);
    }
    // The registry's legacy board rows move to the owning agents' databases,
    // once (§6): a board and its tasks are the agent's own from here on.
    try {
      await migrateBoardsToAgentStores(c.agentStores);
    } catch (err) {
      log.warn("migrate boards to agent stores failed", "err", err);
    }
    // The registry's legacy processes and goals rows move to the owning
    // agents' databases, once (§1) — before the process runner starts, and
    // clearing the registry copies so no row fires twice under the runner's
    // fan-out.
    try {
      await migrateProcessesToAgentStores(c.agentStores);
    } catch (err) {
      log.warn("migrate processes to agent stores failed", "err", err);
    }
    // The registry's legacy journal rows move to their agents' databases,
    // once (§6a), after the processes and goals they may name. Seqs are
    // copied verbatim; the seq counter is already primed above them.
    try {
      await migrateJournalToAgentStores(c.agentStores);
    } catch (err) {
      log.warn("migrate journal to agent stores failed", "err", err);
    }
    // Every recognized agent is provisioned with the daemon's stock loop
    // blob, once (§2): provenance "daemon build", active, the rollback floor
    // for every later adoption. A build with no agent module provisions
    // nothing and the run-time default keeps applying.
    try {
      await provisionStockLoops(c.agentStores, c.wasmAgentModule);
    } catch (err) {
      log.warn("provision stock loops failed", "err", err);
    }
    // Pre-existing recognized agents get the workspace baseline (§4: shared
    // by default); imports keep nothing until the operator grants (§8).
    try {
      await migrateWorkspaceBaselines(c.agentStores);
    } catch (err) {
      log.warn("migrate workspace baselines failed", "err", err);
    }
    // The default agent's database is the home of the operator's daemon-wide
    // skill surface (the Builder's create/modify and the registry's legacy
    // fallback): open it eagerly so those reads and writes resolve
    // synchronously from the first request on.
    try {
      const def = await c.agentStores.agentStore(DefaultAgentID);
      router.noteOpen(DefaultAgentID, def);
    } catch (err) {
      log.warn("open default agent store", "err", err);
    }
    // Session-scoped rows (checkpoints, names, notifications) route to
    // the session's agent db; the registry stays the fallback for ids the
    // index does not know.
    const resolve = (id: string): MemoryStore => {
      try {
        return router!.storeFor(id);
      } catch {
        return c.store;
      }
    };
    if (ckpt instanceof SQLCheckpointStore) {
      ckpt.resolve = resolve;
    }
    // Notifications stay on the registry: they are daemon events — about the
    // operator, not any agent (§6a) — and their writes journal there.
  }
  const sink = newSQLEventSink(journalStore, () => daemon.notifySubscribers());
  // Every journal write, the sink's and the store's own state changes, wakes
  // the daemon's journal followers.
  c.store.onJournal(() => daemon.journalWritten());
  daemon.setEventSink(sink);
  // Sub-agents journal through the same sink under their own IDs, so a
  // delegated sub-agent's trajectory is persisted and `nine trace --sub-agents`
  // can nest it beneath the parent.
  builder.setEventSink(sink);

  // ask_human emits questions onto the asking session's progress stream; the
  // daemon resolves session interactivity for HITL on attach.
  if (c.hitl !== null) {
    c.hitl.setEmit((agentID, msg) => daemon.emitProgress(agentID, msg));
    daemon.configureHITL(c.hitl);
  }

  daemon.setSubAgentLister(() => builder.subAgents());
  bproto.setWorkerSpawner(daemon); // adr/agent-processes.md: [agents].spawn = "process"
  daemon.setWorkerDispatcherFn((agentID, role, parentID) => bproto.workerDispatcher(agentID, role, parentID));
  daemon.setQueueStatFn(() => builder.queueDepth());
  daemon.configureRoles(builder.Roles());
  if (router !== null) {
    daemon.configureMemory(router);
    builder.setAgentMemory((sessionID: string): MemoryStore | null => {
      try {
        return router!.storeFor(sessionID) ?? c.store;
      } catch (err) {
        log.warn("resolve agent store", "session", sessionID, "err", err);
        return c.store;
      }
    });
    // Workspace access is a per-agent capability (§4): a denied agent's loop
    // is built without the workspace, so its file system is its database.
    builder.setWorkspaceAccess((sessionID: string): boolean => workspaceAccessFor(c.agentStores!, sessionID));
  } else {
    daemon.configureMemory(c.store);
    builder.setAgentMemory(() => c.store);
  }
  daemon.configurePlugins(c.plugins);
  const core = builder.coreDispatcher();
  daemon.configureCoreTools(core);
  daemon.configureEmbedder(c.embedder); // index_turn verb, adr/agent-processes.md P4
  daemon.setMaxRunning(c.maxRunning);
  daemon.configureWorkspace(c.workspaceRoot);
  daemon.configureDatabase(c.database);
  daemon.configureWasmTools(c.workerMaxMemoryMB); // operator tool test-runs, adr/wasm-agent-tools.md §6

  // The process runner (adr/process-sessions.md): every process — goal
  // sessions, standing agents, self-reflection, standing tools — runs through
  // it, so production and the eval harness share it; the caller starts it with
  // RunStandingTools. Its store is the router under the per-agent layout: a
  // process's row lives in its agent's database (§1), and every read and write
  // the runner makes resolves through it.
  const processStore: MemoryStore = router !== null ? (router as unknown as MemoryStore) : c.store;
  const runner = newStandingRunner(processStore, c.jobMinDelayMs, c.jobWorkers);
  if (router !== null && runner !== null) {
    // A goal bound to a process lives in the same agent db the process does
    // (§1): the runner's goal binding reads through the router.
    runner.setGoalLookup((id: string) => router!.goalGet(id));
  }
  if (runner !== null) {
    runner.setToolCaller(new processToolCaller(core, c.plugins));
    runner.setWaker(daemon);
    // processTurn is attached to Daemon by genesis.ts/process_live.ts.
    runner.setSessions(daemon as unknown as ProcessSessions);
    // Go SetBudget: r.budget = config.ProcessesConfig{Budget: b}.BudgetOrDefault().
    // (process_budget.ts has not landed yet; the field assignment is the same
    // write its setBudget would do.)
    runner.budget = budgetOrDefault({
      max_running: 0,
      authoritative: false,
      budget: c.processBudget,
      max_depth: 0,
      database: "",
      database_max_mb: 0,
      statement_timeout: "",
      process_roles: null,
    });
    runner.setMaxRunning(c.maxRunning);
    runner.setMaxDepth(c.maxDepth);
    runner.setDatabase(c.database);
  }
  // The generated-tool store and the runner: deleting a tool drops its
  // activity ring, a rewritten process restarts, a failing one rolls back.
  if (c.database !== null) {
    builder.setSQLReader(new sqlReader(c.database));
  }
  if (runner !== null) {
    // Go: if runner != nil — newStandingRunner returns null only with no store.
    builder.setProcessControl(new modelProcesses(runner));
    // Event triggers: a journal subscriber that delivers events to the live
    // processes they trigger (process_events.go).
    daemon.addSubscriber(runner.eventRouter());
  }
  // The board tools (adr/orchestrator-board.md §2.1): store-backed control,
  // granted per role by the builder's filterByRole. Finished posted/detached
  // tasks wake their poster (restricted condition turn, §2.3); a gone poster
  // gets the human feed via the runner's notification path.
  if (c.store !== null) {
    // Boards are agent-owned (§6): every board interaction resolves through
    // the interacting session to its agent's database; there is no daemon-wide
    // board. Transitions still journal to the registry's global journal
    // until the journal itself splits per agent (§6a).
    const bc = new boardControl(
      router !== null ? (sessionID: string) => router.storeFor(sessionID) : c.store,
      c.maxDepth,
      maxQueuedOrDefault(c.board),
      builder.Roles(),
      (agentID, text, depth) => daemon.wakeAgent(agentID, text, depth),
      runner !== null ? (msg: string) => runner.notifyHuman(msg) : null,
      c.store,
    );
    if (runner !== null) {
      runner.setBoard(bc);
      if (router !== null) {
        runner.setBoardStoreResolver((sessionID: string) => router.storeFor(sessionID));
      }
    }
    builder.setBoardControl(bc);
  }
  // agent_stop (§2.4) runs over the daemon's session stop.
  builder.setSessionControl(new sessionControl(daemon));
  daemon.configureStandingTools(runner);
  // The daemon's process backend is the router under the per-agent layout:
  // processes are agent-owned (§1), so every spawn, stop and teardown resolves
  // through the agent databases. The journal the runner writes stays
  // registry-global until §6a splits it.
  daemon.configureProcesses(router !== null ? (router as unknown as ProcessBackend) : c.store, runner !== null ? () => runner.wake() : null);

  // goal_create spawns a background pursue process for each new top-level goal
  // (docs/goal-sessions.md).
  builder.setGoalSessionSpawnFn((signal, goalID, cadence) => daemon.spawnGoalSession(signal, goalID, cadence));
  builder.setEmitProgressFn((agentID, msg) => daemon.emitProgress(agentID, msg));

  return new Assembly({
    daemon,
    builder,
    supervisor,
    assembler,
    eventSink: sink,
    core,
    processes: runner,
    storeRouter: router,
    store: c.store,
    embedder: c.embedder,
    socketPath: c.socketPath,
    workerBin: c.workerBin,
    relatedSessions: c.relatedSessions,
    supervisorProcess: c.supervisorProcess,
    indexerProcess: c.indexerProcess,
  });
}
