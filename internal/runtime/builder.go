package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"nine/internal/agent"
	"nine/internal/config"
	ninectx "nine/internal/context"
	"nine/internal/embed"
	"nine/internal/llm"
	"nine/internal/memory"
	"nine/internal/plugin"
	"nine/internal/protocol"
	"nine/internal/selfmodel"
)

// minSubAgentTimeoutSeconds is the smallest run_agents timeout the caller may
// request. Values below this (including 0/unset) fall back to
// AgentBuilderConfig.TaskTimeoutSeconds, since the LLM-supplied default tends
// to be too short for multi-agent research tasks.
const minSubAgentTimeoutSeconds = 300

// LoopConfig holds the static infrastructure shared across all loops built by
// an AgentBuilder. It groups plugin and AI dependencies that do not change
// between individual loop instantiations.
type LoopConfig struct {
	// Plugin infrastructure
	Mgr *plugin.Manager

	// AI infrastructure
	Embedder      embed.Embedder
	Memory        *memory.Store
	ContextBudget int
	// ContextMode is the daemon default for an agent's context-management
	// mode ([context] mode; "trim" or "compact"). An agent's own setting
	// overrides it. Empty means trim.
	ContextMode string
	// MaxTokens caps one reply of each agent loop's call ([llm] max_tokens).
	// 0 keeps defaultMaxReplyTokens.
	MaxTokens    int
	SystemPrompt string
	Assembler    *selfmodel.Assembler
	// RelatedSessions mirrors [daemon] related_sessions_index: when on (and an
	// embedder is configured), each loop pull-surfaces a recorded related prior
	// session relevant to the current turn (adr/reactive-events.md §5). On by
	// default; the read costs nothing when disabled.
	RelatedSessions bool
	// SurfaceMemories mirrors [memory] surface_memories: when on (and an embedder
	// is configured), each memory_set is indexed into the shared vector pool and
	// each loop pull-surfaces the stored memories most relevant to the current
	// turn. On by default; the read costs nothing when disabled.
	SurfaceMemories bool
	// MaxToolOutputTokens mirrors [tools] max_output_tokens: the dispatcher's
	// per-result output cap. 0 keeps agent.DefaultMaxOutputTokens.
	MaxToolOutputTokens int
	// MaxJobsTotal mirrors [plugins] max_jobs_total: the daemon-wide cap across
	// every conversation and both backends. 0 uses DefaultMaxJobsTotal.
	MaxJobsTotal int

	// MaxJobsPerConversation mirrors [plugins] max_jobs_per_conversation: the cap
	// on a conversation's outstanding plugin jobs (docs/plugin-capabilities.md §5).
	// 0 uses DefaultMaxJobsPerConversation.
	MaxJobsPerConversation int
	// JobWaiters lets job_wait block on the sweeper's completion signal instead of
	// polling (docs/plugin-capabilities.md §5). Shared with the sweeper; nil in the
	// eval harness, where job_wait falls back to polling.
	JobWaiters *JobWaiters

	// Workspace is the index over the operator's directory, or nil when no
	// workspace is configured. It backs list_files and the workspace half of
	// file_search_text.
	Workspace agent.WorkspaceBackend
	// WorkspaceRoot is [workspace].root, for the ref resolver: a *_ref argument
	// may name a workspace file as well as a spill.
	WorkspaceRoot string

	// ToolExposition mirrors [context] tool_exposition: "deferred" advertises a
	// resident set and indexes the rest (adr/deferred-tool-schemas.md), "hybrid"
	// also advertises the best-ranked few of the rest; anything else is ranked.
	ToolExposition string
	// ResidentTools mirrors [context] resident_tools: tools a deferred loop keeps
	// resident besides defaultResidentTools.
	ResidentTools []string
	// PromotedBudget mirrors [context] promoted_budget; 0 is the default.
	PromotedBudget int
	// HybridPicks mirrors [context] hybrid_picks; 0 is the default.
	HybridPicks int
	// ToolTopN mirrors [context] tool_top_n; 0 is the default.
	ToolTopN int
}

// AgentBuilderConfig holds the behavioral dependencies layered on top of the
// loop infrastructure. Keep this small: add new per-loop knobs to LoopConfig,
// new factory-level behaviors here.
type AgentBuilderConfig struct {
	Loop         LoopConfig
	InitialQueue *llm.Queue
	NotifAdd     func(agentID, text string)
	// NotifyUser posts a message to the human-facing notification feed for a
	// goal-owning background shell (notify_user tool; docs/predefined-agents.md
	// §5 piece 2). Nil disables the tool (e.g. in tests).
	NotifyUser func(agentID, text string)
	// RequestCapability builds the capability_request handler for one agent: the
	// path out of a ceiling refusal, where the agent asks an operator to widen the
	// generated tier's ceiling. Nil disables the tool (e.g. in tests).
	//
	// It returns a requester per agent rather than taking an agentID, so the
	// closure carries the asking session and the handler cannot name another.
	RequestCapability  func(agentID string) agent.CapabilityRequester
	Sup                *Supervisor
	TaskTimeoutSeconds int // default 1800 (30 min) when 0

	// HITL coordinates ask_human and approval gates for interactive sessions.
	// Nil disables human-in-the-loop (e.g. in tests).
	HITL *HITL
	// ApprovalTools are tool names that require human approval before running,
	// from [hitl].require_approval. Only enforced for loops owned by an
	// interactive session — the session's own, and (per GateSubAgents) the
	// sub-agents it spawns.
	ApprovalTools []string
	// GateSubAgents extends the ApprovalTools gates into sub-agents spawned by
	// an interactive session, so delegation is not a way around them
	// ([hitl].gate_sub_agents, default on). Sub-agents never get ask_human
	// regardless — only the automatic gates (R-HITL.1/R-HITL.5).
	GateSubAgents bool

	// DefaultLeafRole names the role used when a delegation names none
	// (roles.default_leaf; default "executor" — R-ROLE.9).
	DefaultLeafRole string
	// MaxDelegationDepth seeds the depthGuard recursion backstop
	// (roles.max_delegation_depth; default 2 — R-ROLE.6).
	MaxDelegationDepth int

	// PlanApproval is the plan-approval mode (off | on | on-risky) from
	// [planning].plan_approval, already defaulted. "off" disables the interactive
	// plan-review checkpoint, "on" always prompts, "on-risky" prompts only when
	// the plan names an ApprovalTools entry.
	PlanApproval string

	// PlanMode is the reasoning policy (off | plan-only | always) from
	// [planning].plan_mode, already defaulted. "off" disables native thinking and
	// the analysis pass; "always" thinks on every inner call; "plan-only" is the
	// default plan-then-execute.
	PlanMode string

	// SpawnAgentsAsProcess is [agents].spawn = "process" (adr/agent-processes.md):
	// sub-agent runs exec `nine agent-worker` child processes instead of running
	// in-process. True is the config default; false ("goroutine") opts back in.
	SpawnAgentsAsProcess bool
	// SpawnAgentsAsWasm is [agents].spawn = "wasm" (adr/wasm-agents.md): the
	// sub-agent loop runs as a Wasm module hosted by the wasm-runner child.
	SpawnAgentsAsWasm bool
	// wasmRunnerBin / wasmAgentModule locate the runner binary and the agent
	// module bytes; empty means next to the nine binary.
	wasmRunnerBin   string
	wasmAgentModule string
	// WorkerMaxMemoryMB is [agents].max_memory_mb: the RLIMIT_AS cap passed to
	// each agent-worker child via env. 0 sets no cap.
	WorkerMaxMemoryMB int64
}

// AgentBuilder builds configured agent loops. It owns sub-agent tracking and
// the role registry.
// Its BuildForRole method satisfies the LoopFactory type.
type AgentBuilder struct {
	cfg   AgentBuilderConfig
	roles *RoleRegistry
	// calibration is shared by every loop's context builder: how far the token
	// estimate falls short of the provider's count is the model's, not a
	// session's.
	calibration  *ninectx.Calibration
	queuePtr     atomic.Pointer[llm.Queue]
	goalSpawnFn  atomic.Pointer[agent.GoalSessionSpawnFn]
	processes    atomic.Pointer[agent.ProcessControl]
	board        atomic.Pointer[agent.BoardControl]
	sessions     atomic.Pointer[agent.SessionControl]
	sqlReader    atomic.Pointer[agent.SQLReader]
	emitProgress atomic.Pointer[func(agentID string, msg protocol.Msg)]
	// workerSpawner is the daemon's worker-spawner surface, wired by assembly;
	// nil in tests, which then always take the in-process path.
	workerSpawner atomic.Pointer[WorkerSpawner]
	// workerBin is the binary exec'd for an agent-worker child; empty means
	// os.Executable(). SetWorkerBin overrides it for tests.
	workerBin string

	// sink journals each delegated sub-agent's own execution trajectory under its
	// ID, so `nine trace --sub-agents` can nest it beneath the parent. nil = off.
	sink EventSink

	subAgentMu      sync.RWMutex
	activeSubAgents []protocol.SubAgentInfo

	// agentMemory resolves a session id to the per-agent store its loop should
	// use (adr/agents-concept.md A4); nil = the single shared LoopConfig.Memory.
	agentMemory func(sessionID string) *memory.Store

	// toolVecs caches per-tool description embeddings, keyed by the embedded text
	// (name and description), so the context builder can rank tools by relevance
	// to the query. Each distinct description is embedded at most once across all
	// sessions; a generated tool rewritten with a new description gets a new
	// vector rather than its predecessor's.
	toolVecMu sync.Mutex
	toolVecs  map[string][]float32
}

// toolVector returns the cached embedding of a tool's description, computing it
// once on first use. Returns nil when no embedder is configured (ranking then
// degrades to always-include tools plus insertion order under the top-N cap).
func (f *AgentBuilder) toolVector(emb embed.Embedder, td llm.ToolDef) []float32 {
	if emb == nil {
		return nil
	}
	text := td.Name + ": " + td.Description
	f.toolVecMu.Lock()
	if v, ok := f.toolVecs[text]; ok {
		f.toolVecMu.Unlock()
		return v
	}
	f.toolVecMu.Unlock()

	// Embed outside the lock — this may be a network call for a remote embedder.
	// A concurrent miss for the same tool just recomputes; the result is identical.
	vec, err := emb.Embed(context.Background(), text)
	if err != nil {
		slog.Debug("embed tool failed", "tool", td.Name, "err", err)
		return nil
	}

	f.toolVecMu.Lock()
	if f.toolVecs == nil {
		f.toolVecs = make(map[string][]float32)
	}
	f.toolVecs[text] = vec
	f.toolVecMu.Unlock()
	return vec
}

// NewAgentBuilder creates an AgentBuilder with the given config.
func NewAgentBuilder(cfg AgentBuilderConfig) *AgentBuilder {
	var rs roleSkillStore
	if cfg.Loop.Memory != nil {
		rs = cfg.Loop.Memory
	}
	f := &AgentBuilder{cfg: cfg, roles: NewRoleRegistry(rs, cfg.DefaultLeafRole), calibration: ninectx.NewCalibration()}
	f.queuePtr.Store(cfg.InitialQueue)
	return f
}

// SetAgentMemory installs the per-session store resolver used in the per-agent
// layout (adr/agents-concept.md A4): build() swaps LoopConfig.Memory for the
// store of the agent the session runs from, so the loop's kv, files, vectors,
// skills and journal are the agent's own.
func (f *AgentBuilder) SetAgentMemory(fn func(sessionID string) *memory.Store) {
	f.agentMemory = fn
}

// Roles exposes the builder's role registry (read-side: Resolve/LeafRoles).
func (f *AgentBuilder) Roles() *RoleRegistry { return f.roles }

// Build creates a top-level orchestrator loop for agentID — the pre-roles
// entry point, kept for callers that always want the session-following root.
// interactive enables human-in-the-loop tools (ask_human, approval gates).
func (f *AgentBuilder) Build(agentID string, interactive bool) *agent.Loop {
	return f.BuildForRole(agentID, RoleParams{Role: OrchestratorRole, Interactive: interactive})
}

// BuildForRole creates a root agent loop for agentID from p. Satisfies
// LoopFactory. Unknown role names resolve to the default leaf role (R-ROLE.9).
// p.Interactive is effective only for HITL-eligible roles (AND-ed with the
// role's Interactive flag, adr/roles-design.md §6); p.OwnsGoal and p.Delegates layer
// the pursue-shell's goal ownership and delegation opt-in over the resolved
// role (adr/predefined-agents-design.md §3.1).
// RoleInfos exposes the role registry for the daemon's roles_list verb and
// role validation (adr/orchestrator-board.md §2.2.1).
func (f *AgentBuilder) RoleInfos() []agent.RoleInfo { return f.roles.RoleInfos() }

func (f *AgentBuilder) BuildForRole(agentID string, p RoleParams) *agent.Loop {
	role := f.roles.Resolve(p.Role)
	role.Interactive = role.Interactive && p.Interactive
	role.OwnsGoal = p.OwnsGoal
	role.Conversation = !p.Process
	role.ProcessSession = p.Process
	role.Delegates = role.Delegates || p.Delegates
	// A root session owns its own gates; sub-agents inherit this owner (subGate).
	var gate gateCtx
	if role.Interactive && f.cfg.HITL != nil {
		gate.owner = agentID
	}
	// Per-agent bundle resolution (adr/agents-concept.md A3): when the session
	// was run from a stored agent, the agent's skills and self-model scope the
	// loop. An unknown or deleted agent id falls back to the daemon-wide
	// defaults — the conversation still runs under the named role.
	var agentDef *memory.Agent
	if p.AgentID != "" && f.cfg.Loop.Memory != nil {
		if a, ok, err := f.cfg.Loop.Memory.AgentGet(p.AgentID); err == nil && ok {
			agentDef = &a
		}
	}
	return f.build(agentID, role, f.maxDelegationDepth(), gate, agentDef)
}

// maxDelegationDepth returns the configured depthGuard seed (R-ROLE.6).
func (f *AgentBuilder) maxDelegationDepth() int {
	if f.cfg.MaxDelegationDepth > 0 {
		return f.cfg.MaxDelegationDepth
	}
	return DefaultMaxDelegationDepth
}

// SubAgents returns a snapshot of currently-running sub-agents.
func (f *AgentBuilder) SubAgents() []protocol.SubAgentInfo {
	f.subAgentMu.RLock()
	defer f.subAgentMu.RUnlock()
	cp := make([]protocol.SubAgentInfo, len(f.activeSubAgents))
	copy(cp, f.activeSubAgents)
	return cp
}

// UpdateQueue atomically replaces the LLM queue used for all new loops.
func (f *AgentBuilder) UpdateQueue(q *llm.Queue) {
	f.queuePtr.Store(q)
}

// QueueDepth reports the shared LLM queue's current load (pending, inflight,
// maxConcurrent), for surfacing back-pressure in daemon status. Zeroes if no
// queue is configured.
func (f *AgentBuilder) QueueDepth() (pending, inflight, maxConcurrent int) {
	if q := f.queuePtr.Load(); q != nil {
		return q.Depth()
	}
	return 0, 0, 0
}

// SetGoalSessionSpawnFn registers the function used to spawn background
// "pursue" sessions for newly-created top-level goals (see
// docs/goal-sessions.md). Only loops whose role has SpawnsGoals are wired
// with it. Must be called after the daemon is constructed (it depends on the
// daemon's session registry) and before any conversations are created.
func (f *AgentBuilder) SetGoalSessionSpawnFn(fn agent.GoalSessionSpawnFn) {
	f.goalSpawnFn.Store(&fn)
}

// SetSQLReader wires sql_query, the database's read tool
// (adr/process-sessions.md §8). Without it no loop advertises it.
func (f *AgentBuilder) SetSQLReader(r agent.SQLReader) {
	f.sqlReader.Store(&r)
}

// SetProcessControl wires the process tools a conversation holds
// (adr/process-sessions.md §9). Without it no loop advertises them.
func (f *AgentBuilder) SetProcessControl(pc agent.ProcessControl) {
	f.processes.Store(&pc)
}

// SetBoardControl wires the board tools a role holds
// (adr/orchestrator-board.md §2.1). Without it no loop advertises them.
func (f *AgentBuilder) SetBoardControl(bc agent.BoardControl) {
	f.board.Store(&bc)
}

// SetSessionControl wires agent_stop (adr/orchestrator-board.md §2.4).
func (f *AgentBuilder) SetSessionControl(sc agent.SessionControl) {
	f.sessions.Store(&sc)
}

// SetEmitProgressFn registers the function used to deliver sub-agent
// lifecycle events (sub_agent_start/sub_agent_end) to a conversation's
// progress stream. Must be called after the daemon is constructed (it
// depends on the daemon's session registry) and before any conversations are
// created.
func (f *AgentBuilder) SetEmitProgressFn(fn func(agentID string, msg protocol.Msg)) {
	f.emitProgress.Store(&fn)
}

// SetEventSink registers the session-event journal handed to sub-agent workers,
// so a delegated sub-agent records its own trajectory under its ID (surfaced by
// `nine trace --sub-agents`). Set once at assembly, before conversations start;
// nil disables sub-agent journaling.
func (f *AgentBuilder) SetEventSink(sink EventSink) {
	f.sink = sink
}

// emitProgressEvent forwards msg to agentID's progress stream, if a function
// is registered. Safe to call with no function registered (e.g. in tests).
func (f *AgentBuilder) emitProgressEvent(agentID string, msg protocol.Msg) {
	if p := f.emitProgress.Load(); p != nil {
		(*p)(agentID, msg)
	}
}

// protectedKeyPrefixes are KV key prefixes that Nine cannot delete.
var protectedKeyPrefixes = []string{
	"self/",
}

// coreToolNames are the memory/file/skill tools available at every nesting depth.
var coreToolNames = []string{
	"capability_request",
	"memory_get", "memory_set", "memory_delete", "memory_list",
	"file_search_text", "list_files", "diff_file",
	"skill_list", "skill_read", "skill_write", "skill_modify",
	"queued_messages_get", "queued_message_mark_consumed",
	"queued_messages_mark_all_consumed", "queued_messages_count",
	"queued_messages_unconsumed_count",
}

// subAgentToolNames are the run_agent/workflow/goal_create delegation tools
// available only to delegating roles with depthGuard remaining (R-ROLE.6; was:
// depth < 2). Goal *self-management* is not here — it is a shell capability
// (goalSelfMgmtToolNames), granted independently of delegation.
var subAgentToolNames = []string{
	"run_agent", "run_agents",
	"workflow_create", "workflow_get", "workflow_update", "workflow_list", "workflow_retry_step",
	"goal_create",
}

// goalSelfMgmtToolNames are the goal-ownership tools a pursue-shell session
// uses to steer its own goal. They are granted to any goal-owning shell
// (role.OwnsGoal) or delegating role, bypassing an allowlist role's own tool
// set the way gap_report does (adr/predefined-agents-design.md §3.1).
var goalSelfMgmtToolNames = []string{
	"goal_get", "goal_list", "goal_update_status",
}

// appendInterceptedTools appends the agent.InterceptedDefs entries whose
// names appear in names to tools, preserving InterceptedDefs order.
//
// roleEnum, when non-empty, replaces the delegation tools' static definitions
// with ones whose `role` field lists the live leaf roles (R-ROLE.8) — that is
// what lets an operator- or agent-authored role skill be advertised to the
// model at all, rather than only resolving if the model guesses its name.
// Only the InputSchema varies; Name and Description are untouched, so the
// builder's name-keyed tool-description embedding cache stays valid.
func appendInterceptedTools(tools []ninectx.ToolWithVector, names []string, roleEnum string) []ninectx.ToolWithVector {
	nameSet := make(map[string]bool, len(names))
	for _, n := range names {
		nameSet[n] = true
	}
	rendered := make(map[string]llm.ToolDef)
	if roleEnum != "" {
		for _, def := range agent.SubAgentDefs(roleEnum) {
			rendered[def.Name] = def
		}
	}
	for _, def := range agent.InterceptedDefs {
		if !nameSet[def.Name] {
			continue
		}
		if r, ok := rendered[def.Name]; ok {
			def = r
		}
		tools = append(tools, ninectx.ToolWithVector{Tool: def})
	}
	return tools
}

// build assembles an agent loop for agentID running role. depthGuard is the
// delegation-recursion backstop: delegation tools are registered only when
// role.Delegates and depthGuard > 0, and each spawn passes depthGuard-1
// (R-ROLE.6). role.Interactive must already be the effective value (role
// eligibility AND caller interactivity). gate routes approval-gate prompts to
// the owning interactive session, if any — a sub-agent has role.Interactive
// false but may still be gated through its parent's owner.
func (f *AgentBuilder) build(agentID string, role Role, depthGuard int, gate gateCtx, agentDef *memory.Agent) *agent.Loop {
	lc := f.cfg.Loop
	// Per-agent layout (A4): the loop's memory is the store of the agent this
	// session runs from, so kv/files/vectors/skills/journal are agent-local.
	if f.agentMemory != nil {
		if st := f.agentMemory(agentID); st != nil {
			lc.Memory = st
		}
	}
	d := agent.New()

	// The loop is created after registerCoreTools, so the onConsumed callback
	// captures a pointer that is assigned once the loop exists. This lets
	// queued-message consumption append to the loop's in-memory history —
	// avoiding a clobber by the end-of-turn checkpoint.
	var loop *agent.Loop
	onConsumed := func(text string) {
		if loop != nil {
			loop.AppendUserHistory(text)
		}
	}

	for _, p := range lc.Mgr.Running() {
		if p != nil {
			d.RegisterPlugin(lc.Mgr, p)
		}
	}
	// The agent's skill list scopes the skill tools when the session was run
	// from a stored agent (adr/agents-concept.md A3); nil means daemon-wide.
	var skillAllow []string
	if agentDef != nil && agentDef.Skills != "" {
		_ = json.Unmarshal([]byte(agentDef.Skills), &skillAllow)
	}
	f.registerCoreTools(d, lc, agentID, onConsumed, skillAllow)

	// shellTools are conferred by the session shell, not the role's allowlist —
	// they are granted unfiltered (like gap_report) and pruning in RestrictTo
	// must let them through (adr/predefined-agents-design.md §3.1). Delegation,
	// goal-ownership, and human-output are structural capabilities, so a narrow
	// role that opts into them (e.g. a standing agent with delegates=true) still
	// gets the tools even though its allowlist never lists them.
	var shellTools []string

	// Background-job tools (docs/plugin-capabilities.md §5) are available whenever
	// the job registry — the store — is wired, like tool_list: granted regardless
	// of the role allowlist so an agent can always follow up on a job it started.
	if lc.Memory != nil {
		agent.RegisterJobTools(d, newJobTools(lc.Memory, lc.Mgr, lc.JobWaiters, agentID))
		shellTools = append(shellTools, agent.JobToolNames...)
	}
	// A plugin tool that returns a job id is recorded against this conversation,
	// with the per-conversation cap enforced on admission (§5).
	if lc.Memory != nil {
		d.SetJobStarter(newJobStarterWithTotal(lc.Memory, lc.Mgr, agentID,
			lc.MaxJobsPerConversation, lc.MaxJobsTotal))
	}

	delegates := role.Delegates && depthGuard > 0
	if delegates {
		f.registerSubAgentTools(d, lc, agentID, role, depthGuard, gate)
		shellTools = append(shellTools, subAgentToolNames...)
	}
	// Goal self-management is a shell capability: any goal-owning pursue shell
	// (role.OwnsGoal) or delegating role can read and steer its goal.
	goalMgmt := delegates || role.OwnsGoal
	if goalMgmt {
		agent.RegisterGoalManagement(d, lc.Memory)
		shellTools = append(shellTools, goalSelfMgmtToolNames...)
	}
	// notify_user is the human-output surface for a goal-owning background shell
	// (adr/predefined-agents-design.md §5 piece 2): a standing/pursue session has no
	// conversation, so this is how it reaches a human.
	if role.OwnsGoal && f.cfg.NotifyUser != nil {
		agent.RegisterNotifyUser(d, agentID, f.cfg.NotifyUser)
		shellTools = append(shellTools, "notify_user")
	}
	// ask_human stays interactive-only (R-HITL.1): a sub-agent or background
	// session never raises its own questions. Approval gates are broader — they
	// follow the *owning* session, so a gated tool a sub-agent reaches for is
	// still put to the human who started the conversation (R-HITL.5). That is
	// what stops delegation from being a way around require_approval.
	if role.Interactive && f.cfg.HITL != nil {
		f.registerAskHuman(d, agentID)
	}
	if gate.gated() && f.cfg.HITL != nil && len(f.cfg.ApprovalTools) > 0 {
		f.registerApprovalGates(d, agentID, gate)
	}

	// Catalog meta-tools let the model query the full tool/skill catalogs on
	// demand, covering the once-per-turn ranking blind spot
	// (adr/tool-exposition.md). Granted regardless of the role allowlist — like
	// gap_report — so they are advertised, always-included, and survive
	// RestrictTo. tool_list is the query-free enumeration and needs no embedder;
	// the *_search pair does, since without one there is nothing to rank
	// against. tool_list's and tool_search's handlers are registered below once
	// the tool list exists; skill_search's rides in RegisterSkillTools above.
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
	var processTools []string
	if pc := f.processes.Load(); pc != nil && *pc != nil && role.Conversation {
		processTools = filterByRole(agent.ProcessToolNames, role)
		agent.RegisterProcessTools(d, *pc, agentID, processTools)
	}
	// The board tools (adr/orchestrator-board.md §2.1): granted per role like
	// any other tool, to conversations and worker sub-agents alike — a worker
	// needs board_claim/complete/fail, the orchestrator board_post/list/get.
	var boardTools []string
	if bc := f.board.Load(); bc != nil && *bc != nil {
		boardTools = filterByRole(agent.BoardToolNames, role)
		if len(boardTools) > 0 {
			agent.RegisterBoardTools(d, *bc, agentID, boardTools)
		}
	}
	// Role discovery (adr/orchestrator-board.md §2.2.1) rides the builder's own
	// registry; agent_stop (§2.4) is wired from the daemon.
	roleTools := filterByRole(agent.RoleToolNames, role)
	if len(roleTools) > 0 {
		agent.RegisterRoleTools(d, roleCatalog{f.roles}, roleTools)
	}
	var sessionTools []string
	if sc := f.sessions.Load(); sc != nil && *sc != nil {
		sessionTools = filterByRole([]string{agent.AgentStopName}, role)
		if len(sessionTools) > 0 {
			agent.RegisterSessionTools(d, *sc, agentID, sessionTools)
		}
	}
	// sql_query reads the database. Any loop whose role grants it holds it, a
	// process session's included: it only reads.
	if r := f.sqlReader.Load(); r != nil && *r != nil && len(filterByRole([]string{agent.SQLToolName}, role)) > 0 {
		agent.RegisterSQLTool(d, *r)
		processTools = append(processTools, agent.SQLToolName)
	}

	// go_run (adr/wasm-agents.md §4, P4): gated like sql_query — only a role
	// that grants it gets the handler. Compilation goes through the optional
	// go-toolset MCP plugin (the toolchain stays out of the Nine image);
	// execution goes through the wasm-runner, never the daemon process.
	if len(filterByRole([]string{agent.GoRunToolName}, role)) > 0 {
		agent.RegisterGoRun(d, goCompileViaToolset(lc.Mgr), runWasmOneshot)
	}

	// A deferred or hybrid loop's tool_search is the load path for its indexed
	// tools, so it needs no embedder: it loads by name and ranks lexically.
	deferred := ninectx.Defers(lc.ToolExposition)
	shellTools = append(shellTools, "tool_list", "doc_read", "doc_search")
	if lc.Embedder != nil || deferred {
		shellTools = append(shellTools, "tool_search")
	}
	if lc.Embedder != nil {
		shellTools = append(shellTools, "skill_search")
	}

	// Boundary 2 of R-ROLE.4: for allowlist roles, prune dispatch handlers so
	// a disallowed tool cannot run even if the model hallucinates its name.
	// gap_report survives every allowlist — it is the escape hatch when no
	// allowed tool fits (R-ROLE.5). Wildcard roles keep the full handler set,
	// including the registered-but-unadvertised tools (gap_report,
	// memory_embed/memory_query), exactly as before roles.
	if !role.AllTools {
		// gap_report is the escape hatch (R-ROLE.5) and ask_human is
		// interactive-only by registration (R-HITL.1) — both survive the
		// allowlist prune, so a narrowed role can still reach the operator.
		allow := append([]string{"gap_report", "ask_human"}, role.Tools...)
		allow = append(allow, shellTools...)
		d.RestrictTo(allow)
	}

	// read_file answers for spilled output too, over both namespaces at once
	// (adr/tool-output-spill.md): one read tool is what stops the most common
	// model error there from being possible.
	agent.RegisterSpillReader(d, lc.Memory)

	// Boundary 1 of R-ROLE.4: the advertised tool list. The role enum is
	// rendered from the live registry only for roles that can delegate —
	// nothing else advertises run_agent, so nothing else needs it (R-ROLE.8).
	var roleEnum string
	if delegates {
		roleEnum = f.roles.RoleEnum()
	}

	assembleTools := func() []ninectx.ToolWithVector {
		tools := buildToolList(lc, role, shellTools, roleEnum)
		tools = appendInterceptedTools(tools, processTools, roleEnum)
		tools = appendInterceptedTools(tools, boardTools, roleEnum)
		tools = appendInterceptedTools(tools, roleTools, roleEnum)
		tools = appendInterceptedTools(tools, sessionTools, roleEnum)
		if role.Interactive && f.cfg.HITL != nil {
			tools = append(tools, ninectx.ToolWithVector{Tool: agent.AskHumanDef})
		}

		// Every tool without a toolkit yet is one Nine names. A deferred loop
		// advertises the tool_search that loads by name.
		for i := range tools {
			if tools[i].Toolkit == "" {
				annotateBuiltin(&tools[i])
			}
			if deferred && tools[i].Tool.Name == agent.ToolSearchDeferredDef.Name {
				tools[i].Tool = agent.ToolSearchDeferredDef
			}
		}

		// Populate each tool's description embedding (cached) so the context builder
		// ranks non-always tools by relevance to the query rather than insertion order.
		for i := range tools {
			tools[i].Vector = f.toolVector(lc.Embedder, tools[i].Tool)
		}
		return tools
	}
	tools := assembleTools()

	// tool_search ranks — and tool_list enumerates — the finalized advertised set
	// (vectors populated above), so register them now that `tools` is complete.
	// Once the loop exists they read its live set, so a per-turn refresh (below)
	// is what these surfaces see (adr/agents-concept.md A7, Q32).
	getTools := func() []ninectx.ToolWithVector {
		if loop != nil {
			return loop.CurrentTools()
		}
		return tools
	}
	var promotions *agent.Promotions
	if deferred {
		// A sub-agent's loop is built here too, with its own set: it starts from
		// its role's resident set, not its parent's promotions.
		promotions = agent.NewPromotions()
		agent.RegisterDeferredToolSearch(d, lc.Embedder, getTools, promotions)
	} else {
		agent.RegisterToolSearch(d, lc.Embedder, getTools)
	}
	agent.RegisterToolList(d, getTools)

	alwaysTools := filterByRole(append([]string{}, coreToolNames...), role)
	alwaysTools = append(alwaysTools, shellTools...)
	if role.Interactive && f.cfg.HITL != nil {
		alwaysTools = append(alwaysTools, agent.AskHumanDef.Name)
	}

	perLoopBuilder := ninectx.New(ninectx.Config{
		Budget:      lc.ContextBudget,
		ToolTopN:    lc.ToolTopN,
		AlwaysTools: alwaysTools,
		Exposition:  lc.ToolExposition,
		Resident:    append(slices.Clone(defaultResidentTools), lc.ResidentTools...),
		Picks:       lc.HybridPicks,
		Calibration: f.calibration,
	})

	var selfModelFn func(ctx context.Context, queryVec []float32) string
	if lc.Assembler != nil {
		selfModelFn = lc.Assembler.Build
	}
	// A stored agent's own self-model source replaces the daemon-wide one for
	// sessions run from it (adr/agents-concept.md A3).
	if agentDef != nil && agentDef.SelfModel != "" {
		selfModelFn = func(context.Context, []float32) string {
			return "## Self-model (this agent)\n```json\n" + agentDef.SelfModel + "\n```"
		}
	}

	// Pull-surface a recorded related prior session (adr/reactive-events.md §5),
	// only when the indexer that populates the store is itself enabled and an
	// embedder is present to rank relevance to the current query.
	var relatedFn func(ctx context.Context, queryVec []float32) string
	if lc.RelatedSessions && lc.Embedder != nil && lc.Memory != nil {
		relatedFn = relatedEnrichmentFn(lc.Memory, agentID)
	}

	// Pull-surface stored key-value memories relevant to the current query. Same
	// preconditions as related sessions: needs an embedder to rank and the store
	// to read; disabled via [memory] surface_memories.
	var memoryFn func(ctx context.Context, queryVec []float32) string
	if lc.SurfaceMemories && lc.Embedder != nil && lc.Memory != nil {
		memoryFn = memoryEnrichmentFn(lc.Memory)
	}

	// Surface the conversation's outstanding background jobs, so remembering an
	// in-flight job is structural rather than left to the model (§5). Needs only
	// the store — no embedder — and is placed first so the shared enrichment cap
	// never truncates it away.
	var jobsFn func(ctx context.Context, queryVec []float32) string
	if lc.Memory != nil {
		jobsFn = jobsEnrichmentFn(lc.Memory, agentID)
	}

	// The loop exposes a single enrichment channel (context builder priority 2.6,
	// shared token cap), so the pull-surfacers are composed into one.
	enrichmentFn := composeEnrichment(jobsFn, relatedFn, memoryFn)

	// The role body is the persona; an empty body falls back to the daemon's
	// configured system prompt (R-ROLE.3). This is what gives leaves their
	// finite-task stance instead of the orchestrator prompt (R-ROLE.10).
	systemCore := role.SystemPrompt
	if systemCore == "" {
		systemCore = lc.SystemPrompt
	}
	// Role-selection steering is composed here rather than baked into the
	// daemon prompt, so it reaches every worker that can actually delegate —
	// including one running a role with its own body, which never sees the
	// daemon prompt at all (the executor is exactly that case). Roles that
	// cannot delegate never get run_agent, so steering them would be dead
	// text (R-ROLE.8).
	if delegates {
		systemCore += DelegationSteering(f.roles.LeafRoles(), f.roles.DefaultLeaf())
	}

	analystPrompt := ""
	if analyst := f.roles.Resolve(AnalystRole); analyst.Name == AnalystRole {
		analystPrompt = analyst.SystemPrompt
	}

	// Plan-approval checkpoint: interactive sessions only (R-HITL.1), and only when
	// the plan intends to use a risky tool (on-risky, reusing require_approval  as the single source of truth)
	// approve -> proceed; any other answer is folded in as clarification that re-runs analysis
	var planReviewFn func(ctx context.Context, plan string) (agent.PlanDecision, error)
	if role.Interactive && f.cfg.HITL != nil && f.cfg.PlanApproval != config.PlanApprovalModeOff {
		approval := f.cfg.ApprovalTools
		onRisky := f.cfg.PlanApproval != config.PlanApprovalModeOn // "on" always prompts; on-risky (default) filters
		planReviewFn = func(ctx context.Context, plan string) (agent.PlanDecision, error) {
			if onRisky && !planMentionRiskyTool(plan, approval) {
				return agent.PlanDecision{Proceed: true}, nil
			}

			answer, err := f.cfg.HITL.Ask(ctx, agentID, plan, []string{"approve", "clarify"})
			if err != nil {
				return agent.PlanDecision{}, err
			}

			if answer == "approve" {
				return agent.PlanDecision{Proceed: true}, nil
			}

			return agent.PlanDecision{Proceed: false, Clarification: answer}, nil
		}
	}

	// Context-management mode (adr/context-compaction.md): the agent's own
	// setting wins; an unset agent inherits the daemon's [context] mode
	// default; "" means trim.
	contextMode := f.cfg.Loop.ContextMode
	if agentDef != nil && agentDef.Context != "" {
		contextMode = agentDef.Context
	}

	l := agent.NewLoop(agent.Config{
		Role:       role.Name,
		ContextMode: contextMode,
		// Every loop is built here — root sessions via BuildForRole, sub-agents
		// via the spawn path — each with its own id, so a sub-agent reports the
		// session it actually is rather than its parent's.
		SessionID:      agentID,
		Taint:          newTaint(lc.Memory, agentID, lc.WorkspaceRoot),
		SystemCore:     systemCore,
		Priority:       llm.PriorityConversation,
		MaxTokens:      lc.maxReplyTokens(),
		Tools:          tools,
		// Live grants (adr/agents-concept.md A7, Q32): at the start of every
		// turn the advertised set and the dispatcher's plugin handlers are
		// re-resolved from the live plugin roster, so a plugin installed while
		// this loop runs is offered — and callable, within the role's
		// allowlist — from the next turn. Never mid-turn.
		ToolsForTurn: func() []ninectx.ToolWithVector {
			d.RefreshPlugins(lc.Mgr, func(n string) bool {
				return role.AllTools || slices.Contains(role.Tools, n)
			})
			return assembleTools()
		},
		Embedder:       lc.Embedder,
		SelfModelFn:    selfModelFn,
		EnrichmentFn:   enrichmentFn,
		ThinkPolicy:    agent.DefaultThinkPolicy,
		AnalysisPrompt: analystPrompt,
		PlanMode:       f.cfg.PlanMode,
		PlanReviewFn:   planReviewFn,
		Promotions:     promotions,
		PromotedBudget: lc.PromotedBudget,
		QueuedMessagesFn: func() int {
			if lc.Memory == nil {
				return 0
			}
			count, err := lc.Memory.UnconsumedMessagesCount(agentID)
			if err != nil {
				return 0
			}
			return count
		},
	}, perLoopBuilder, f.queuePtr.Load(), d)
	loop = l
	return l
}

// planMentionRiskyTool checks the presence of risky tools in a plan
func planMentionRiskyTool(plan string, riskyTools []string) bool {
	for _, t := range riskyTools {
		if t != "" && strings.Contains(plan, t) {
			return true
		}
	}

	return false
}

// registerCoreTools registers the gap-report, memory/file, and skill tools
// available to every role (allowlist pruning happens afterwards in build).
func (f *AgentBuilder) registerCoreTools(d *agent.Dispatcher, lc LoopConfig, agentID string, onConsumed func(string), skillAllow []string) {
	agent.RegisterGapReport(d, func(desc string) {
		f.cfg.Sup.Post(Event{Kind: EventGapReported, AgentID: agentID, Payload: desc})
	})
	// The path out of a ceiling refusal. Unlike gap_report, this one is advertised
	// (coreToolNames), because a refusal that names a tool the model cannot see is
	// not a usable signal.
	if f.cfg.RequestCapability != nil {
		agent.RegisterCapabilityRequest(d, f.cfg.RequestCapability(agentID))
	}
	agent.RegisterMemoryTools(d, lc.Memory, lc.Embedder, protectedKeyPrefixes, lc.SurfaceMemories)
	// The shipped tools are plain Go handlers now (adr/modular_nine.md §9.10),
	// wired directly in the dispatcher, confined to the workspace root.
	agent.RegisterShippedTools(d, lc.WorkspaceRoot)
	// The workspace index, when one is configured: file_search_text then covers
	// the operator's directory as well as the store, and list_files exists.
	d.SetWorkspace(lc.Workspace)
	agent.RegisterSkillTools(d, lc.Memory, lc.Embedder, skillAllow)
	agent.RegisterDocTools(d, lc.Memory, lc.Embedder)
	agent.RegisterQueuedTools(d, lc.Memory, func() string { return agentID }, onConsumed)
	// Over-cap tool results spill to the file store and come back by path, for
	// this loop and any sub-agent loop built from it.
	d.SetMaxOutputTokens(lc.MaxToolOutputTokens) // no-op when unset
	registerLargeOutput(d, lc.Memory, agentID, lc.WorkspaceRoot)
}

// directCallAgentID attributes work done on the plugin_call path — gap reports,
// spilled tool output — to the client rather than to any conversation.
const directCallAgentID = "direct-call"

// CoreDispatcher returns a dispatcher carrying just the core-intercepted tools,
// for callers that invoke one outside any agent loop — the daemon's plugin_call
// path (docs/daemon.md), which has no loop and no role to build one from.
//
// It goes through the same registerCoreTools the loops use, so the direct call
// runs the same handler the model would, and neither surface can drift from the
// other. There is no role here to restrict against: plugin_call is an operator
// surface that already reaches every plugin tool, so role scoping would be
// scoping the wrong actor.
//
// Sandboxed tools are deliberately NOT registered here. plugin_call must reach
// them (R-PROTO.5, to match list_tools), but this dispatcher is built once at
// assembly and RegisterSandboxed snapshots the tool set — so a tool added by
// `nine tools reload` would never appear on this surface. The daemon resolves
// them against the live host instead (handlePluginCall).
func (f *AgentBuilder) CoreDispatcher() *agent.Dispatcher {
	d := agent.New()
	f.registerCoreTools(d, f.cfg.Loop, directCallAgentID, nil, nil)
	registerLLMCompleteTool(d, func() *llm.Queue { return f.queuePtr.Load() })
	return d
}

// registerSubAgentTools registers run_agent/run_agents/workflow/goal tools
// for a delegating role. Spawned children run the leaf role named by the
// delegation call (default executor) with depthGuard-1 (R-ROLE.6/8/9).
func (f *AgentBuilder) registerSubAgentTools(d *agent.Dispatcher, lc LoopConfig, agentID string, role Role, depthGuard int, gate gateCtx) {
	// boardCtrl is the board a run is recorded on, or nil when the board is
	// not wired (adr/orchestrator-board.md §2.3: every run shares one record).
	var bc agent.BoardControl
	if p := f.board.Load(); p != nil && *p != nil {
		bc = *p
	}

	// prepare spawns the bookkeeping for one sub-agent run: the session id, the
	// role, the prompt, and — when the board is wired — the board task the run
	// is recorded on (claimed by the child). It returns the board task id (""
	// when the board is off or the record failed, which never fails the run).
	prepare := func(parentID, task, extraCtx, roleName string, wait bool) (subID, taskID string, leaf Role, prompt string) {
		leaf = f.roles.ResolveLeaf(roleName)
		subID = newUUID()
		prompt = task
		if extraCtx != "" {
			prompt = extraCtx + "\n\n" + task
		}
		if bc != nil {
			source := memory.BoardSourceRunAgent
			if !wait {
				source = memory.BoardSourceDetached
			}
			if t, err := bc.RecordRun(parentID, truncate(task, 80), prompt, source); err == nil {
				taskID = t.ID
				if _, err := bc.Claim(subID, t.ID); err != nil {
					slog.Warn("board: claim spawned run", "task", t.ID, "err", err)
				}
			}
		}
		f.emitProgressEvent(parentID, protocol.NewSubAgentStartMsg(parentID, subID, task, leaf.Name))
		slog.Info("sub_agent_start", "parent_id", parentID, "sub_id", subID, "role", leaf.Name, "task", truncate(task, 80))
		return subID, taskID, leaf, prompt
	}

	// run executes one prepared sub-agent and records the outcome on its board
	// task, if any.
	run := func(ctx context.Context, parentID, task, subID, taskID string, leaf Role, prompt string) agent.SubAgentResult {
		removeSubAgent := f.trackSubAgent(subID, task, leaf.Name)
		spawnStart := time.Now()
		// The child inherits this loop's gate owner, so an approval prompt from
		// any delegation depth still lands on the session a human is watching.
		// Forward the sub-agent's tool events to the parent's progress stream,
		// prefixed with the sub-agent's role so a client can distinguish them.
		subProgress := func(msg protocol.Msg) {
			switch msg.Type {
			case protocol.TypeToolStart, protocol.TypeToolEnd:
				msg.AgentID = parentID
				msg.SubAgentID = subID
				msg.Role = leaf.Name
			}
			f.emitProgressEvent(parentID, msg)
		}
		// [agents].spawn = "wasm": the sub-agent loop runs as a Wasm module in
		// the wasm-runner child (adr/wasm-agents.md); "process" runs a
		// `nine agent-worker` child; otherwise the in-process loop.
		if f.cfg.SpawnAgentsAsWasm {
			if res, ok := f.runSubAgentWasm(ctx, parentID, task, subID, taskID, leaf, prompt); ok {
				removeSubAgent()
				status := "done"
				switch {
				case errors.Is(res.Err, context.DeadlineExceeded):
					status = "timed_out"
				case res.Err != nil:
					status = "failed"
				}
				if bc != nil && taskID != "" {
					if res.Err == nil {
						_, ferr := bc.Complete(subID, taskID, res.Result)
						if ferr != nil {
							slog.Warn("board: complete run", "task", taskID, "err", ferr)
						}
					} else {
						_, ferr := bc.Fail(subID, taskID, res.Err.Error())
						if ferr != nil {
							slog.Warn("board: fail run", "task", taskID, "err", ferr)
						}
					}
				}
				slog.Info("sub_agent_end", "sub_id", subID, "status", status, "mode", "wasm", "elapsed_ms", time.Since(spawnStart).Milliseconds())
				f.emitProgressEvent(parentID, protocol.NewSubAgentEndMsg(parentID, subID, task, status, leaf.Name))
				return res
			}
		}
		if f.cfg.SpawnAgentsAsProcess {
			if res, ok := f.runSubAgentProcess(ctx, parentID, task, subID, taskID, leaf, prompt); ok {
				removeSubAgent()
				status := "done"
				switch {
				case errors.Is(res.Err, context.DeadlineExceeded):
					status = "timed_out"
				case res.Err != nil:
					status = "failed"
				}
				if bc != nil && taskID != "" {
					if res.Err == nil {
						_, ferr := bc.Complete(subID, taskID, res.Result)
						if ferr != nil {
							slog.Warn("board: complete run", "task", taskID, "err", ferr)
						}
					} else {
						_, ferr := bc.Fail(subID, taskID, res.Err.Error())
						if ferr != nil {
							slog.Warn("board: fail run", "task", taskID, "err", ferr)
						}
					}
				}
				slog.Info("sub_agent_end", "sub_id", subID, "status", status, "mode", "process", "elapsed_ms", time.Since(spawnStart).Milliseconds())
				f.emitProgressEvent(parentID, protocol.NewSubAgentEndMsg(parentID, subID, task, status, leaf.Name))
				return res
			}
		}
		result, err := RunSubAgentSync(ctx, subID, prompt, f.build(subID, leaf, depthGuard-1, f.subGate(gate, leaf.Name, task), nil), f.sink, subProgress)
		removeSubAgent()
		status := "done"
		switch {
		case errors.Is(err, context.DeadlineExceeded):
			status = "timed_out"
		case err != nil:
			status = "failed"
		}
		if bc != nil && taskID != "" {
			if err == nil {
				_, ferr := bc.Complete(subID, taskID, result)
				if ferr != nil {
					slog.Warn("board: complete run", "task", taskID, "err", ferr)
				}
			} else {
				_, ferr := bc.Fail(subID, taskID, err.Error())
				if ferr != nil {
					slog.Warn("board: fail run", "task", taskID, "err", ferr)
				}
			}
		}
		slog.Info("sub_agent_end", "sub_id", subID, "status", status, "elapsed_ms", time.Since(spawnStart).Milliseconds())
		f.emitProgressEvent(parentID, protocol.NewSubAgentEndMsg(parentID, subID, task, status, leaf.Name))
		return agent.SubAgentResult{Task: task, Result: result, Err: err}
	}

	spawnOne := func(ctx context.Context, parentID, task, extraCtx, roleName string, wait bool) agent.SubAgentResult {
		subID, taskID, leaf, prompt := prepare(parentID, task, extraCtx, roleName, wait)
		return run(ctx, parentID, task, subID, taskID, leaf, prompt)
	}

	agent.RegisterRunAgent(d, func(ctx context.Context, task, extraCtx, roleName string, wait bool) (string, error) {
		if !wait {
			// Detached (adr/orchestrator-board.md §2.3): spawn without blocking
			// and return the board task id; the result is delivered as a
			// restricted turn when the task completes. The child outlives this
			// turn, so it runs on a context the turn's end cannot cancel.
			subID, taskID, leaf, prompt := prepare(agentID, task, extraCtx, roleName, false)
			go run(context.WithoutCancel(ctx), agentID, task, subID, taskID, leaf, prompt)
			return fmt.Sprintf("Spawned sub-agent %s; the run is on the board as %s. The result is delivered to you when it completes.", subID, taskID), nil
		}
		r := spawnOne(ctx, agentID, task, extraCtx, roleName, true)
		return r.Result, r.Err
	})

	agent.RegisterRunAgents(d, func(ctx context.Context, tasks []agent.SubAgentTask, timeoutSecs int) []agent.SubAgentResult {
		if timeoutSecs < minSubAgentTimeoutSeconds {
			timeoutSecs = f.cfg.TaskTimeoutSeconds
			if timeoutSecs <= 0 {
				timeoutSecs = 1800
			}
		}
		tctx, cancel := context.WithTimeout(ctx, time.Duration(timeoutSecs)*time.Second)
		defer cancel()

		results := make([]agent.SubAgentResult, len(tasks))
		var wg sync.WaitGroup
		for i, t := range tasks {
			wg.Add(1)
			go func(i int, t agent.SubAgentTask) {
				defer wg.Done()
				results[i] = spawnOne(tctx, agentID, t.Task, t.Context, t.Role, true)
			}(i, t)
		}
		wg.Wait()
		return results
	})

	agent.RegisterWorkflowTools(d, agentID, lc.Memory, func(ctx context.Context, task, extraCtx string) (string, error) {
		r := spawnOne(ctx, agentID, task, extraCtx, "", true)
		return r.Result, r.Err
	})

	// Only goal-spawning roles (the orchestrator) can spawn background pursue
	// sessions for the top-level goals they create (was: depth == 0).
	var goalSpawn agent.GoalSessionSpawnFn
	if role.SpawnsGoals {
		if p := f.goalSpawnFn.Load(); p != nil {
			goalSpawn = *p
		}
	}
	agent.RegisterGoalCreate(d, agentID, lc.Memory, goalSpawn)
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
type gateCtx struct {
	owner  string
	origin string
}

// gated reports whether this loop should enforce approval gates.
func (g gateCtx) gated() bool { return g.owner != "" }

// subGate derives the gate context for a sub-agent spawned by a loop running
// under g. Gating stops at the parent when [hitl].gate_sub_agents is off.
func (f *AgentBuilder) subGate(g gateCtx, roleName, task string) gateCtx {
	if !g.gated() || !f.cfg.GateSubAgents {
		return gateCtx{}
	}
	return gateCtx{owner: g.owner, origin: fmt.Sprintf("sub-agent %q · %s", roleName, truncate(task, 60))}
}

// registerAskHuman registers the ask_human tool. Interactive sessions only
// (R-HITL.1) — a sub-agent is a bounded worker, not a conversational
// participant, so it never gets to raise its own questions.
func (f *AgentBuilder) registerAskHuman(d *agent.Dispatcher, agentID string) {
	agent.RegisterAskHuman(d, agentID, f.cfg.HITL.Ask)
}

// registerApprovalGates arms the [hitl].require_approval gates for a loop
// owned by an interactive session, routing each prompt through HITL.AskFrom so
// a client has one rendering path (R-HITL.5). askerID is this loop's own agent
// ID — it keys the persisted request, keeping parallel sub-agents from
// colliding on a single pending row.
// genGated are the generated-tier tools (tool_write/js_eval) armed under
// [tools.agent].require_approval; empty when that tier is off or set to "never".
// They share the one dispatcher gate with the [hitl] list, so the callback
// branches on the name: a generated tool under "on_capability" is only prompted
// when its declared capabilities are non-empty (§9.4), while every [hitl] entry
// and every generated tool under "always" prompts unconditionally.
func (f *AgentBuilder) registerApprovalGates(d *agent.Dispatcher, askerID string, gate gateCtx) {
	hitl := f.cfg.HITL
	names := append([]string{}, f.cfg.ApprovalTools...)

	d.SetApproval(names, func(ctx context.Context, toolName string, args json.RawMessage) error {
		// A path names the file; a diff names the change, which is what the
		// human is actually being asked about (approval_diff.go).
		question := approvalQuestion(toolName, args)
		if diff := approvalDiff(ctx, d, toolName, args); diff != "" {
			question = approvalQuestionWithDiff(toolName, args, diff)
		}
		ans, err := hitl.AskFrom(ctx, askerID, gate.owner, gate.origin, question, nil)
		if err != nil {
			return &agent.ApprovalError{Err: fmt.Errorf("tool %s approval failed: %w", toolName, err)}
		}
		if !strings.HasPrefix(strings.ToLower(strings.TrimSpace(ans)), "y") {
			return &agent.ApprovalError{Err: fmt.Errorf("tool %s rejected by user", toolName)}
		}
		return nil
	})
}

// truncate shortens s to at most n runes, appending an ellipsis when it cuts.
func truncate(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n]) + "..."
}

// approvalQuestion builds a tool-aware approval prompt: shell shows its
// command, a file tool its path, everything else truncated JSON args.
func approvalQuestion(toolName string, args json.RawMessage) string {
	var detail string
	var fields map[string]json.RawMessage
	_ = json.Unmarshal(args, &fields)
	unquote := func(key string) string {
		var s string
		if raw, ok := fields[key]; ok {
			_ = json.Unmarshal(raw, &s)
		}
		return s
	}
	switch toolName {
	case "shell":
		detail = "Command: " + unquote("command")
	case "write_file", "edit_file", "delete_file":
		detail = "Path: " + unquote("path")
	default:
		a := strings.TrimSpace(string(args))
		if len(a) > 200 {
			a = a[:200] + "…"
		}
		detail = "Args: " + a
	}
	return fmt.Sprintf("Run tool %q?\n\n%s\n\nEnter \"yes\" to proceed, anything else to cancel.", toolName, detail)
}

// approvalQuestionWithDiff is approvalQuestion for a file tool whose change can
// be shown. The path stays — it says which file — and the diff follows it.
func approvalQuestionWithDiff(toolName string, args json.RawMessage, diff string) string {
	var fields map[string]json.RawMessage
	_ = json.Unmarshal(args, &fields)
	var path string
	if raw, ok := fields["path"]; ok {
		_ = json.Unmarshal(raw, &path)
	}
	return fmt.Sprintf(
		"Run tool %q?\n\nPath: %s\n\n%s\n\nEnter \"yes\" to proceed, anything else to cancel.",
		toolName, path, diff)
}

func filterByRole(names []string, role Role) []string {
	if role.AllTools {
		return names
	}
	allowed := make(map[string]bool, len(role.Tools))
	for _, n := range role.Tools {
		allowed[n] = true
	}
	var out []string
	for _, n := range names {
		if allowed[n] {
			out = append(out, n)
		}
	}
	return out
}

// buildToolList constructs the advertised tool list for a loop: plugin tools,
// the always-available core tools, and (for delegating roles with depthGuard
// remaining) the run_agent/workflow/goal tools — intersected with the role's
// allowlist (boundary 1 of R-ROLE.4).
func buildToolList(lc LoopConfig, role Role, shellTools []string, roleEnum string) []ninectx.ToolWithVector {
	var tools []ninectx.ToolWithVector
	for _, p := range lc.Mgr.Running() {
		if p == nil {
			continue
		}
		for _, td := range p.Tools {
			if !role.AllTools && !slices.Contains(role.Tools, td.Name) {
				continue
			}
			tw := ninectx.ToolWithVector{Tool: td.ToLLMDef()}
			annotateExternal(&tw, pluginToolkit(p.Name))
			tools = append(tools, tw)
		}
	}
	// The shipped tools translated to Go (adr/modular_nine.md §9.10) are
	// advertised like the host's shipped tools were: builtin toolkit, same role
	// allowlist intersection, same name-sorted order the host's Tools() produced,
	// so context snapshots do not reshuffle.
	shipped := agent.ShippedDefs()
	sort.Slice(shipped, func(i, j int) bool { return shipped[i].Name < shipped[j].Name })
	for _, def := range shipped {
		if !role.AllTools && !slices.Contains(role.Tools, def.Name) {
			continue
		}
		tw := ninectx.ToolWithVector{Tool: def}
		annotateBuiltin(&tw)
		tools = append(tools, tw)
	}

	tools = appendInterceptedTools(tools, filterByRole(coreToolNames, role), roleEnum)
	// Shell-conferred tools (delegation, goal self-management, notify_user) are
	// advertised unfiltered — the shell grants them, not the role's allowlist
	// (adr/predefined-agents-design.md §3.1).
	tools = appendInterceptedTools(tools, shellTools, roleEnum)
	return tools
}

func (f *AgentBuilder) trackSubAgent(id, description, role string) (remove func()) {
	f.subAgentMu.Lock()
	f.activeSubAgents = append(f.activeSubAgents, protocol.SubAgentInfo{ID: id, Description: description, Role: role})
	f.subAgentMu.Unlock()
	return func() {
		f.subAgentMu.Lock()
		for i, s := range f.activeSubAgents {
			if s.ID == id {
				f.activeSubAgents = append(f.activeSubAgents[:i], f.activeSubAgents[i+1:]...)
				break
			}
		}
		f.subAgentMu.Unlock()
	}
}

// defaultMaxReplyTokens is the reply cap when LoopConfig.MaxTokens is unset;
// it matches config.DefaultMaxReplyTokens.
const defaultMaxReplyTokens = 8192

func (lc LoopConfig) maxReplyTokens() int {
	if lc.MaxTokens > 0 {
		return lc.MaxTokens
	}
	return defaultMaxReplyTokens
}
