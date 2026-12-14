package runtime

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"time"

	"nine/internal/agent"
	"nine/internal/config"
	"nine/internal/embed"
	"nine/internal/llm"
	"nine/internal/memory"
	notifypkg "nine/internal/notify"
	"nine/internal/plugin"
	"nine/internal/selfmodel"
	"nine/internal/sqldb"
)

// Assembly is the wired-but-not-started daemon core shared by the production
// entrypoint (cmd/nine/daemon.go) and the in-process eval harness
// (tests/evals/runner/harness.go). Both construct the same stores, supervisor,
// self-model assembler, agent builder, daemon, and event sink over an injected
// store / plugin manager / provider queue; Assemble centralizes that wiring so
// the harness cannot silently drift from production (docs/evals.md §5).
//
// Assemble deliberately does NOT perform the production-only bootstrap the
// harness omits by design — resume, standing agents, self-reflection,
// journal/workflow scrub, instance-name resolution, or out-of-band subscribers.
// Those stay in cmd/nine/daemon.go and run against the returned Daemon.
type Assembly struct {
	Daemon     *Daemon
	Builder    *AgentBuilder
	Supervisor *Supervisor
	Assembler  *selfmodel.Assembler
	EventSink  EventSink
	// Core is the dispatcher the daemon's plugin_call path and the process
	// runner's tool caller share; tests can register fixture tools on it.
	Core *agent.Dispatcher
	// Processes runs every process.
	Processes *StandingRunner

	// P4 worker seam (adr/agent-processes.md P4): how the supervisor consumer
	// and the related-session indexer run — in-process or as children of
	// WorkerBin. StartSupervisor/StartIndexer encapsulate the choice so
	// production and the eval harness share it.
	store             *memory.Store
	embedder          embed.Embedder
	socketPath        string
	workerBin         string
	relatedSessions   bool
	supervisorProcess bool
	indexerProcess    bool
}

// AssemblyConfig carries the inputs to Assemble. Values the production daemon and
// the eval harness legitimately source differently (nine.toml vs. an eval Case)
// are fields here; the wiring that must stay identical between the two lives in
// Assemble. See LoopConfig and AgentBuilderConfig for the behavioral knobs.
type AssemblyConfig struct {
	SocketPath string
	Store      *memory.Store
	// AgentStores, when set, is the per-agent layout (adr/agents-concept.md A4):
	// Store is its registry db, and AgentStores provides the per-agent dbs. The
	// daemon's query backend becomes a router over them.
	AgentStores *memory.AgentStores
	Plugins     *plugin.Manager
	Embedder    embed.Embedder

	// Loop / builder behavior.
	ContextBudget int
	// MaxTokens caps one reply of an agent loop's call ([llm] max_tokens);
	// 0 keeps the builder's default.
	MaxTokens    int
	SystemPrompt string

	// Runtime describes where the daemon is running (config.RuntimeLabel), shown
	// to the model in the self-model's Environment block. Empty omits the line —
	// which is what the eval harness wants, since a case's environment is the
	// harness's, not the operator's.
	Runtime         string
	RelatedSessions bool
	SurfaceMemories bool
	// MaxToolOutputTokens mirrors [tools] max_output_tokens; 0 keeps the default.
	MaxToolOutputTokens int
	// ToolExposition, ResidentTools, PromotedBudget, HybridPicks and ToolTopN
	// mirror [context]. ContextMode is its mode: the daemon default context-
	// management mode for agents that do not set their own.
	ContextMode    string
	ToolExposition string
	ResidentTools  []string
	PromotedBudget int
	HybridPicks    int
	ToolTopN       int
	// MaxJobsPerConversation mirrors [plugins] max_jobs_per_conversation; 0 default.
	MaxJobsPerConversation int
	// MaxJobsTotal mirrors [plugins] max_jobs_total; 0 default.
	MaxJobsTotal int
	// JobWaiters is shared with the job sweeper so job_wait blocks on completion
	// signals rather than polling. Production passes one; the harness leaves it nil.
	JobWaiters         *JobWaiters
	Queue              *llm.Queue
	TaskTimeoutSeconds int
	HITL               *HITL
	ApprovalTools      []string
	// Workspace is the index over [workspace].root, or nil when unset.
	Workspace agent.WorkspaceBackend
	// WorkspaceRoot is [workspace].root itself, for the ref resolver.
	WorkspaceRoot      string
	GateSubAgents      bool
	PlanApproval       string
	PlanMode           string
	DefaultLeafRole    string
	MaxDelegationDepth int
	// WasmRunnerBin is the nine-wasm-runner binary exec'd for wasm spawns;
	// empty means "<nine binary dir>/nine-wasm-runner". WasmAgentModule is the
	// agent module passed to the runner; empty means
	// "<nine binary dir>/agent-wasip1.wasm".
	WasmRunnerBin    string
	WasmAgentModule  string
	// WorkerMaxMemoryMB mirrors [agents].max_memory_mb.
	WorkerMaxMemoryMB int64
	// WorkerBin is the nine binary exec'd for P4 worker children
	// (supervisor-worker, indexer-worker) and agent-worker children when
	// SpawnAgentsAsProcess is set; empty means os.Executable(). The eval
	// harness points it at NINE_BINARY (the test binary has no subcommands).
	WorkerBin string
	// SelfReflectionInterval is [daemon].self_reflection: the per-session
	// reflection cadence. 0 means off. Reflection runs as a child agent per
	// session (reflect_agent.go), not as one global process.
	SelfReflectionInterval time.Duration
	// SupervisorProcess mirrors [daemon].supervisor_process (P4): the
	// supervisor's consumer runs as a `nine supervisor-worker` child instead
	// of in-process.
	SupervisorProcess bool
	// IndexerProcess mirrors [daemon].related_sessions_index_process (P4): the
	// related-session indexer runs as a `nine indexer-worker` child instead of
	// an in-process subscriber.
	IndexerProcess bool
	// NotificationSinks mirrors [notifications] sink blocks (F-e): the
	// human-facing feed is also pushed to these outbound sinks.
	NotificationSinks []config.NotificationSinkConfig
	MaxRunning         int // [processes] max_running
	// ProcessBudget is [processes] budget; zero fields take the defaults.
	ProcessBudget config.BudgetConfig
	// MaxDepth is [processes] max_depth; <= 0 is the default.
	MaxDepth int
	// Board is the [board] table (adr/orchestrator-board.md §2.4); zero fields
	// take the defaults.
	Board config.BoardConfig
	// Database is the database: written by live processes through nine:sql,
	// read through sql_query. Nil leaves both out.
	Database *sqldb.DB
	// JobMinDelayMS and JobWorkers bound the process runner's calls, as they do
	// the job sweeper's ([tools] job_min_delay_ms, job_workers); 0 is the default.
	JobMinDelayMS int
	JobWorkers    int

	// RoleFactory optionally decorates the builder's BuildForRole before it is
	// handed to the daemon. Production passes nil (BuildForRole is used as-is);
	// the eval harness passes a wrapper that forces a case's declared role. The
	// argument is the builder's own BuildForRole.
	RoleFactory func(LoopFactory) LoopFactory
}

// processToolCaller runs a standing tool's tick: Go builtins through the core
// dispatcher, MCP plugin tools through the plugin manager.
type processToolCaller struct {
	core *agent.Dispatcher
	mgr  *plugin.Manager
}

// CallProcessTool implements ProcessToolCaller.
func (c processToolCaller) CallProcessTool(ctx context.Context, tool string, args json.RawMessage) (string, error) {
	if c.core != nil && c.core.Has(tool) {
		cr, err := c.core.Dispatch(ctx, tool, args)
		if err != nil {
			return "", err
		}
		return cr.Output, nil
	}
	if c.mgr != nil {
		for _, p := range c.mgr.Running() {
			for _, t := range p.Tools {
				if t.Name == tool {
					cr, err := c.mgr.Call(ctx, p, tool, args)
					if err != nil {
						return "", err
					}
					return cr.Output, nil
				}
			}
		}
	}
	return "", fmt.Errorf("unknown tool: %s", tool)
}

// Assemble builds and wires the daemon core from c and returns it stopped. The
// caller starts the supervisor and the daemon, and (in production) layers on the
// bootstrap Assembly documents as intentionally omitted.
func Assemble(c AssemblyConfig) *Assembly {
	ckpt, notif, notifAdd := NewStores(c.Store)

	// The human-facing notification feed. Shared by notify_user and by a capability
	// request, which is the one message an operator must see even though no session
	// of theirs produced it.
	notifyUser := func(agentID, text string) {
		if err := c.Store.UserNotificationCreate(memory.NewID(), agentID, text); err != nil {
			slog.Warn("post user notification", "agent_id", agentID, "err", err)
		}
	}

	supervisor := NewSupervisor(64)
	supervisor.Attach(c.Store)

	assembler := selfmodel.New(c.Store, c.Embedder, c.Plugins.ListRunning, c.Runtime)

	builder := NewAgentBuilder(AgentBuilderConfig{
		Loop: LoopConfig{
			Mgr:                    c.Plugins,
			Embedder:               c.Embedder,
			Memory:                 c.Store,
			ContextBudget:          c.ContextBudget,
			ContextMode:            c.ContextMode,
			MaxTokens:              c.MaxTokens,
			SystemPrompt:           c.SystemPrompt,
			Assembler:              assembler,
			RelatedSessions:        c.RelatedSessions,
			SurfaceMemories:        c.SurfaceMemories,
			MaxToolOutputTokens:    c.MaxToolOutputTokens,
			MaxJobsPerConversation: c.MaxJobsPerConversation,
			MaxJobsTotal:           c.MaxJobsTotal,
			JobWaiters:             c.JobWaiters,
			Workspace:              c.Workspace,
			WorkspaceRoot:          c.WorkspaceRoot,
			ToolExposition:         c.ToolExposition,
			ResidentTools:          c.ResidentTools,
			PromotedBudget:         c.PromotedBudget,
			HybridPicks:            c.HybridPicks,
			ToolTopN:               c.ToolTopN,
		},
		InitialQueue: c.Queue,
		NotifAdd:     notifAdd,
		NotifyUser:   notifyUser,
		// The path out of a ceiling refusal (capability_grants.go). Wired from the
		// same store and the same notification feed, so a request an agent makes
		// while nobody is watching still reaches `nine notifications`.
		RequestCapability:  NewCapabilityRequester(c.Store, notifyUser),
		Sup:                supervisor,
		TaskTimeoutSeconds: c.TaskTimeoutSeconds,
		HITL:               c.HITL,
		ApprovalTools:      c.ApprovalTools,
		GateSubAgents:      c.GateSubAgents,
		PlanApproval:       c.PlanApproval,
		PlanMode:           c.PlanMode,
		DefaultLeafRole:      c.DefaultLeafRole,
		MaxDelegationDepth:   c.MaxDelegationDepth,
		WorkerMaxMemoryMB:    c.WorkerMaxMemoryMB,
		wasmRunnerBin:        c.WasmRunnerBin,
		wasmAgentModule:      c.WasmAgentModule,
	})

	// The daemon resolves each session's role from its plan profile and passes it
	// to the factory (adr/roles-design.md §6). RoleFactory lets a caller intercept that
	// — the harness forces a case's role before delegating to BuildForRole.
	factory := LoopFactory(builder.BuildForRole)
	if c.RoleFactory != nil {
		factory = c.RoleFactory(builder.BuildForRole)
	}

	daemon := New(c.SocketPath, InternalAgent{
		Build:         factory,
		Notifications: notif,
		Supervisor:    supervisor,
		RoleInfos:      builder.RoleInfos,
	}, ckpt)
	daemon.ConfigureSupervisor(supervisor) // supervisor_event verb reacts through this (P4 child)

	// Outbound notification sinks (F-e): a journal subscriber over
	// `notification` events, so every feed producer fans out without each
	// caller knowing the sinks.
	if len(c.NotificationSinks) > 0 {
		sinks, err := notifypkg.SinksFromConfig(c.NotificationSinks)
		if err != nil {
			slog.Warn("notification sinks disabled", "err", err)
		} else {
			daemon.AddSubscriber(notifypkg.NewDispatcher(sinks))
		}
	}
	supervisor.SetOnPost(daemon.JournalWritten) // wake journal followers on supervisor events (P4 child)

	// Supervisor reactions (spec/contracts/supervisor.md R-SUP.3): a stalled
	// goal is paused (its process runner wakes to apply it) and every reaction
	// reaches the operator feed. The dedup key is the journal seq, so the
	// at-least-once redelivery R-SUP.1 allows posts to the feed once.
	supervisor.SetReactions(Reactions{
		Notify: func(dedupKey, agentID, text string) {
			id := dedupKey
			if id == "" {
				id = memory.NewID()
			}
			if err := c.Store.UserNotificationCreate(id, agentID, text); err != nil {
				slog.Warn("supervisor notification", "agent_id", agentID, "err", err)
			}
		},
		PauseGoal: func(goalID string) error {
			g, err := c.Store.GoalGet(goalID)
			if err != nil {
				return err
			}
			if g == nil {
				return fmt.Errorf("no goal %s", goalID)
			}
			if err := c.Store.GoalUpdateStatus(goalID, "paused"); err != nil {
				return err
			}
			if daemon.procWake != nil {
				daemon.procWake() // apply the pause to the goal's processes now
			}
			slog.Info("supervisor paused stalled goal", "goal_id", goalID)
			return nil
		},
		OnAgentCompletes: func(agentID string) {
			if c.SelfReflectionInterval <= 0 {
				return
			}
			go builder.SpawnReflection(context.Background(), agentID, c.SelfReflectionInterval)
		},
	})

	// Durable session-event journal (adr/event-log.md): every new session worker
	// writes its full execution trajectory through this async batched sink. The
	// journal stays in the registry db even with the per-agent layout: the wire's
	// journal follow carries a single `after` seq cursor (R-PROTO.15), which
	// per-db sequences cannot honour — fan-out reads merge on a seq that only
	// exists per store. Agent dbs hold conversations/kv/goals; the event log is
	// daemon-wide like processes and board_tasks.
	var journalStore sessionEventStore = c.Store
	var router *agentStoreRouter
	if c.AgentStores != nil {
		router = newAgentStoreRouter(c.AgentStores)
		// Fresh agent dbs get the skills seed.
		c.AgentStores.SetOnOpen(func(st *memory.Store) {
			if err := SeedSkills(st, c.Embedder); err != nil {
				slog.Warn("seed skills into agent store", "err", err)
			}
		})
		if err := memory.MigrateToAgentStores(c.AgentStores); err != nil {
			slog.Warn("migrate to per-agent stores failed", "err", err)
		}
		// Session-scoped rows (checkpoints, names, notifications) route to
		// the session's agent db; the registry stays the fallback for ids the
		// index does not know.
		resolve := func(id string) *memory.Store {
			st, err := router.storeFor(id)
			if err != nil {
				return c.Store
			}
			return st
		}
		if cs, ok := ckpt.(*SQLCheckpointStore); ok {
			cs.resolve = resolve
		}
		// Notifications stay on the registry: their writes journal state
		// events, and the journal is registry-global.
	}
	sink := NewSQLEventSink(journalStore, daemon.NotifySubscribers)
	// Every journal write, the sink's and the store's own state changes, wakes
	// the daemon's journal followers.
	c.Store.OnJournal(daemon.JournalWritten)
	daemon.SetEventSink(sink)
	// Sub-agents journal through the same sink under their own IDs, so a
	// delegated sub-agent's trajectory is persisted and `nine trace --sub-agents`
	// can nest it beneath the parent.
	builder.SetEventSink(sink)

	// ask_human emits questions onto the asking session's progress stream; the
	// daemon resolves session interactivity for HITL on attach.
	if c.HITL != nil {
		c.HITL.SetEmit(daemon.EmitProgress)
		daemon.ConfigureHITL(c.HITL)
	}

	daemon.SetSubAgentLister(builder.SubAgents)
	builder.SetWorkerSpawner(daemon) // adr/agent-processes.md: [agents].spawn = "process"
	daemon.SetWorkerDispatcherFn(builder.WorkerDispatcher)
	daemon.SetQueueStatFn(builder.QueueDepth)
	daemon.ConfigureRoles(builder.Roles())
	if router != nil {
		daemon.ConfigureMemory(router)
		builder.SetAgentMemory(func(sessionID string) *memory.Store {
			st, err := c.AgentStores.StoreForSession(sessionID)
			if err != nil {
				slog.Warn("resolve agent store", "session", sessionID, "err", err)
				return c.Store
			}
			return st
		})
	} else {
		daemon.ConfigureMemory(c.Store)
		builder.SetAgentMemory(func(string) *memory.Store { return c.Store })
	}
	daemon.ConfigurePlugins(c.Plugins)
	core := builder.CoreDispatcher()
	daemon.ConfigureCoreTools(core)
	daemon.ConfigureEmbedder(c.Embedder) // index_turn verb, adr/agent-processes.md P4
	daemon.SetMaxRunning(c.MaxRunning)
	daemon.ConfigureWorkspace(c.WorkspaceRoot)
	daemon.ConfigureDatabase(c.Database)

	// The process runner (adr/process-sessions.md): every process — goal
	// sessions, standing agents, self-reflection, standing tools — runs through
	// it, so production and the eval harness share it; the caller starts it with
	// RunStandingTools.
	runner := NewStandingRunner(c.Store, c.JobMinDelayMS, c.JobWorkers)
	if router != nil {
		// Processes live in the registry, but goals live in per-agent dbs:
		// the runner's goal binding must read through the router.
		runner.SetGoalLookup(router.GoalGet)
	}
	runner.SetToolCaller(processToolCaller{core: core, mgr: c.Plugins})
	runner.SetWaker(daemon)
	runner.SetSessions(daemon)
	runner.SetBudget(c.ProcessBudget)
	runner.SetMaxRunning(c.MaxRunning)
	runner.SetMaxDepth(c.MaxDepth)
	runner.SetDatabase(c.Database)
	// The generated-tool store and the runner: deleting a tool drops its
	// activity ring, a rewritten process restarts, a failing one rolls back.
	if c.Database != nil {
		builder.SetSQLReader(sqlReader{c.Database})
	}
	if runner != nil {
		builder.SetProcessControl(modelProcesses{r: runner})
		// Event triggers: a journal subscriber that delivers events to the live
		// processes they trigger (process_events.go).
		daemon.AddSubscriber(runner.EventRouter())
	}
	// The board tools (adr/orchestrator-board.md §2.1): store-backed control,
	// granted per role by the builder's filterByRole. Finished posted/detached
	// tasks wake their poster (restricted condition turn, §2.3); a gone poster
	// gets the human feed via the runner's notification path.
	if c.Store != nil {
		bc := boardControl{
			store:     c.Store,
			maxDepth:  c.MaxDepth,
			maxQueued: c.Board.MaxQueuedOrDefault(),
			roles:     builder.Roles(),
			wake:      daemon.WakeAgent,
		}
		if runner != nil {
			bc.feed = runner.notifyHuman
			runner.SetBoard(&bc)
		}
		builder.SetBoardControl(bc)
	}
	// agent_stop (§2.4) runs over the daemon's session stop.
	builder.SetSessionControl(sessionControl{daemon: daemon})
	daemon.ConfigureStandingTools(runner)
	daemon.ConfigureProcesses(c.Store, runner.Wake)

	// goal_create spawns a background pursue process for each new top-level goal
	// (docs/goal-sessions.md).
	builder.SetGoalSessionSpawnFn(daemon.SpawnGoalSession)
	builder.SetEmitProgressFn(daemon.EmitProgress)

	return &Assembly{
		Daemon:     daemon,
		Builder:    builder,
		Supervisor: supervisor,
		Assembler:  assembler,
		EventSink:  sink,
		Core:       core,
		Processes:  runner,

		store:             c.Store,
		embedder:          c.Embedder,
		socketPath:        c.SocketPath,
		workerBin:         c.WorkerBin,
		relatedSessions:   c.RelatedSessions,
		supervisorProcess: c.SupervisorProcess,
		indexerProcess:    c.IndexerProcess,
	}
}

// sqlReader is sql_query's view of the database.
type sqlReader struct{ db *sqldb.DB }

func (r sqlReader) Query(ctx context.Context, q string, args ...any) (any, error) {
	return r.db.Query(ctx, q, args...)
}
