// Port of cmd/nine/daemon.go — runDaemon: boot the nine daemon process.
import {
  buildProvider,
  checkProvider,
  contextBudget,
  databasePath,
  eventRetention,
  gateSubAgentsEnabled,
  genesisReady,
  hitlTimeoutMs,
  indexMaxFileBytesOrDefault,
  indexMaxFilesOrDefault,
  llmIdentity,
  loadDefault,
  maxDepthOrDefault,
  maxReplyTokens,
  maxRunningOrDefault,
  planApprovalMode,
  mode as planningMode,
  pluginCacheRoot,
  pluginEnvs,
  pluginPersistCache,
  processDatabasePath,
  processRolesOrDefault,
  redactedTOML,
  relatedSessionsIndexEnabled,
  relatedSessionsIndexProcessEnabled,
  runtimeLabel,
  scanIntervalOrDefaultMs,
  selfReflectionIntervalMs,
  sessionRetention,
  socketPath,
  statementTimeoutOrDefaultMs,
  buildQueue,
  surfaceMemoriesEnabled,
  supervisorProcessEnabled,
  trashRetentionDurationMs,
  trashSizeBound,
  type Config,
} from "../../config/index.js";
// TS2307 until the runtime package's index is ported (concurrent agent).
import * as runtime from "../../runtime/index.js";
import { autoStart } from "../../builtins/builtins.js";
import { build as buildEmbedder } from "../../embed/embedder.js";
import { openAgentStores, type AgentStores } from "../../memory/agent_stores.js";
import type { Store } from "../../memory/db.js";
import type { ServerSpec } from "../../mcp/mcp.js";
import { newManager, type Manager } from "../../plugin/manager.js";
import { open as sqldbOpen, type DB } from "../../sqldb/index.js";
import { log } from "../../util/logger.js";
import { nineBin } from "../../util/ids.js";
import { bootInternalAgent, startInternalAgent } from "./internal_agent.js";
import { errText, Version } from "./main.js";

export async function runDaemon(): Promise<void> {
  // Load configuration
  let cfg: Config;
  try {
    cfg = await loadDefault();
  } catch (err) {
    // A config Nine cannot understand is a stop, not a warning: running on
    // defaults would look like a clean boot while silently dropping every
    // setting the operator wrote.
    process.stderr.write("nine: " + errText(err) + "\n");
    process.exit(1);
  }

  // Refuse a backend Nine does not have, rather than quietly serving a
  // different one. Checked here, against the effective config, because
  // LoadDefault applies environment overrides after the file is validated.
  try {
    checkProvider(cfg);
  } catch (err) {
    log.error("configuration check failed", "err", err);
    process.exit(1);
  }

  // Initialize memory store
  let dbPath: string;
  try {
    dbPath = await databasePath(cfg);
  } catch (err) {
    log.error("failed to resolve memory store path", "err", err);
    process.exit(1);
  }
  // Per-agent layout (adr/agents-concept.md A4): the registry db at
  // [memory].path plus one db per agent under agents/ beside it; idle agent
  // dbs are LRU-closed beyond [memory] max_open_agents (Q35).
  let stores: AgentStores;
  try {
    stores = await openAgentStores(dbPath, cfg.memory.max_open_agents);
  } catch (err) {
    log.error("failed to open memory store", "path", dbPath, "err", err);
    process.exit(1);
  }
  // NOTE: Go defers stores.Close(); process.exit below skips the finally, the
  // same way os.Exit skips defers in Go.
  let processDB: DB | null = null;
  let closeEventSink: (() => void | Promise<void>) | null = null;
  try {
    const store = stores.registry();

    // The database: processes' structured memory, a file apart from the store
    // (adr/process-sessions.md §8).
    try {
      processDB = await openProcessDatabase(cfg);
    } catch (err) {
      log.error("failed to open the database", "err", err);
      process.exit(1);
    }

    // Shared between the job sweeper and every worker's job_wait, so a completing
    // job wakes its waiters at once instead of each polling (§5).
    const jobWaiters = runtime.newJobWaiters();

    // Initialize plugin manager and start plugins
    const pluginManager = newManager(cfg.plugins.bin);
    // Resolve per-plugin spawn env (built-in defaults + operator settings) by name.
    // Built-ins pass it explicitly below; user plugins reach it through the
    // manager (docs/plugin-capabilities.md §3).
    await pluginManager.setPluginEnv((name: string) => pluginEnvs(cfg, name));
    // Per-plugin cache dirs (docs/plugin-capabilities.md §4). Sweep leftover
    // ephemeral dirs from a previous daemon that exited without stopping its
    // plugins, before any new plugin allocates one.
    await pluginManager.setCacheConfig(pluginCacheRoot(cfg), (name: string) => pluginPersistCache(cfg, name));
    // Plugins the operator switched off ([plugins].disabled, R-PLUG.14). Set
    // before any start so nothing disabled is ever spawned, not even briefly.
    await pluginManager.setDisabled(cfg.plugins.disabled ?? []);
    await pluginManager.sweepCache();
    // The Go built-ins are served by this same binary as `nine mcp serve <name>`
    // child processes — still one process each, just no separate artifact to
    // ship, and MCP is the only wire protocol that crosses the process boundary
    // (adr/modular_nine.md; the legacy `nine plugin serve` envelope was removed
    // at P4). Nothing else starts by name: a capability Nine does not implement
    // itself arrives as an [[mcp.server]] below, browser automation included
    // (docs/browser.md).
    for (const name of autoStart()) {
      await pluginManager.tryStartMCPBuiltin(name, ...pluginEnvs(cfg, name));
    }

    // One MCP server, one manager-held connection. Each [[mcp.server]] becomes
    // the plugin `mcp:<name>` (R-PLUG.15) — spawned directly by the manager, no
    // bridge process — so an MCP server has the same failure domain and the same
    // operator controls as any other plugin: it crashes alone, it shows up in
    // `nine plugins` under its own name, and [plugins].disabled switches it off
    // by that name. Started before user plugins so a user plugin colliding with
    // an MCP tool is the one skipped.
    await startMCPServers(pluginManager, cfg);

    // The user-plugin lifecycle is removed (adr/agent-db-consolidation.md §5):
    // shared tooling is MCP servers configured as [[mcp.server]] and the shell
    // built-in — nothing is discovered, installed or reloaded at runtime. A
    // configured [plugins].user_dir is reported and ignored.
    if (cfg.plugins.user_dir !== "") {
      log.warn(
        "[plugins].user_dir is ignored: the user-plugin lifecycle is removed (adr/agent-db-consolidation.md §5); configure an [[mcp.server]] instead",
      );
    }

    // Every plugin has now had its chance to start, so any [plugins].disabled
    // entry that refused nothing is a name that matched nothing — a typo, or a
    // plugin that is not installed. Silence there is the dangerous outcome:
    // `disabled = ["shel"]` withholds nothing and leaves `shell` running while
    // the operator believes it is off. Warn rather than fail, since the name may
    // legitimately belong to a user plugin they have not deployed yet.
    const unmatched = await pluginManager.unmatchedDisabled();
    if (unmatched.length > 0) {
      log.warn(
        "[plugins].disabled names no plugin that exists; these are NOT disabled because nothing by that name was found",
        "names", unmatched, "loaded", await pluginManager.listRunning(),
      );
    }

    // The sandboxed-tool host and the generated tier are gone
    // (adr/modular_nine.md §9.10): shipped tools are Go handlers in the
    // dispatcher, developer tools are MCP user plugins, and model-authored
    // tools are refactored separately.

    const embedder = buildEmbedder(cfg.embeddings.provider, cfg.embeddings.model, cfg.embeddings.endpoint);

    // Index the docs and spec embedded in this binary so Nine can retrieve its
    // own manual on demand (docs/self-documentation.md). Fingerprinted, so this
    // is a no-op on every boot that does not change the binary or the embedder.
    try {
      await runtime.seedDocs(store, embedder, cfg.embeddings.provider + "/" + cfg.embeddings.model);
    } catch (err) {
      log.warn("seed docs index", "err", err);
    }

    // Files an agent saved with the retired file_store move into the workspace,
    // keeping their paths, so anything that recorded where it put a file still
    // finds it there (adr/file-namespaces.md §12). A no-op after the first boot
    // that runs it.
    runtime.migrateStoredFilesToWorkspace(store, cfg.workspace.root);

    // Nine's own agent: skills, self-model, reflection (internal_agent.go).
    try {
      await bootInternalAgent(cfg, store, embedder, pluginManager);
    } catch (err) {
      log.error("internal agent boot failed", "err", err);
      process.exit(1);
    }

    // Scrub old workflows on startup, to prevent unbounded growth of the workflow store.
    try {
      store.workflowScrub();
    } catch (err) {
      log.warn("workflow scrub", "err", err);
    }

    // Bound the session_events journal on startup (adr/event-log.md v4): keep the
    // last N turns per agent (and optionally drop events older than M days) so the
    // verbose execution journal cannot grow without limit.
    const { keepTurns: turns, maxAgeMs: age } = eventRetention(cfg);
    if (turns > 0 || age > 0) {
      try {
        const n = store.sessionEventsScrub(turns, age);
        if (n > 0) {
          log.info("scrubbed session events", "deleted", n, "keep_turns", turns);
        }
      } catch (err) {
        log.warn("session events scrub", "err", err);
      }
    }

    // Human-in-the-loop coordinator: bridges blocking ask_human calls and
    // human_input_answer messages. Stale pending requests from a prior run are
    // expired on boot (R-HITL.4).
    const hitl = runtime.newHITL(store, hitlTimeoutMs(cfg));
    try {
      await hitl.expireStale();
    } catch (err) {
      log.warn("expire stale human requests", "err", err);
    }

    // Build and wire the daemon core (stores, supervisor, self-model, agent
    // builder, daemon, event sink) shared with the eval harness. Production-only
    // bootstrap — subscribers, standing agents, resume, instance name — is layered
    // on below against the returned daemon (docs/evals.md §5).
    // The workspace index: a scanner keeping it in step with the directory, and
    // the backend the file tools search. A file Nine never wrote — from a bind
    // mount, a git pull, or someone dropping one in — is findable because the
    // scan saw it (adr/file-namespaces.md §6).
    const workspaceScanner = runtime.newWorkspaceScanner(
      store, cfg.workspace.root,
      indexMaxFileBytesOrDefault(cfg.workspace), indexMaxFilesOrDefault(cfg.workspace),
      scanIntervalOrDefaultMs(cfg.workspace),
    );

    const asm = await runtime.assemble({
      workspace: runtime.newWorkspaceBackend(store, workspaceScanner, cfg.workspace.root),
      workspaceRoot: cfg.workspace.root,
      socketPath: socketPath(cfg),
      store: store,
      agentStores: stores,
      plugins: pluginManager,
      embedder: embedder,
      contextBudget: contextBudget(cfg),
      maxTokens: maxReplyTokens(cfg),
      systemPrompt: runtime.buildSystemPrompt(),
      runtime: await runtimeLabel(cfg),
      // Pull-surface related prior sessions only when the out-of-band indexer
      // that populates the store is enabled.
      relatedSessions: relatedSessionsIndexEnabled(cfg.daemon),
      // Index and pull-surface stored key-value memories relevant to the turn.
      surfaceMemories: surfaceMemoriesEnabled(cfg.memory),
      maxToolOutputTokens: cfg.tools.max_output_tokens,
      toolExposition: cfg.context.tool_exposition ?? [],
      residentTools: cfg.context.resident_tools ?? [],
      promotedBudget: cfg.context.promoted_budget,
      hybridPicks: cfg.context.hybrid_picks ?? [],
      toolTopN: cfg.context.tool_top_n,
      contextMode: cfg.context.mode,
      maxJobsPerConversation: cfg.plugins.max_jobs_per_conversation,
      maxJobsTotal: cfg.plugins.max_jobs_total,
      jobWaiters: jobWaiters,
      queue: buildQueue(cfg),
      taskTimeoutSeconds: cfg.daemon.task_timeout_seconds,
      hitl: hitl,
      approvalTools: cfg.hitl.require_approval ?? [],
      gateSubAgents: gateSubAgentsEnabled(cfg.hitl),
      planApproval: planApprovalMode(cfg.planning),
      planMode: planningMode(cfg.planning),
      defaultLeafRole: cfg.roles.default_leaf,
      maxDelegationDepth: cfg.roles.max_delegation_depth,
      wasmRunnerBin: process.env.NINE_WASM_RUNNER_BIN ?? "",
      wasmAgentModule: process.env.NINE_WASM_AGENT_MODULE ?? "",
      workerMaxMemoryMB: Number(cfg.agents.max_memory_mb),
      workerBin: exePath(),
      supervisorProcess: supervisorProcessEnabled(cfg.daemon),
      selfReflectionIntervalMs: selfReflectionIntervalMs(cfg),
      indexerProcess: relatedSessionsIndexProcessEnabled(cfg.daemon),
      notificationSinks: cfg.notifications.sink ?? [],
      maxRunning: maxRunningOrDefault(cfg.processes),
      processBudget: cfg.processes.budget,
      maxDepth: maxDepthOrDefault(cfg.processes),
      board: cfg.board,
      database: processDB,
      jobMinDelayMs: cfg.plugins.job_min_delay_ms,
      jobWorkers: cfg.plugins.job_workers,
      skillsUserDir: cfg.skills.user_dir,
    });
    const daemon = asm.daemon;
    // The journal is split by origin (§6a): the pre-assemble scrub covered the
    // registry's rows; the agents' own journals are scrubbed through the
    // store router once it exists.
    if (asm.storeRouter !== null && (eventRetention(cfg).keepTurns > 0 || eventRetention(cfg).maxAgeMs > 0)) {
      try {
        const { keepTurns: turns, maxAgeMs: age } = eventRetention(cfg);
        const n = (asm.storeRouter as unknown as { sessionEventsScrub(t: number, a: number): number }).sessionEventsScrub(turns, age);
        if (n > 0) {
          log.info("scrubbed session events in agent databases", "deleted", n, "keep_turns", turns);
        }
      } catch (err) {
        log.warn("session events scrub (agent stores)", "err", err);
      }
    }
    const identity = llmIdentity(cfg);
    daemon.configureModel(identity.provider, identity.model);
    try {
      daemon.configureConfigView(redactedTOML(cfg));
    } catch (err) {
      log.warn("render the configuration for the operator", "err", err);
    }
    // defer asm.EventSink.Close() // best-effort drain on shutdown
    closeEventSink = () => asm.eventSink.close();

    // Graceful shutdown (docs/plugin-capabilities.md §5/§6). Without a handler a
    // SIGINT/SIGTERM kills the process outright, orphaning every plugin — and its
    // jobs, cache dir, and socket. Catch the signal, trigger checkpoints for all
    // active sessions (to prevent message loss), then cancel the context (which
    // stops the daemon's accept loop and returns from Start), and let the cleanup
    // after Start cancel running jobs and stop the plugins.
    const ac = new AbortController();
    let signalSeen = false;
    const onSignal = () => {
      // Go reads one signal on a buffered channel in one goroutine; later
      // signals are absorbed, not re-handled.
      if (signalSeen) return;
      signalSeen = true;
      log.info("shutdown signal received; checkpointing sessions...");
      daemon.checkpointAll();
      log.info("shutdown signal received; stopping");
      ac.abort();
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    const signal = ac.signal;

    // Processes: standing tools run their tool on a cadence through the runner's
    // caller (Go builtins via the dispatcher, MCP plugin tools via the manager);
    // goal sessions, standing agents and self-reflection run the built-in live
    // programs pursue/reflect (adr/process-sessions.md). A declared block's row
    // lands in the default agent's database under the per-agent layout (§1), so
    // the reconcile runs through the store router.
    const procStore = (asm.storeRouter ?? store) as unknown as Store;
    runtime.reconcileProcesses(procStore, cfg.process ?? []);
    // The process runner, built by Assemble: standing tools, goal sessions,
    // standing agents and self-reflection all run through it
    // (adr/process-sessions.md).
    const standing = asm.processes;
    // The capability surface behind `nine grants`, the web UI's Inbox and the
    // API's /capabilities endpoints — one decision path for all three, because an
    // approval widens the live ceiling and that must not be three implementations.
    daemon.configureCapabilities(runtime.newCapabilityService(store));
    void runtime.runStandingTools(signal, standing, cfg.plugins.job_poll_seconds * 1000);

    // Genesis: on the first boot of this store, the operator's document becomes
    // the instance's first processes (adr/process-sessions.md §10). It runs
    // beside the daemon, which serves meanwhile.
    if (cfg.bootstrap.genesis !== "") {
      let ready = true;
      try {
        genesisReady(cfg);
      } catch (err) {
        log.error("genesis not run", "err", err);
        ready = false;
      }
      if (ready) {
        const roles = processRolesOrDefault(cfg.processes);
        void (async () => {
          try {
            await runtime.runGenesis(signal, daemon, procStore as unknown as Store, cfg.bootstrap.genesis, {
              turns: cfg.bootstrap.genesis_turns,
              processRoles: roles,
              database: processDB != null,
            });
          } catch (err) {
            log.error("genesis", "err", err);
          }
        })();
      }
    }

    // Delete sessions nobody has touched in a while, on boot and daily. Never
    // one with an active goal or a process driving it — those are idle by design
    // (runtime.RunSessionReaper). 0 disables it.
    void runtime.runSessionReaper(signal, daemon, sessionRetention(cfg, runtime.defaultSessionRetentionDays));

    // Spilled tool outputs are session debris: sweep the expired ones on boot
    // and hourly thereafter so large results cannot grow the file store without
    // bound (adr/tool-output-spill.md §5).
    void runtime.runSpillSweeper(signal, store);

    // The workspace scan: once at boot in the background, then on its interval.
    // A large workspace must not hold up startup, and a search before the first
    // scan finishes says so rather than reporting an empty index as an empty
    // directory.
    void workspaceScanner?.run(signal);

    // Deleted and overwritten workspace files are kept under .nine/trash/ so a
    // mistake in an ungated session is recoverable. That directory is on the
    // operator's own disk, so it is bounded by both age and size
    // (adr/file-namespaces.md §9).
    void runtime.runTrashSweeper(signal, cfg.workspace.root,
      trashRetentionDurationMs(cfg.workspace), trashSizeBound(cfg.workspace));

    // Any *plugin* job still marked running belongs to a plugin the previous
    // daemon left behind (this boot spawned fresh ones), so it is unreachable:
    // mark such rows lost and tell their owners (docs/plugin-capabilities.md §5).
    runtime.markOrphanedJobsLost(store);

    // Drive both job backends (docs/plugin-capabilities.md §5,
    // adr/durable-and-long-running-tools.md §4.3): poll running plugin jobs,
    // make the next call for due tool jobs, expire over-age ones, and on
    // completion cap-or-spill the result and notify the owning conversation so
    // the next turn learns of it.
    void runtime.runJobSweeper(signal, store, pluginManager, jobWaiters,
      cfg.plugins.job_poll_seconds * 1000, cfg.plugins.job_max_seconds);

    // Reap a crashed daemon's orphan workers (and requeue their board claims)
    // before this boot spawns its own — startInternalAgent may start
    // indexer/supervisor worker children whose pidfiles must not be swept.
    daemon.sweepOrphanWorkers();

    // Nine's own agent's background work and standing agents
    // (internal_agent.go). The processes it writes are started by the runner.
    await startInternalAgent(signal, cfg, store, embedder, asm);

    // Start the daemon, and log any errors. The daemon will run until the process is killed.
    log.info("starting the nine daemon", "socket", socketPath(cfg));
    try {
      await daemon.start(signal);
    } catch (err) {
      ac.abort();
      log.error("daemon failed", "err", err);
      process.exit(1);
    }
    ac.abort();

    // Stop the daemon and wait for in-flight turns to complete and save their state
    await daemon.stop();

    // Graceful cleanup: ask every running plugin job to cancel, then stop the
    // plugin processes (which also removes their ephemeral cache dirs and sockets).
    // Bounded so shutdown cannot hang on an unresponsive plugin.
    const shutdownAC = new AbortController();
    const shutdownTimer = setTimeout(() => shutdownAC.abort(), 5 * 1000);
    try {
      await runtime.shutdownJobs(shutdownAC.signal, store, pluginManager);
    } finally {
      clearTimeout(shutdownTimer);
    }
    const stopErr = await pluginManager.stopAll();
    if (stopErr) {
      log.warn("stop plugins on shutdown", "err", stopErr);
    }
  } finally {
    // Go defer order (LIFO): asm.EventSink.Close(), processDB.Close(), stores.Close().
    if (closeEventSink) await closeEventSink();
    if (processDB) await processDB.close();
    await stores.close();
  }
}

// startMCPServers starts one `mcp` bridge instance per [[mcp.server]].
//
// The daemon reads the config and hands each bridge only its own server's spec,
// as JSON in a Nine-owned environment variable. That indirection is required,
// not stylistic: a plugin child must not read nine.toml (R-PLUG.13a), which
// carries the embeddings API key and every other plugin's settings. Passing the
// slice it needs keeps the bridge to exactly the data it is entitled to.
//
// A server that fails to start is logged and skipped by TryStartBuiltinInstance
// — one unreachable MCP server must not stop the daemon from booting.
// startMCPServers brings up one manager-held MCP connection per configured
// server — no bridge process in between (adr/modular_nine.md P5): each
// [[mcp.server]] is a supervised child of the daemon (stdio) or a hosted URL
// (streamable HTTP), registered as the plugin `mcp:<name>` with prefixed tools.
//
// Concurrently, because each start blocks for that server's whole handshake and
// a measured `npx` server takes ~72s to answer tools/list. Serially, four
// servers would be five minutes of boot during which the daemon has not yet
// listened and no client can connect. Starting them together makes the cost the
// slowest server rather than their sum.
async function startMCPServers(mgr: Manager, cfg: Config): Promise<void> {
  // Waited on rather than left running (sync.WaitGroup → Promise.all): the tool
  // registry has to be complete before the first turn, or a conversation can
  // start without tools that were configured.
  await Promise.all((cfg.mcp.server ?? []).map(async (srv) => {
    const spec: ServerSpec = {
      name: srv.name,
      command: srv.command,
      args: srv.args ?? undefined,
      env: srv.env ?? undefined,
      url: srv.url,
      headers: srv.headers ?? undefined,
      nine_version: Version,
    };
    await mgr.tryStartMCPServer(spec);
  }));
}

// openProcessDatabase opens the database at [processes] database, with its
// quotas.
async function openProcessDatabase(cfg: Config): Promise<DB> {
  const path = await processDatabasePath(cfg);
  const timeoutMs = statementTimeoutOrDefaultMs(cfg.processes);
  return sqldbOpen(path, { maxMB: cfg.processes.database_max_mb, timeoutMs });
}

// exePath is the binary P4 worker children (supervisor-worker, indexer-worker)
// and agent-worker children are exec'd from.
function exePath(): string {
  // The nine entry script (worker children re-exec it as `nine <subcommand>`;
  // spawnMaybeJs routes the .js through node).
  return nineBin();
}
