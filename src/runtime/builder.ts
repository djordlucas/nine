// Port of internal/runtime/builder.go: the turn-context builder wiring. The
// AgentBuilder owns sub-agent tracking and the role registry and assembles one
// agent.Loop per session (root conversations via buildForRole, sub-agents via
// the spawn path in wasm_subagent.go).
//
// Concurrency notes: context.Context maps to AbortSignal | undefined; goroutines
// become fire-and-forget async calls; sync.Mutex → Mutex from util/mutex.js;
// atomic.Pointer[T] → the local atomicPointer class (Node is single-threaded, so
// a plain field is a faithful swappable reference). plugin.Manager's running()
// is async in this port, but its runningPlugins field is a public snapshot
// mutated only inside synchronous lock callbacks, so reading it directly is the
// synchronous equivalent of Go's Running() and keeps advertised-tool assembly
// usable from the loop's synchronous toolsForTurn callback.

import { Buffer } from "node:buffer";

import type { Embedder } from "../embed/embedder.js";
import * as llm from "../llm/index.js";
import * as ninectx from "../context/index.js";
import { newCalibration, type Calibration } from "../context/index.js";
import { defers } from "../context/deferred.js";
import { withTimeout, toLLMDef } from "../plugin/contract.js";
import { Manager as PluginManager } from "../plugin/manager.js";
import type { Store } from "../memory/db.js";
import type { Agent as MemoryAgent } from "../memory/agents.js";
import { BoardSourceDetached, BoardSourceRunAgent } from "../memory/board.js";
import type { Assembler as selfmodelAssembler } from "../selfmodel/assembler.js";
import { PlanApprovalModeOff, PlanApprovalModeOn } from "../config/config.js";
import * as protocol from "../protocol/index.js";
import { Mutex } from "../util/mutex.js";
import type { Channel } from "../util/channel.js";
import { newDispatcher, ApprovalError, type Dispatcher } from "../agent/dispatcher.js";
import { newLoop, defaultThinkPolicy, type Loop, type PlanDecision } from "../agent/loop.js";
import { InterceptedDefs } from "../agent/intercepted.js";
import {
  subAgentDefs,
  registerGapReport,
  registerCapabilityRequest,
  registerRunAgent,
  registerRunAgents,
  type CapabilityRequester,
} from "../agent/register_subagents.js";
import { registerWorkflowTools } from "../agent/register_workflow.js";
import { registerGoalCreate, registerGoalManagement } from "../agent/register_goals.js";
import { registerNotifyUser } from "../agent/register_notify.js";
import { registerAskHuman as registerAskHumanTool, AskHumanDef } from "../agent/register_human.js";
import { registerMemoryTools } from "../agent/register_memory.js";
import { registerShippedTools, ShippedDefs } from "../agent/register_shipped.js";
import { registerSkillTools } from "../agent/register_skills.js";
import { registerLoopTools } from "../agent/register_loop.js";
import { registerDocTools } from "../agent/register_docs.js";
import { registerQueuedTools } from "../agent/register_queued.js";
import { registerJobTools, JobToolNames } from "../agent/register_jobs.js";
import { registerProcessTools, ProcessToolNames, type ProcessControl } from "../agent/register_processes.js";
import { registerBoardTools, BoardToolNames, type BoardControl } from "../agent/register_board.js";
import { registerRoleTools, RoleToolNames, type RoleInfo } from "../agent/register_roles.js";
import { registerSessionTools, AgentStopName, type SessionControl } from "../agent/register_sessions.js";
import { registerSQLTool, SQLToolName, type SQLReader } from "../agent/register_sql.js";
import { registerGoRun, GoRunToolName } from "../agent/register_gorun.js";
import { registerWasmRun, WasmRunToolName } from "../agent/register_wasmrun.js";
import { registerToolSearch, registerDeferredToolSearch, registerToolList, ToolSearchDeferredDef } from "../agent/register_search.js";
import { registerSpillReader } from "../agent/spill_read.js";
import { newPromotions, type Promotions } from "../agent/promotions.js";
import type { SubAgentResult, GoalSessionSpawnFn } from "../agent/types.js";
import type { WorkspaceBackend } from "../agent/workspace.js";
import {
  AnalystRole,
  DefaultMaxDelegationDepth,
  OrchestratorRole,
  newRoleRegistry,
  roleCatalog,
  type Role,
  type RoleRegistry,
  type roleSkillStore,
} from "./roles.js";
import { newUUID, type RoleParams } from "./daemon.js";
import type { CapabilityService } from "./capability_service.js";
import type { EventSink } from "./eventsink.js";
import { EventGapReported, type Event, type Supervisor } from "./supervisor.js";
import type { HITL } from "./hitl.js";
import type { JobWaiters } from "./job_waiters.js";
import { newJobTools, jobsEnrichmentFn } from "./job_tools.js";
import { newJobStarterWithTotal } from "./jobs.js";
import { registerLargeOutput } from "./spill.js";
import { registerLLMCompleteTool } from "./llm_tool.js";
import { newTaint } from "./taint.js";
import { approvalDiff } from "./approval_diff.js";
import { goCompileViaToolset } from "./gorun_compile.js";
import { runWasmOneshot } from "./wasm_oneshot.js";
import { wasmRunDeps, journalToolRun } from "./wasm_tools.js";
import { relatedEnrichmentFn } from "./related_surface.js";
import { composeEnrichment, memoryEnrichmentFn } from "./memory_surface.js";
import { delegationSteering } from "./prompts.js";
import { annotateBuiltin, annotateExternal, defaultResidentTools, pluginToolkit } from "./exposition.js";
import { newRunnerSupervisor, type runnerSupervisor } from "./runner_supervisor.js";
import { reflectionMarks } from "./reflect_agent.js";
import type { WorkerSpawner } from "./handlers_worker.js";
import { log } from "./log.js";

// minSubAgentTimeoutSeconds is the smallest run_agents timeout the caller may
// request. Values below this (including 0/unset) fall back to
// AgentBuilderConfig.taskTimeoutSeconds, since the LLM-supplied default tends
// to be too short for multi-agent research tasks.
export const minSubAgentTimeoutSeconds = 300;

/** atomicPointer is Go's atomic.Pointer[T]: a swappable reference. Node is single-threaded, so a plain field is enough. */
export class atomicPointer<T> {
  private v: T | null = null;
  set(v: T | null): void {
    this.v = v;
  }
  get(): T | null {
    return this.v;
  }
}

/** LoopConfig holds the static infrastructure shared across all loops built by an AgentBuilder. Internal struct, so fields are camelCase. */
export interface LoopConfig {
  // Plugin infrastructure
  mgr: PluginManager | null;

  // AI infrastructure
  embedder: Embedder | null;
  memory: Store | null;
  contextBudget: number;
  // contextMode is the daemon default for an agent's context-management
  // mode ([context] mode; "trim" or "compact"). An agent's own setting
  // overrides it. Empty means trim.
  contextMode: string;
  // maxTokens caps one reply of each agent loop's call ([llm] max_tokens).
  // 0 keeps defaultMaxReplyTokens.
  maxTokens: number;
  systemPrompt: string;
  assembler: selfmodelAssembler | null;
  // relatedSessions mirrors [daemon] related_sessions_index: when on (and an
  // embedder is configured), each loop pull-surfaces a recorded related prior
  // session relevant to the current turn (adr/reactive-events.md §5). On by
  // default; the read costs nothing when disabled.
  relatedSessions: boolean;
  // surfaceMemories mirrors [memory] surface_memories: when on (and an embedder
  // is configured), each memory_set is indexed into the shared vector pool and
  // each loop pull-surfaces the stored memories most relevant to the current
  // turn. On by default; the read costs nothing when disabled.
  surfaceMemories: boolean;
  // maxToolOutputTokens mirrors [tools] max_output_tokens: the dispatcher's
  // per-result output cap. 0 keeps agent.DefaultMaxOutputTokens.
  maxToolOutputTokens: number;
  // maxJobsTotal mirrors [plugins] max_jobs_total: the daemon-wide cap across
  // every conversation and both backends. 0 uses DefaultMaxJobsTotal.
  maxJobsTotal: number;
  // maxJobsPerConversation mirrors [plugins] max_jobs_per_conversation: the cap
  // on a conversation's outstanding plugin jobs (docs/plugin-capabilities.md §5).
  // 0 uses DefaultMaxJobsPerConversation.
  maxJobsPerConversation: number;
  // jobWaiters lets job_wait block on the sweeper's completion signal instead of
  // polling (docs/plugin-capabilities.md §5). Shared with the sweeper; null in the
  // eval harness, where job_wait falls back to polling.
  jobWaiters: JobWaiters | null;

  // workspace is the index over the operator's directory, or null when no
  // workspace is configured. It backs list_files and the workspace half of
  // file_search_text.
  workspace: WorkspaceBackend | null;
  // workspaceRoot is [workspace].root, for the ref resolver: a *_ref argument
  // may name a workspace file as well as a spill.
  workspaceRoot: string;

  // toolExposition mirrors [context] tool_exposition: "deferred" advertises a
  // resident set and indexes the rest (adr/deferred-tool-schemas.md), "hybrid"
  // also advertises the best-ranked few of the rest; anything else is ranked.
  toolExposition: string;
  // residentTools mirrors [context] resident_tools: tools a deferred loop keeps
  // resident besides defaultResidentTools.
  residentTools: string[] | null;
  // promotedBudget mirrors [context] promoted_budget; 0 is the default.
  promotedBudget: number;
  // hybridPicks mirrors [context] hybrid_picks; 0 is the default.
  hybridPicks: number;
  // toolTopN mirrors [context] tool_top_n; 0 is the default.
  toolTopN: number;
}

/** AgentBuilderConfig holds the behavioral dependencies layered on top of the loop infrastructure. Keep this small: add new per-loop knobs to LoopConfig, new factory-level behaviors here. Internal struct, so fields are camelCase. */
export interface AgentBuilderConfig {
  loop: LoopConfig;
  initialQueue: llm.Queue | null;
  notifAdd: ((agentID: string, text: string) => void) | null;
  // notifyUser posts a message to the human-facing notification feed for a
  // goal-owning background shell (notify_user tool; docs/predefined-agents.md
  // §5 piece 2). Null disables the tool (e.g. in tests).
  notifyUser: ((agentID: string, text: string) => void) | null;
  // requestCapability builds the capability_request handler for one agent: the
  // path out of a ceiling refusal, where the agent asks an operator to widen the
  // generated tier's ceiling. Null disables the tool (e.g. in tests).
  //
  // It returns a requester per agent rather than taking an agentID, so the
  // closure carries the asking session and the handler cannot name another.
  requestCapability: ((agentID: string) => CapabilityRequester) | null;
  // capabilities is the live grant surface (adr/capability-grants.md); wasm
  // tool→tool calls are gated against it per call (adr/wasm-agent-tools.md §5).
  capabilities: CapabilityService | null;
  sup: Supervisor | null;
  taskTimeoutSeconds: number; // default 1800 (30 min) when 0

  // hitl coordinates ask_human and approval gates for interactive sessions.
  // Null disables human-in-the-loop (e.g. in tests).
  hitl: HITL | null;
  // approvalTools are tool names that require human approval before running,
  // from [hitl].require_approval. Only enforced for loops owned by an
  // interactive session — the session's own, and (per gateSubAgents) the
  // sub-agents it spawns.
  approvalTools: string[];
  // gateSubAgents extends the approvalTools gates into sub-agents spawned by
  // an interactive session, so delegation is not a way around them
  // ([hitl].gate_sub_agents, default on). Sub-agents never get ask_human
  // regardless — only the automatic gates (R-HITL.1/R-HITL.5).
  gateSubAgents: boolean;

  // defaultLeafRole names the role used when a delegation names none
  // (roles.default_leaf; default "executor" — R-ROLE.9).
  defaultLeafRole: string;
  // maxDelegationDepth seeds the depthGuard recursion backstop
  // (roles.max_delegation_depth; default 2 — R-ROLE.6).
  maxDelegationDepth: number;

  // planApproval is the plan-approval mode (off | on | on-risky) from
  // [planning].plan_approval, already defaulted. "off" disables the interactive
  // plan-review checkpoint, "on" always prompts, "on-risky" prompts only when
  // the plan names an approvalTools entry.
  planApproval: string;

  // planMode is the reasoning policy (off | plan-only | always) from
  // [planning].plan_mode, already defaulted. "off" disables native thinking and
  // the analysis pass; "always" thinks on every inner call; "plan-only" is the
  // default plan-then-execute.
  planMode: string;

  // wasmRunnerBin / wasmAgentModule locate the runner binary and the agent
  // module bytes; empty means next to the nine binary.
  wasmRunnerBin: string;
  wasmAgentModule: string;
  // loopGrants is the §2 authoring rule's other half: whether a roster agent
  // holds a capability — registry grants (§7a) resolved by the wiring, so the
  // loop tools never read the registry themselves. Null leaves loop_get and
  // loop_write unregistered.
  loopGrants?: ((agentID: string, capability: string) => boolean) | null;
  // loopCacheDir is the daemon-managed, content-addressed cache a session's
  // agent loop blob is extracted into before the wasm runner executes it
  // (adr/agent-db-consolidation.md §2); unset disables the per-agent loop
  // resolution and the daemon's configured module applies to everyone.
  loopCacheDir?: string;
  // workerMaxMemoryMB is [agents].max_memory_mb: the linear-memory cap for
  // each wasm worker instance in the wasm-runner. 0 sets no cap.
  workerMaxMemoryMB: number;
}

/** AgentBuilder builds configured agent loops. It owns sub-agent tracking and the role registry. Its buildForRole method satisfies the LoopFactory type. */
export class AgentBuilder {
  cfg: AgentBuilderConfig;
  // Go has both the `roles` field and the `Roles()` accessor; sibling files use
  // this.roles.resolveLeaf(…) (field) and builder.roles() (call). The registry
  // object is made callable so both shapes work.
  roles: RoleRegistry & (() => RoleRegistry);
  // calibration is shared by every loop's context builder: how far the token
  // estimate falls short of the provider's count is the model's, not a
  // session's.
  calibration: Calibration;
  queuePtr = new atomicPointer<llm.Queue>();
  goalSpawnFn = new atomicPointer<GoalSessionSpawnFn>();
  processes = new atomicPointer<ProcessControl | null>();
  board = new atomicPointer<BoardControl | null>();
  sessions = new atomicPointer<SessionControl | null>();
  sqlReader = new atomicPointer<SQLReader | null>();
  emitProgress = new atomicPointer<((agentID: string, msg: protocol.Msg) => void) | null>();
  // workerSpawner is the daemon's worker-spawner surface, wired by assembly.
  workerSpawner = new atomicPointer<WorkerSpawner>();
  // workerBin is the nine binary (used for the P4 supervisor/indexer worker
  // children); empty means os.Executable(). SetWorkerBin overrides it for tests.
  workerBin = "";
  // spawnWorkerHook, when set, replaces exec'ing the wasm-runner with a
  // caller-supplied worker starter (eval harness unit tests drive a worker
  // over the real socket without the runner binary). Production never sets
  // it: wasm via the wasm-runner is the only spawn mode.
  spawnWorkerHook:
    | ((socketPath: string, subID: string, role: string, parentID: string) => [stop: () => void, crashCh: Channel<Error>, err: Error | null])
    | null = null;
  // refl is the per-session reflection throttle state (reflect_agent.go).
  refl: reflectionMarks = new reflectionMarks();
  // inProcessSpawn, when set, runs sub-agent loops in-process instead of
  // exec'ing the wasm-runner — a test-only double (setInProcessSpawnForTests).
  // Production never sets it: wasm is the only spawn mode.
  inProcessSpawn = false;

  // sink journals each delegated sub-agent's own execution trajectory under its
  // ID, so `nine trace --sub-agents` can nest it beneath the parent. null = off.
  sink: EventSink | null = null;
  // runners supervises the agent wasm-runner children — one runner process per
  // agent, a supervision loop over the set (adr/wasm-agent-tools.md P2).
  runners: runnerSupervisor;

  // subAgentMu guards activeSubAgents in Go. Every critical section around it is
  // synchronous (no awaits), so in Node the direct array access below is already
  // atomic; the mutex is kept for sibling files that port Go code touching it.
  subAgentMu = new Mutex();
  activeSubAgents: protocol.SubAgentInfo[] = [];

  // agentMemory resolves a session id to the per-agent store its loop should
  // use (adr/agents-concept.md A4); null = the single shared LoopConfig.memory.
  agentMemory: ((sessionID: string) => Store | null) | null = null;
  // workspaceAccess decides, per session, whether the agent it runs from may
  // reach the operator's workspace (adr/agent-db-consolidation.md §4). Null
  // grants it — the single-store layouts and the eval harness.
  workspaceAccess: ((sessionID: string) => boolean) | null = null;

  // toolVecs caches per-tool description embeddings, keyed by the embedded text
  // (name and description), so the context builder can rank tools by relevance
  // to the query. Each distinct description is embedded at most once across all
  // sessions; a generated tool rewritten with a new description gets a new
  // vector rather than its predecessor's.
  toolVecMu = new Mutex();
  toolVecs = new Map<string, number[]>();

  // Methods ported from wasm_subagent.go hang on this class there (the
  // sqldb/browse.ts prototype pattern); declared here so this file type-checks.
  declare runSubAgentWasm: (
    signal: AbortSignal | undefined,
    parentID: string,
    task: string,
    subID: string,
    taskID: string,
    leaf: Role,
    prompt: string,
  ) => Promise<[SubAgentResult, boolean]>;
  declare runSubAgentInProcess: (
    signal: AbortSignal | undefined,
    parentID: string,
    task: string,
    subID: string,
    taskID: string,
    leaf: Role,
    prompt: string,
    gate: gateCtx,
    depthGuard: number,
  ) => Promise<SubAgentResult>;

  constructor(cfg: AgentBuilderConfig) {
    this.cfg = cfg;
    let rs: roleSkillStore | null = null;
    if (cfg.loop.memory != null) {
      rs = cfg.loop.memory as unknown as roleSkillStore;
    }
    const reg = newRoleRegistry(rs, cfg.defaultLeafRole);
    // A callable proxy over the registry: property access forwards to the
    // registry (this.roles.resolveLeaf(…)), and calling it returns the registry
    // (builder.roles()), matching Go's field + Roles() accessor pair.
    this.roles = new Proxy(
      function () {
        return reg;
      },
      {
        get(_t, prop) {
          return Reflect.get(reg, prop);
        },
      },
    ) as unknown as RoleRegistry & (() => RoleRegistry);
    this.calibration = newCalibration();
    this.runners = newRunnerSupervisor();
    this.queuePtr.set(cfg.initialQueue);
  }

  // toolVector returns the cached embedding of a tool's description, computing it
  // once on first use. Returns undefined when no embedder is configured (ranking
  // then degrades to always-include tools plus insertion order under the top-N cap).
  async toolVector(emb: Embedder | null, td: llm.ToolDef): Promise<number[] | undefined> {
    if (emb === null) {
      return undefined;
    }
    const text = td.name + ": " + td.description;
    const hit = await this.toolVecMu.withLock(() => this.toolVecs.get(text));
    if (hit !== undefined) {
      return hit;
    }

    // Embed outside the lock — this may be a network call for a remote embedder.
    // A concurrent miss for the same tool just recomputes; the result is identical.
    let vec: number[];
    try {
      vec = await emb.embed(undefined, text);
    } catch (err) {
      log.debug("embed tool failed", "tool", td.name, "err", err);
      return undefined;
    }

    await this.toolVecMu.withLock(() => {
      this.toolVecs.set(text, vec);
    });
    return vec;
  }

  // toolVectorWarm is the synchronous variant used on the per-turn refresh path
  // (the loop's toolsForTurn must return synchronously): a cache hit fills the
  // vector immediately; a miss kicks off the embed, which lands on this turn's
  // tool object (and the cache) as soon as it resolves — the loop only reads
  // vectors after its own awaits, by which time warm entries are populated.
  private toolVectorWarm(emb: Embedder | null, tw: ninectx.ToolWithVector): void {
    if (emb === null) {
      return;
    }
    const text = tw.tool.name + ": " + tw.tool.description;
    const cached = this.toolVecs.get(text);
    if (cached !== undefined) {
      tw.vector = cached;
      return;
    }
    void this.toolVector(emb, tw.tool).then((v) => {
      if (v !== undefined) {
        tw.vector = v;
      }
    });
  }

  // setAgentMemory installs the per-session store resolver used in the per-agent
  // layout (adr/agents-concept.md A4): build() swaps LoopConfig.memory for the
  // store of the agent the session runs from, so the loop's kv, files, vectors,
  // skills and journal are the agent's own.
  setAgentMemory(fn: (sessionID: string) => Store | null): void {
    this.agentMemory = fn;
  }

  // setWorkspaceAccess installs the per-session workspace capability check
  // (§4): build() strips the workspace from a session whose agent is denied
  // it — the loop then has no workspace tools at all.
  setWorkspaceAccess(fn: (sessionID: string) => boolean): void {
    this.workspaceAccess = fn;
  }

  // Roles exposes the builder's role registry (read-side: Resolve/LeafRoles).
  Roles(): RoleRegistry {
    return this.roles;
  }

  // Build creates a top-level orchestrator loop for agentID — the pre-roles
  // entry point, kept for callers that always want the session-following root.
  // interactive enables human-in-the-loop tools (ask_human, approval gates).
  // (Go's exported Build; kept capitalized because the internal build() already
  // takes the camelCase name.)
  async Build(agentID: string, interactive: boolean): Promise<Loop> {
    return await this.buildForRole(agentID, { role: OrchestratorRole, interactive, ownsGoal: false, process: false, delegates: false, agentID: "" });
  }

  // buildForRole creates a root agent loop for agentID from p. Satisfies
  // LoopFactory. Unknown role names resolve to the default leaf role (R-ROLE.9).
  // p.interactive is effective only for HITL-eligible roles (AND-ed with the
  // role's Interactive flag, adr/roles-design.md §6); p.ownsGoal and p.delegates
  // layer the pursue-shell's goal ownership and delegation opt-in over the
  // resolved role (adr/predefined-agents-design.md §3.1).
  async buildForRole(agentID: string, p: RoleParams): Promise<Loop> {
    // Go Resolve returns a Role value; clone so the mutations below never touch
    // the registry's stored role.
    const role: Role = { ...this.roles.resolve(p.role ?? "") };
    role.interactive = role.interactive && (p.interactive ?? false);
    role.ownsGoal = p.ownsGoal ?? false;
    role.conversation = !(p.process ?? false);
    role.processSession = p.process ?? false;
    role.delegates = role.delegates || (p.delegates ?? false);
    // A root session owns its own gates; sub-agents inherit this owner (subGate).
    const gate = new gateCtx();
    if (role.interactive && this.cfg.hitl != null) {
      gate.owner = agentID;
    }
    // Per-agent bundle resolution (adr/agents-concept.md A3): when the session
    // was run from a stored agent, the agent's skills and self-model scope the
    // loop. An unknown or deleted agent id falls back to the daemon-wide
    // defaults — the conversation still runs under the named role.
    let agentDef: MemoryAgent | null = null;
    if ((p.agentID ?? "") !== "" && this.cfg.loop.memory != null) {
      const [a, ok] = this.cfg.loop.memory.agentGet(p.agentID ?? "");
      if (ok && a != null) {
        agentDef = a;
      }
    }
    return await this.build(agentID, role, this.maxDelegationDepth(), gate, agentDef);
  }

  // roleInfos exposes the role registry for the daemon's roles_list verb and
  // role validation (adr/orchestrator-board.md §2.2.1).
  roleInfos(): RoleInfo[] {
    return this.roles.roleInfos();
  }

  // maxDelegationDepth returns the configured depthGuard seed (R-ROLE.6).
  maxDelegationDepth(): number {
    if (this.cfg.maxDelegationDepth > 0) {
      return this.cfg.maxDelegationDepth;
    }
    return DefaultMaxDelegationDepth;
  }

  // subAgents returns a snapshot of currently-running sub-agents.
  subAgents(): protocol.SubAgentInfo[] {
    return [...this.activeSubAgents];
  }

  // updateQueue atomically replaces the LLM queue used for all new loops.
  updateQueue(q: llm.Queue | null): void {
    this.queuePtr.set(q);
  }

  // queueDepth reports the shared LLM queue's current load (pending, inflight,
  // maxConcurrent), for surfacing back-pressure in daemon status. Zeroes if no
  // queue is configured.
  async queueDepth(): Promise<{ pending: number; inflight: number; maxConcurrent: number }> {
    const q = this.queuePtr.get();
    if (q != null) {
      return await q.depth();
    }
    return { pending: 0, inflight: 0, maxConcurrent: 0 };
  }

  // setGoalSessionSpawnFn registers the function used to spawn background
  // "pursue" sessions for newly-created top-level goals (see
  // docs/goal-sessions.md). Only loops whose role has spawnsGoals are wired
  // with it. Must be called after the daemon is constructed (it depends on the
  // daemon's session registry) and before any conversations are created.
  setGoalSessionSpawnFn(fn: GoalSessionSpawnFn): void {
    this.goalSpawnFn.set(fn);
  }

  // setSQLReader wires sql_query, the database's read tool
  // (adr/process-sessions.md §8). Without it no loop advertises it.
  setSQLReader(r: SQLReader): void {
    this.sqlReader.set(r);
  }

  // setProcessControl wires the process tools a conversation holds
  // (adr/process-sessions.md §9). Without it no loop advertises them.
  setProcessControl(pc: ProcessControl): void {
    this.processes.set(pc);
  }

  // setBoardControl wires the board tools a role holds
  // (adr/orchestrator-board.md §2.1). Without it no loop advertises them.
  setBoardControl(bc: BoardControl): void {
    this.board.set(bc);
  }

  // setSessionControl wires agent_stop (adr/orchestrator-board.md §2.4).
  setSessionControl(sc: SessionControl): void {
    this.sessions.set(sc);
  }

  // setEmitProgressFn registers the function used to deliver sub-agent
  // lifecycle events (sub_agent_start/sub_agent_end) to a conversation's
  // progress stream. Must be called after the daemon is constructed (it
  // depends on the daemon's session registry) and before any conversations
  // are created.
  setEmitProgressFn(fn: (agentID: string, msg: protocol.Msg) => void): void {
    this.emitProgress.set(fn);
  }

  // setEventSink registers the session-event journal handed to sub-agent workers,
  // so a delegated sub-agent records its own trajectory under its ID (surfaced by
  // `nine trace --sub-agents`). Set once at assembly, before conversations start;
  // null disables sub-agent journaling.
  setEventSink(sink: EventSink | null): void {
    this.sink = sink;
  }

  // emitProgressEvent forwards msg to agentID's progress stream, if a function
  // is registered. Safe to call with no function registered (e.g. in tests).
  emitProgressEvent(agentID: string, msg: protocol.Msg): void {
    const p = this.emitProgress.get();
    if (p != null) {
      p(agentID, msg);
    }
  }

  // build assembles an agent loop for agentID running role. depthGuard is the
  // delegation-recursion backstop: delegation tools are registered only when
  // role.delegates and depthGuard > 0, and each spawn passes depthGuard-1
  // (R-ROLE.6). role.interactive must already be the effective value (role
  // eligibility AND caller interactivity). gate routes approval-gate prompts to
  // the owning interactive session, if any — a sub-agent has role.interactive
  // false but may still be gated through its parent's owner.
  async build(agentID: string, role: Role, depthGuard: number, gate: gateCtx, agentDef: MemoryAgent | null): Promise<Loop> {
    const lc: LoopConfig = { ...this.cfg.loop };
    // Per-agent layout (A4): the loop's memory is the store of the agent this
    // session runs from, so kv/files/vectors/skills/journal are agent-local.
    if (this.agentMemory != null) {
      const st = this.agentMemory(agentID);
      if (st != null) {
        lc.memory = st;
      }
    }
    // Workspace access is a per-agent capability (§4): a denied agent's loop
    // gets no workspace at all — no index, no root to confine to — so the
    // agent's file system is exactly its database.
    if (this.workspaceAccess != null && !this.workspaceAccess(agentID)) {
      lc.workspace = null;
      lc.workspaceRoot = "";
    }
    const d = newDispatcher();

    // The loop is created after registerCoreTools, so the onConsumed callback
    // captures a variable that is assigned once the loop exists. This lets
    // queued-message consumption append to the loop's in-memory history —
    // avoiding a clobber by the end-of-turn checkpoint.
    let loop: Loop | null = null;
    const onConsumed = (text: string): void => {
      if (loop !== null) {
        loop.appendUserHistory(text);
      }
    };

    const mgr = lc.mgr;
    if (mgr != null) {
      for (const p of mgr.runningPlugins) {
        if (p != null) {
          d.registerPlugin(mgr, p);
        }
      }
    }
    // The agent's skill list scopes the skill tools when the session was run
    // from a stored agent (adr/agents-concept.md A3); null means daemon-wide.
    let skillAllow: string[] | null = null;
    if (agentDef != null && agentDef.skills !== "") {
      try {
        skillAllow = JSON.parse(agentDef.skills) as string[];
      } catch {
        // Go: _ = json.Unmarshal(...) — a malformed list is ignored.
      }
    }
    this.registerCoreTools(d, lc, agentID, onConsumed, skillAllow);

    // shellTools are conferred by the session shell, not the role's allowlist —
    // they are granted unfiltered (like gap_report) and pruning in restrictTo
    // must let them through (adr/predefined-agents-design.md §3.1). Delegation,
    // goal-ownership, and human-output are structural capabilities, so a narrow
    // role that opts into them (e.g. a standing agent with delegates=true) still
    // gets the tools even though its allowlist never lists them.
    const shellTools: string[] = [];

    // Background-job tools (docs/plugin-capabilities.md §5) are available whenever
    // the job registry — the store — is wired, like tool_list: granted regardless
    // of the role allowlist so an agent can always follow up on a job it started.
    if (lc.memory != null) {
      registerJobTools(d, newJobTools(lc.memory, mgr, lc.jobWaiters, agentID));
      shellTools.push(...JobToolNames);
    }
    // A plugin tool that returns a job id is recorded against this conversation,
    // with the per-conversation cap enforced on admission (§5).
    if (lc.memory != null) {
      d.setJobStarter(newJobStarterWithTotal(lc.memory, mgr, agentID, lc.maxJobsPerConversation, lc.maxJobsTotal));
    }

    const delegates = role.delegates && depthGuard > 0;
    if (delegates) {
      this.registerSubAgentTools(d, lc, agentID, role, depthGuard, gate);
      shellTools.push(...subAgentToolNames);
    }
    // Goal self-management is a shell capability: any goal-owning pursue shell
    // (role.ownsGoal) or delegating role can read and steer its goal.
    const goalMgmt = delegates || role.ownsGoal;
    if (goalMgmt) {
      registerGoalManagement(d, lc.memory as Store);
      shellTools.push(...goalSelfMgmtToolNames);
    }
    // notify_user is the human-output surface for a goal-owning background shell
    // (adr/predefined-agents-design.md §5 piece 2): a standing/pursue session has no
    // conversation, so this is how it reaches a human.
    if (role.ownsGoal && this.cfg.notifyUser != null) {
      registerNotifyUser(d, agentID, this.cfg.notifyUser);
      shellTools.push("notify_user");
    }
    // ask_human stays interactive-only (R-HITL.1): a sub-agent or background
    // session never raises its own questions. Approval gates are broader — they
    // follow the *owning* session, so a gated tool a sub-agent reaches for is
    // still put to the human who started the conversation (R-HITL.5). That is
    // what stops delegation from being a way around require_approval.
    if (role.interactive && this.cfg.hitl != null) {
      this.registerAskHuman(d, agentID);
    }
    if (gate.gated() && this.cfg.hitl != null && this.cfg.approvalTools.length > 0) {
      this.registerApprovalGates(d, agentID, gate);
    }

    // Catalog meta-tools let the model query the full tool/skill catalogs on
    // demand, covering the once-per-turn ranking blind spot
    // (adr/tool-exposition.md). Granted regardless of the role allowlist — like
    // gap_report — so they are advertised, always-included, and survive
    // restrictTo. tool_list is the query-free enumeration and needs no embedder;
    // the *_search pair does, since without one there is nothing to rank
    // against. tool_list's and tool_search's handlers are registered below once
    // the tool list exists; skill_search's rides in registerSkillTools above.
    //
    // The doc pair (docs/self-documentation.md) is granted on the same footing
    // and for the same reason as gap_report: a narrowed role is the one most
    // likely to be confused about what Nine can do, and consulting the bundled
    // manual is read-only and harmless. Keeping doc_read here rather than in
    // coreToolNames also stops an allowlist role from being able to search the
    // docs but not read what it found.
    //
    // Neither doc tool is embedder-gated, unlike the other *_search pair. Those
    // rank catalogs that live only in the store; the documentation is compiled
    // into the binary, so doc_search still ranks it lexically (BM25) with no
    // embedder configured, and simply gains a vector half when there is one.
    // The process tools go to a conversation, filtered by its role like any
    // other tool (adr/process-sessions.md §9). A process session's turns are its
    // process's and a sub-agent's task is finite, so neither holds them. They
    // are not always-included: they advertise as any ranked tool does.
    let processTools: string[] = [];
    const pc = this.processes.get();
    if (pc != null && role.conversation) {
      processTools = filterByRole(ProcessToolNames, role);
      registerProcessTools(d, pc, agentID, processTools);
    }
    // The board tools (adr/orchestrator-board.md §2.1): granted per role like
    // any other tool, to conversations and worker sub-agents alike — a worker
    // needs board_claim/complete/fail, the orchestrator board_post/list/get.
    let boardTools: string[] = [];
    const bc = this.board.get();
    if (bc != null) {
      boardTools = filterByRole(BoardToolNames, role);
      if (boardTools.length > 0) {
        registerBoardTools(d, bc, agentID, boardTools);
      }
    }
    // Role discovery (adr/orchestrator-board.md §2.2.1) rides the builder's own
    // registry; agent_stop (§2.4) is wired from the daemon.
    const roleTools = filterByRole(RoleToolNames, role);
    if (roleTools.length > 0) {
      registerRoleTools(d, new roleCatalog(this.roles), roleTools);
    }
    let sessionTools: string[] = [];
    const sc = this.sessions.get();
    if (sc != null) {
      sessionTools = filterByRole([AgentStopName], role);
      if (sessionTools.length > 0) {
        registerSessionTools(d, sc, agentID, sessionTools);
      }
    }
    // sql_query reads the database. Any loop whose role grants it holds it, a
    // process session's included: it only reads.
    const sr = this.sqlReader.get();
    if (sr != null && filterByRole([SQLToolName], role).length > 0) {
      registerSQLTool(d, sr);
      processTools.push(SQLToolName);
    }

    // go_run (adr/wasm-agents.md §4, P4): gated like sql_query — only a role
    // that grants it gets the handler. Compilation goes through the optional
    // go-toolset MCP plugin (the toolchain stays out of the Nine image);
    // execution goes through the wasm-runner, never the daemon process.
    if (filterByRole([GoRunToolName], role).length > 0) {
      registerGoRun(d, goCompileViaToolset(mgr), runWasmOneshot);
    }

    // wasm_run (adr/wasm-agent-tools.md P0): the general front — write source
    // (compile via go-toolset, push to tools:/toolsrc:) or run a stored hash,
    // in a per-call wasm-runner child, with tool→tool calls bridged back through
    // this dispatcher under the caller's grants and every run journaled.
    if (filterByRole([WasmRunToolName], role).length > 0) {
      // The tools namespace is SHARED across agents (adr/wasm-agent-tools.md
      // §9.3: any agent can pull from it), so it lives in the registry store
      // (this.cfg.loop.memory), not the per-agent store lc.memory was just
      // swapped to — otherwise the operator surface would read a different
      // store than the one the tool was pushed to.
      const store = this.cfg.loop.memory;
      const maxMem = this.cfg.workerMaxMemoryMB;
      let roleAllow = ["gap_report"];
      if (!role.allTools) {
        roleAllow = [...roleAllow, ...(role.tools ?? [])];
      }
      registerWasmRun(
        d,
        wasmRunDeps(store, this.cfg.capabilities, goCompileViaToolset(mgr), maxMem, journalToolRun(store)),
        async () => [agentID, roleAllow] as [string, string[]],
      );
    }

    // A deferred or hybrid loop's tool_search is the load path for its indexed
    // tools, so it needs no embedder: it loads by name and ranks lexically.
    const deferred = defers(lc.toolExposition);
    shellTools.push("tool_list", "doc_read", "doc_search");
    if (lc.embedder != null || deferred) {
      shellTools.push("tool_search");
    }
    if (lc.embedder != null) {
      shellTools.push("skill_search");
    }

    // Boundary 2 of R-ROLE.4: for allowlist roles, prune dispatch handlers so
    // a disallowed tool cannot run even if the model hallucinates its name.
    // gap_report survives every allowlist — it is the escape hatch when no
    // allowed tool fits (R-ROLE.5). Wildcard roles keep the full handler set,
    // including the registered-but-unadvertised tools (gap_report,
    // memory_embed/memory_query), exactly as before roles.
    if (!role.allTools) {
      // gap_report is the escape hatch (R-ROLE.5) and ask_human is
      // interactive-only by registration (R-HITL.1) — both survive the
      // allowlist prune, so a narrowed role can still reach the operator.
      const allow = ["gap_report", "ask_human", ...(role.tools ?? []), ...shellTools];
      d.restrictTo(allow);
    }

    // read_file answers for spilled output too, over both namespaces at once
    // (adr/tool-output-spill.md): one read tool is what stops the most common
    // model error there from being possible.
    registerSpillReader(d, lc.memory);

    // Boundary 1 of R-ROLE.4: the advertised tool list. The role enum is
    // rendered from the live registry only for roles that can delegate —
    // nothing else advertises run_agent, so nothing else needs it (R-ROLE.8).
    let roleEnum = "";
    if (delegates) {
      roleEnum = this.roles.roleEnum();
    }

    // assembleList builds the advertised list without embedding (the vector
    // pass differs between the build-time and per-turn paths below).
    const assembleList = (): ninectx.ToolWithVector[] => {
      let tools = buildToolList(lc, role, shellTools, roleEnum);
      tools = appendInterceptedTools(tools, processTools, roleEnum);
      tools = appendInterceptedTools(tools, boardTools, roleEnum);
      tools = appendInterceptedTools(tools, roleTools, roleEnum);
      tools = appendInterceptedTools(tools, sessionTools, roleEnum);
      if (role.interactive && this.cfg.hitl != null) {
        tools.push({ tool: AskHumanDef });
      }

      // Every tool without a toolkit yet is one Nine names. A deferred loop
      // advertises the tool_search that loads by name.
      for (let i = 0; i < tools.length; i++) {
        if (tools[i]!.toolkit === undefined || tools[i]!.toolkit === "") {
          annotateBuiltin(tools[i]!);
        }
        if (deferred && tools[i]!.tool.name === ToolSearchDeferredDef.name) {
          tools[i]!.tool = ToolSearchDeferredDef;
        }
      }
      return tools;
    };

    // assembleTools populates each tool's description embedding (cached, awaited)
    // so the context builder ranks non-always tools by relevance to the query
    // rather than insertion order. Used at build time.
    const assembleTools = async (): Promise<ninectx.ToolWithVector[]> => {
      const tools = assembleList();
      await Promise.all(
        tools.map(async (tw, i) => {
          tools[i]!.vector = await this.toolVector(lc.embedder, tw.tool);
        }),
      );
      return tools;
    };
    // assembleToolsForTurn is the synchronous per-turn variant (the loop assigns
    // toolsForTurn's result directly): vectors come from the cache, and a miss
    // warms the cache in the background, landing on this turn's tool object when
    // the embed resolves.
    const assembleToolsForTurn = (): ninectx.ToolWithVector[] => {
      const tools = assembleList();
      for (const tw of tools) {
        this.toolVectorWarm(lc.embedder, tw);
      }
      return tools;
    };
    const tools = await assembleTools();

    // tool_search ranks — and tool_list enumerates — the finalized advertised set
    // (vectors populated above), so register them now that `tools` is complete.
    // Once the loop exists they read its live set, so a per-turn refresh (below)
    // is what these surfaces see (adr/agents-concept.md A7, Q32).
    const getTools = (): ninectx.ToolWithVector[] => {
      if (loop !== null) {
        return loop.currentTools();
      }
      return tools;
    };
    let promotions: Promotions | null = null;
    if (deferred) {
      // A sub-agent's loop is built here too, with its own set: it starts from
      // its role's resident set, not its parent's promotions.
      promotions = newPromotions();
      registerDeferredToolSearch(d, lc.embedder, getTools, promotions);
    } else {
      registerToolSearch(d, lc.embedder, getTools);
    }
    registerToolList(d, getTools);

    const alwaysTools = filterByRole([...coreToolNames], role);
    alwaysTools.push(...shellTools);
    if (role.interactive && this.cfg.hitl != null) {
      alwaysTools.push(AskHumanDef.name);
    }

    const perLoopBuilder = ninectx.newBuilder({
      budget: lc.contextBudget,
      toolTopN: lc.toolTopN,
      alwaysTools,
      exposition: lc.toolExposition,
      resident: [...defaultResidentTools, ...(lc.residentTools ?? [])],
      picks: lc.hybridPicks,
      calibration: this.calibration,
    });

    let selfModelFn: ((signal: AbortSignal | undefined, queryVec: number[] | undefined) => Promise<string> | string) | null = null;
    if (lc.assembler != null) {
      const asm = lc.assembler;
      selfModelFn = (signal, queryVec) => asm.build(signal, queryVec ?? null);
    }
    // A stored agent's own self-model source replaces the daemon-wide one for
    // sessions run from it (adr/agents-concept.md A3).
    if (agentDef != null && agentDef.self_model !== "") {
      selfModelFn = () => "## Self-model (this agent)\n```json\n" + agentDef.self_model + "\n```";
    }

    // Pull-surface a recorded related prior session (adr/reactive-events.md §5),
    // only when the indexer that populates the store is itself enabled and an
    // embedder is present to rank relevance to the current query.
    let relatedFn: ((signal: AbortSignal | undefined, queryVec: number[]) => string) | null = null;
    if (lc.relatedSessions && lc.embedder != null && lc.memory != null) {
      relatedFn = relatedEnrichmentFn(lc.memory, agentID);
    }

    // Pull-surface stored key-value memories relevant to the current query. Same
    // preconditions as related sessions: needs an embedder to rank and the store
    // to read; disabled via [memory] surface_memories.
    let memoryFn: ((signal: AbortSignal | undefined, queryVec: number[]) => string) | null = null;
    if (lc.surfaceMemories && lc.embedder != null && lc.memory != null) {
      memoryFn = memoryEnrichmentFn(lc.memory);
    }

    // Surface the conversation's outstanding background jobs, so remembering an
    // in-flight job is structural rather than left to the model (§5). Needs only
    // the store — no embedder — and is placed first so the shared enrichment cap
    // never truncates it away.
    let jobsFn: ((signal: AbortSignal | undefined, queryVec: number[] | undefined) => string) | null = null;
    if (lc.memory != null) {
      jobsFn = jobsEnrichmentFn(lc.memory, agentID);
    }

    // The loop exposes a single enrichment channel (context builder priority 2.6,
    // shared token cap), so the pull-surfacers are composed into one.
    const composed = composeEnrichment(jobsFn, relatedFn, memoryFn);
    // The loop's enrichmentFn accepts an undefined vector (Go nil slice); the
    // composed fn takes number[] — a nil vector is an empty one.
    const enrichmentFn =
      composed === null ? null : (signal: AbortSignal | undefined, queryVec: number[] | undefined) => composed(signal, queryVec ?? []);

    // The role body is the persona; an empty body falls back to the daemon's
    // configured system prompt (R-ROLE.3). This is what gives leaves their
    // finite-task stance instead of the orchestrator prompt (R-ROLE.10).
    let systemCore = role.systemPrompt;
    if (systemCore === "") {
      systemCore = lc.systemPrompt;
    }
    // Role-selection steering is composed here rather than baked into the
    // daemon prompt, so it reaches every worker that can actually delegate —
    // including one running a role with its own body, which never sees the
    // daemon prompt at all (the executor is exactly that case). Roles that
    // cannot delegate never get run_agent, so steering them would be dead
    // text (R-ROLE.8).
    if (delegates) {
      systemCore += delegationSteering(this.roles.leafRoles(), this.roles.defaultLeaf());
    }

    let analystPrompt = "";
    const analyst = this.roles.resolve(AnalystRole);
    if (analyst.name === AnalystRole) {
      analystPrompt = analyst.systemPrompt;
    }

    // Plan-approval checkpoint: interactive sessions only (R-HITL.1), and only when
    // the plan intends to use a risky tool (on-risky, reusing require_approval as the single source of truth)
    // approve -> proceed; any other answer is folded in as clarification that re-runs analysis
    let planReviewFn: ((signal: AbortSignal | undefined, plan: string) => Promise<PlanDecision>) | null = null;
    if (role.interactive && this.cfg.hitl != null && this.cfg.planApproval !== PlanApprovalModeOff) {
      const approval = this.cfg.approvalTools;
      const onRisky = this.cfg.planApproval !== PlanApprovalModeOn; // "on" always prompts; on-risky (default) filters
      const hitl = this.cfg.hitl;
      planReviewFn = async (signal, plan) => {
        if (onRisky && !planMentionRiskyTool(plan, approval)) {
          return { proceed: true, clarification: "" };
        }

        const answer = await hitl.ask(signal, agentID, plan, ["approve", "clarify"]);

        if (answer === "approve") {
          return { proceed: true, clarification: "" };
        }

        return { proceed: false, clarification: answer };
      };
    }

    // Context-management mode (adr/context-compaction.md): the agent's own
    // setting wins; an unset agent inherits the daemon's [context] mode
    // default; "" means trim.
    let contextMode = this.cfg.loop.contextMode;
    if (agentDef != null && agentDef.context !== "") {
      contextMode = agentDef.context;
    }

    const l = newLoop(
      {
        role: role.name,
        contextMode,
        // Every loop is built here — root sessions via buildForRole, sub-agents
        // via the spawn path — each with its own id, so a sub-agent reports the
        // session it actually is rather than its parent's.
        sessionID: agentID,
        taint: newTaint(lc.memory, agentID, lc.workspaceRoot),
        systemCore,
        priority: llm.PriorityConversation,
        maxTokens: lc.maxTokens > 0 ? lc.maxTokens : defaultMaxReplyTokens,
        tools,
        // Live grants (adr/agents-concept.md A7, Q32): at the start of every
        // turn the advertised set and the dispatcher's plugin handlers are
        // re-resolved from the live plugin roster, so a plugin installed while
        // this loop runs is offered — and callable, within the role's
        // allowlist — from the next turn. Never mid-turn. The TS refreshPlugins
        // is async, so it is fired here and lands on microtasks before any tool
        // dispatch of this turn (the loop awaits the model call in between);
        // the advertised list is assembled synchronously from the manager's
        // live snapshot, so both halves always agree.
        toolsForTurn: () => {
          if (mgr != null) {
            void d.refreshPlugins(mgr, (n) => role.allTools || (role.tools ?? []).includes(n));
          }
          return assembleToolsForTurn();
        },
        embedder: lc.embedder,
        selfModelFn,
        enrichmentFn,
        thinkPolicy: defaultThinkPolicy,
        analysisPrompt: analystPrompt,
        planMode: this.cfg.planMode,
        planReviewFn,
        promotions,
        promotedBudget: lc.promotedBudget,
        queuedMessagesFn: () => {
          if (lc.memory == null) {
            return 0;
          }
          try {
            return lc.memory.unconsumedMessagesCount(agentID);
          } catch {
            return 0;
          }
        },
      },
      perLoopBuilder,
      this.queuePtr.get() as llm.Queue,
      d,
    );
    loop = l;
    return l;
  }

  // registerCoreTools registers the gap-report, memory/file, and skill tools
  // available to every role (allowlist pruning happens afterwards in build).
  registerCoreTools(d: Dispatcher, lc: LoopConfig, agentID: string, onConsumed: ((text: string) => void) | null, skillAllow: string[] | null): void {
    registerGapReport(d, (desc: string) => {
      this.cfg.sup?.post({ kind: EventGapReported, agentID, payload: desc } as Event);
    });
    // The path out of a ceiling refusal. Unlike gap_report, this one is advertised
    // (coreToolNames), because a refusal that names a tool the model cannot see is
    // not a usable signal.
    if (this.cfg.requestCapability != null) {
      registerCapabilityRequest(d, this.cfg.requestCapability(agentID));
    }
    registerMemoryTools(d, lc.memory as Store, lc.embedder, protectedKeyPrefixes, lc.surfaceMemories);
    // The shipped tools are plain Go handlers now (adr/modular_nine.md §9.10),
    // wired directly in the dispatcher, confined to the workspace root.
    registerShippedTools(d, lc.workspaceRoot);
    // The workspace index, when one is configured: file_search_text then covers
    // the operator's directory as well as the store, and list_files exists.
    d.setWorkspace(lc.workspace);
    registerSkillTools(d, lc.memory as Store, lc.embedder, skillAllow);
    // The loop tools are agent state's (§2): the store is the session's agent
    // database, so a loop_write lands in that agent's database, under the
    // authoring rule.
    registerLoopTools(d, lc.memory as Store, agentID, this.cfg.loopGrants ?? null);
    registerDocTools(d, lc.memory, lc.embedder);
    registerQueuedTools(d, lc.memory, () => agentID, onConsumed);
    // Over-cap tool results spill to the file store and come back by path, for
    // this loop and any sub-agent loop built from it.
    d.setMaxOutputTokens(lc.maxToolOutputTokens); // no-op when unset
    registerLargeOutput(d, lc.memory, agentID, lc.workspaceRoot);
  }

  // coreDispatcher returns a dispatcher carrying just the core-intercepted tools,
  // for callers that invoke one outside any agent loop — the daemon's plugin_call
  // path (docs/daemon.md), which has no loop and no role to build one from.
  //
  // It goes through the same registerCoreTools the loops use, so the direct call
  // runs the same handler the model would, and neither surface can drift from
  // the other. There is no role here to restrict against: plugin_call is an operator
  // surface that already reaches every plugin tool, so role scoping would be
  // scoping the wrong actor.
  //
  // Sandboxed tools are deliberately NOT registered here. plugin_call must reach
  // them (R-PROTO.5, to match list_tools), but this dispatcher is built once at
  // assembly and RegisterSandboxed snapshots the tool set — so a tool added by
  // `nine tools reload` would never appear on this surface. The daemon resolves
  // them against the live host instead (handlePluginCall).
  coreDispatcher(): Dispatcher {
    const d = newDispatcher();
    this.registerCoreTools(d, this.cfg.loop, directCallAgentID, null, null);
    registerLLMCompleteTool(d, () => this.queuePtr.get());
    return d;
  }

  // registerSubAgentTools registers run_agent/run_agents/workflow/goal tools
  // for a delegating role. Spawned children run the leaf role named by the
  // delegation call (default executor) with depthGuard-1 (R-ROLE.6/8/9).
  registerSubAgentTools(d: Dispatcher, lc: LoopConfig, agentID: string, role: Role, depthGuard: number, gate: gateCtx): void {
    // boardCtrl is the board a run is recorded on, or null when the board is
    // not wired (adr/orchestrator-board.md §2.3: every run shares one record).
    let bc: BoardControl | null = null;
    const p = this.board.get();
    if (p != null) {
      bc = p;
    }

    // prepare spawns the bookkeeping for one sub-agent run: the session id, the
    // role, the prompt, and — when the board is wired — the board task the run
    // is recorded on (claimed by the child). It returns the board task id (""
    // when the board is off or the record failed, which never fails the run).
    const prepare = async (
      parentID: string,
      task: string,
      extraCtx: string,
      roleName: string,
      wait: boolean,
    ): Promise<[subID: string, taskID: string, leaf: Role, prompt: string]> => {
      const leaf = this.roles.resolveLeaf(roleName);
      const subID = newUUID();
      let prompt = task;
      if (extraCtx !== "") {
        prompt = extraCtx + "\n\n" + task;
      }
      let taskID = "";
      if (bc != null) {
        const source = wait ? BoardSourceRunAgent : BoardSourceDetached;
        let t: Awaited<ReturnType<BoardControl["recordRun"]>> | null = null;
        try {
          t = await bc.recordRun(parentID, truncate(task, 80), prompt, source);
        } catch {
          t = null; // a failed record never fails the run
        }
        if (t != null) {
          taskID = t.id;
          try {
            await bc.claim(subID, t.id);
          } catch (err) {
            log.warn("board: claim spawned run", "task", t.id, "err", err);
          }
        }
      }
      this.emitProgressEvent(parentID, protocol.newSubAgentStartMsg(parentID, subID, task, leaf.name));
      log.info("sub_agent_start", "parent_id", parentID, "sub_id", subID, "role", leaf.name, "task", truncate(task, 80));
      return [subID, taskID, leaf, prompt];
    };

    // run executes one prepared sub-agent and records the outcome on its board
    // task, if any.
    const run = async (
      signal: AbortSignal | undefined,
      parentID: string,
      task: string,
      subID: string,
      taskID: string,
      leaf: Role,
      prompt: string,
    ): Promise<SubAgentResult> => {
      const removeSubAgent = this.trackSubAgent(subID, task, leaf.name);
      const spawnStart = Date.now();
      // Wasm-only by architecture decision (adr/wasm-agents.md): the
      // sub-agent loop always runs as a Wasm module in the wasm-runner
      // child — the process and goroutine spawn modes are gone. Unit tests
      // set inProcessSpawn to run the loop in-process instead (test double
      // for the runner; the gate wiring below is identical either way).
      let res: SubAgentResult;
      let ok: boolean;
      if (this.inProcessSpawn) {
        res = await this.runSubAgentInProcess(signal, parentID, task, subID, taskID, leaf, prompt, gate, depthGuard);
        ok = true;
      } else {
        [res, ok] = await this.runSubAgentWasm(signal, parentID, task, subID, taskID, leaf, prompt);
      }
      if (!ok) {
        res = { task, result: "", err: new Error("no worker spawner: wasm spawn unavailable (wasm is the only spawn mode)") };
      }
      removeSubAgent();
      let status = "done";
      if (res.err !== null && isDeadlineExceeded(res.err)) {
        status = "timed_out";
      } else if (res.err !== null) {
        status = "failed";
      }
      if (bc != null && taskID !== "") {
        if (res.err === null) {
          try {
            await bc.complete(subID, taskID, res.result);
          } catch (err) {
            log.warn("board: complete run", "task", taskID, "err", err);
          }
        } else {
          try {
            await bc.fail(subID, taskID, res.err.message);
          } catch (err) {
            log.warn("board: fail run", "task", taskID, "err", err);
          }
        }
      }
      log.info("sub_agent_end", "sub_id", subID, "status", status, "mode", "wasm", "elapsed_ms", Date.now() - spawnStart);
      this.emitProgressEvent(parentID, protocol.newSubAgentEndMsg(parentID, subID, task, status, leaf.name));
      return res;
    };

    const spawnOne = async (
      signal: AbortSignal | undefined,
      parentID: string,
      task: string,
      extraCtx: string,
      roleName: string,
      wait: boolean,
    ): Promise<SubAgentResult> => {
      const [subID, taskID, leaf, prompt] = await prepare(parentID, task, extraCtx, roleName, wait);
      return await run(signal, parentID, task, subID, taskID, leaf, prompt);
    };

    registerRunAgent(d, async (signal, task, extraCtx, roleName, wait) => {
      if (!wait) {
        // Detached (adr/orchestrator-board.md §2.3): spawn without blocking
        // and return the board task id; the result is delivered as a
        // restricted turn when the task completes. The child outlives this
        // turn, so it runs on a signal the turn's end cannot cancel.
        const [subID, taskID, leaf, prompt] = await prepare(agentID, task, extraCtx, roleName, false);
        void run(withoutCancel(signal), agentID, task, subID, taskID, leaf, prompt);
        return `Spawned sub-agent ${subID}; the run is on the board as ${taskID}. The result is delivered to you when it completes.`;
      }
      const r = await spawnOne(signal, agentID, task, extraCtx, roleName, true);
      if (r.err !== null) {
        throw r.err;
      }
      return r.result;
    });

    registerRunAgents(d, (signal, tasks, timeoutSecs) => {
      if (timeoutSecs < minSubAgentTimeoutSeconds) {
        timeoutSecs = this.cfg.taskTimeoutSeconds;
        if (timeoutSecs <= 0) {
          timeoutSecs = 1800;
        }
      }
      const tctx = withTimeout(signal, timeoutSecs * 1000);

      const results: SubAgentResult[] = new Array(tasks.length);
      // Go fans one goroutine out per task behind a WaitGroup; Promise.all keeps
      // the same fan-out and the same per-index result slot.
      return Promise.all(
        tasks.map(async (t, i) => {
          results[i] = await spawnOne(tctx, agentID, t.task, t.context, t.role, true);
        }),
      ).then(() => results);
    });

    registerWorkflowTools(d, agentID, lc.memory as Store, async (signal, task, extraCtx) => {
      const r = await spawnOne(signal, agentID, task, extraCtx, "", true);
      if (r.err !== null) {
        throw r.err;
      }
      return r.result;
    });

    // Only goal-spawning roles (the orchestrator) can spawn background pursue
    // sessions for the top-level goals they create (was: depth == 0).
    let goalSpawn: GoalSessionSpawnFn | null = null;
    if (role.spawnsGoals) {
      const p = this.goalSpawnFn.get();
      if (p != null) {
        goalSpawn = p;
      }
    }
    registerGoalCreate(d, agentID, lc.memory as Store, goalSpawn);
  }

  // subGate derives the gate context for a sub-agent spawned by a loop running
  // under g. Gating stops at the parent when [hitl].gate_sub_agents is off.
  subGate(g: gateCtx, roleName: string, task: string): gateCtx {
    if (!g.gated() || !this.cfg.gateSubAgents) {
      return new gateCtx();
    }
    return new gateCtx({ owner: g.owner, origin: `sub-agent ${JSON.stringify(roleName)} · ${truncate(task, 60)}` });
  }

  // registerAskHuman registers the ask_human tool. Interactive sessions only
  // (R-HITL.1) — a sub-agent is a bounded worker, not a conversational
  // participant, so it never gets to raise its own questions.
  registerAskHuman(d: Dispatcher, agentID: string): void {
    const hitl = this.cfg.hitl!;
    registerAskHumanTool(d, agentID, (signal, id, question, options) => hitl.ask(signal, id, question, options));
  }

  // registerApprovalGates arms the [hitl].require_approval gates for a loop
  // owned by an interactive session, routing each prompt through hitl.askFrom so
  // a client has one rendering path (R-HITL.5). askerID is this loop's own agent
  // ID — it keys the persisted request, keeping parallel sub-agents from
  // colliding on a single pending row.
  // genGated are the generated-tier tools (tool_write/js_eval) armed under
  // [tools.agent].require_approval; empty when that tier is off or set to "never".
  // They share the one dispatcher gate with the [hitl] list, so the callback
  // branches on the name: a generated tool under "on_capability" is only prompted
  // when its declared capabilities are non-empty (§9.4), while every [hitl] entry
  // and every generated tool under "always" prompts unconditionally.
  registerApprovalGates(d: Dispatcher, askerID: string, gate: gateCtx): void {
    const hitl = this.cfg.hitl!;
    const names = [...this.cfg.approvalTools];

    d.setApproval(names, async (signal, toolName, args) => {
      // A path names the file; a diff names the change, which is what the
      // human is actually being asked about (approval_diff.go).
      let question = approvalQuestion(toolName, args);
      const diff = await approvalDiff(signal, d, toolName, args);
      if (diff !== "") {
        question = approvalQuestionWithDiff(toolName, args, diff);
      }
      let ans: string;
      try {
        ans = await hitl.askFrom(signal, askerID, gate.owner, gate.origin, question, []);
      } catch (err) {
        return new ApprovalError(new Error(`tool ${toolName} approval failed: ${errMessage(err)}`, { cause: err }));
      }
      if (!ans.trim().toLowerCase().startsWith("y")) {
        return new ApprovalError(new Error(`tool ${toolName} rejected by user`));
      }
      return null;
    });
  }

  trackSubAgent(id: string, description: string, role: string): () => void {
    // No awaits inside the Go critical sections, so direct mutation is atomic
    // in Node's event loop (see subAgentMu above).
    this.activeSubAgents.push({ id, description, role });
    return () => {
      const i = this.activeSubAgents.findIndex((s) => s.id === id);
      if (i >= 0) {
        this.activeSubAgents.splice(i, 1);
      }
    };
  }
}

/** newAgentBuilder creates an AgentBuilder with the given config. */
export function newAgentBuilder(cfg: AgentBuilderConfig): AgentBuilder {
  return new AgentBuilder(cfg);
}

// gateCtx routes a loop's approval-gate prompts to a human. owner is the
// interactive session whose progress stream carries them and whose ID answers
// them; an empty owner means this loop is not gated at all. origin attributes
// the prompt in the UI and is empty when the owner's own loop is the asker.
//
// A sub-agent inherits its parent's owner (see subGate), so a gate raised at
// any delegation depth surfaces on the one session a human is actually
// watching — emitting to the sub-agent's own ID would find no session and the
// call would block until timeout.
export class gateCtx {
  owner = "";
  origin = "";
  constructor(init?: Partial<gateCtx>) {
    if (init !== undefined) {
      Object.assign(this, init);
    }
  }
  // gated reports whether this loop should enforce approval gates.
  gated(): boolean {
    return this.owner !== "";
  }
}

// protectedKeyPrefixes are KV key prefixes that Nine cannot delete.
export const protectedKeyPrefixes = ["self/"];

// coreToolNames are the memory/file/skill tools available at every nesting depth.
export const coreToolNames = [
  "capability_request",
  "memory_get", "memory_set", "memory_delete", "memory_list",
  "file_search_text", "list_files", "diff_file",
  "skill_list", "skill_read", "skill_write", "skill_modify",
  "loop_get", "loop_write",
  "queued_messages_get", "queued_message_mark_consumed",
  "queued_messages_mark_all_consumed", "queued_messages_count",
  "queued_messages_unconsumed_count",
];

// subAgentToolNames are the run_agent/workflow/goal_create delegation tools
// available only to delegating roles with depthGuard remaining (R-ROLE.6; was:
// depth < 2). Goal *self-management* is not here — it is a shell capability
// (goalSelfMgmtToolNames), granted independently of delegation.
export const subAgentToolNames = [
  "run_agent", "run_agents",
  "workflow_create", "workflow_get", "workflow_update", "workflow_list", "workflow_retry_step",
  "goal_create",
];

// goalSelfMgmtToolNames are the goal-ownership tools a pursue-shell session
// uses to steer its own goal. They are granted to any goal-owning shell
// (role.ownsGoal) or delegating role, bypassing an allowlist role's own tool
// set the way gap_report does (adr/predefined-agents-design.md §3.1).
export const goalSelfMgmtToolNames = [
  "goal_get", "goal_list", "goal_update_status",
];

// appendInterceptedTools appends the agent.InterceptedDefs entries whose
// names appear in names to tools, preserving InterceptedDefs order.
//
// roleEnum, when non-empty, replaces the delegation tools' static definitions
// with ones whose `role` field lists the live leaf roles (R-ROLE.8) — that is
// what lets an operator- or agent-authored role skill be advertised to the
// model at all, rather than only resolving if the model guesses its name.
// Only the InputSchema varies; Name and Description are untouched, so the
// builder's name-keyed tool-description embedding cache stays valid.
function appendInterceptedTools(tools: ninectx.ToolWithVector[], names: string[], roleEnum: string): ninectx.ToolWithVector[] {
  const nameSet = new Set(names);
  const rendered = new Map<string, llm.ToolDef>();
  if (roleEnum !== "") {
    for (const def of subAgentDefs(roleEnum)) {
      rendered.set(def.name, def);
    }
  }
  for (const def of InterceptedDefs) {
    if (!nameSet.has(def.name)) {
      continue;
    }
    tools.push({ tool: rendered.get(def.name) ?? def });
  }
  return tools;
}

// planMentionRiskyTool checks the presence of risky tools in a plan
export function planMentionRiskyTool(plan: string, riskyTools: string[]): boolean {
  for (const t of riskyTools) {
    if (t !== "" && plan.includes(t)) {
      return true;
    }
  }
  return false;
}

// directCallAgentID attributes work done on the plugin_call path — gap reports,
// spilled tool output — to the client rather than to any conversation.
export const directCallAgentID = "direct-call";

// truncate shortens s to at most n runes, appending an ellipsis when it cuts.
export function truncate(s: string, n: number): string {
  const r = [...s];
  if (r.length <= n) {
    return s;
  }
  return r.slice(0, n).join("") + "...";
}

// approvalQuestion builds a tool-aware approval prompt: shell shows its
// command, a file tool its path, everything else truncated JSON args.
function approvalQuestion(toolName: string, args: unknown): string {
  let detail: string;
  // Go unmarshals the raw JSON into map[string]json.RawMessage; the parsed
  // equivalent is the args object itself.
  const fields = (args ?? {}) as Record<string, unknown>;
  const unquote = (key: string): string => (typeof fields[key] === "string" ? (fields[key] as string) : "");
  switch (toolName) {
    case "shell":
      detail = "Command: " + unquote("command");
      break;
    case "write_file":
    case "edit_file":
    case "delete_file":
      detail = "Path: " + unquote("path");
      break;
    default: {
      // Go: string(args) is the raw JSON text; re-marshal the parsed value.
      let a = (JSON.stringify(args) ?? "").trim();
      const bytes = Buffer.byteLength(a, "utf8"); // Go len(a) is bytes
      if (bytes > 200) {
        a = Buffer.from(a, "utf8").subarray(0, 200).toString("utf8") + "…";
      }
      detail = "Args: " + a;
    }
  }
  return `Run tool ${JSON.stringify(toolName)}?\n\n${detail}\n\nEnter \\"yes\\" to proceed, anything else to cancel.`;
}

// approvalQuestionWithDiff is approvalQuestion for a file tool whose change can
// be shown. The path stays — it says which file — and the diff follows it.
// Exported for the tests, the way Go exposes it through export_test.go.
export function approvalQuestionWithDiff(toolName: string, args: unknown, diff: string): string {
  const fields = (args ?? {}) as Record<string, unknown>;
  const path = typeof fields["path"] === "string" ? (fields["path"] as string) : "";
  return (
    `Run tool ${JSON.stringify(toolName)}?\n\nPath: ${path}\n\n${diff}\n\n` +
    'Enter \\"yes\\" to proceed, anything else to cancel.'
  );
}

export function filterByRole(names: string[], role: Role): string[] {
  if (role.allTools) {
    return names;
  }
  const allowed = new Set(role.tools ?? []);
  const out: string[] = [];
  for (const n of names) {
    if (allowed.has(n)) {
      out.push(n);
    }
  }
  return out;
}

// buildToolList constructs the advertised tool list for a loop: plugin tools,
// the always-available core tools, and (for delegating roles with depthGuard
// remaining) the run_agent/workflow/goal tools — intersected with the role's
// allowlist (boundary 1 of R-ROLE.4).
function buildToolList(lc: LoopConfig, role: Role, shellTools: string[], roleEnum: string): ninectx.ToolWithVector[] {
  let tools: ninectx.ToolWithVector[] = [];
  const mgr = lc.mgr;
  if (mgr != null) {
    // Go: lc.Mgr.Running() — sync there; the port's runningPlugins field is the
    // same snapshot, mutated only inside synchronous lock callbacks.
    for (const p of mgr.runningPlugins) {
      if (p == null) {
        continue;
      }
      for (const td of p.tools) {
        if (!role.allTools && !(role.tools ?? []).includes(td.name)) {
          continue;
        }
        const tw: ninectx.ToolWithVector = { tool: toLLMDef(td) };
        annotateExternal(tw, pluginToolkit(p.name));
        tools.push(tw);
      }
    }
  }
  // The shipped tools translated to Go (adr/modular_nine.md §9.10) are
  // advertised like the host's shipped tools were: builtin toolkit, same role
  // allowlist intersection, same name-sorted order the host's Tools() produced,
  // so context snapshots do not reshuffle.
  const shipped = [...ShippedDefs()];
  shipped.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const def of shipped) {
    if (!role.allTools && !(role.tools ?? []).includes(def.name)) {
      continue;
    }
    const tw: ninectx.ToolWithVector = { tool: def };
    annotateBuiltin(tw);
    tools.push(tw);
  }

  tools = appendInterceptedTools(tools, filterByRole(coreToolNames, role), roleEnum);
  // Shell-conferred tools (delegation, goal self-management, notify_user) are
  // advertised unfiltered — the shell grants them, not the role's allowlist
  // (adr/predefined-agents-design.md §3.1).
  tools = appendInterceptedTools(tools, shellTools, roleEnum);
  return tools;
}

// defaultMaxReplyTokens is the reply cap when LoopConfig.maxTokens is unset;
// it matches config.DefaultMaxReplyTokens.
export const defaultMaxReplyTokens = 8192;

// --- small Go-stdlib equivalents used above ---

// withoutCancel is context.WithoutCancel: a signal the parent's cancellation
// does not reach (the detached sub-agent outlives its turn). Go keeps the
// parent's context values; this port carries values on the signal object in a
// WeakMap (see handlers.ts), and this path sets none before the daemon does.
function withoutCancel(_signal: AbortSignal | undefined): AbortSignal {
  return new AbortController().signal;
}

// isDeadlineExceeded is errors.Is(err, context.DeadlineExceeded): the abort
// reason was a timeout ("context deadline exceeded" down the cause chain).
function isDeadlineExceeded(err: Error): boolean {
  let e: unknown = err;
  while (e instanceof Error) {
    if (e.message === "context deadline exceeded") {
      return true;
    }
    e = e.cause;
  }
  return false;
}

// errMessage renders an unknown error for %v-style interpolation.
function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}


