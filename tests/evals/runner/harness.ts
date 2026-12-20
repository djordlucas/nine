// Port of tests/evals/runner/harness.go.
//
// Harness stands up a real Nine daemon in-process — the production wiring from
// cmd/nine/daemon.go minus resume/standing-agent/self-reflection bootstrap — over
// a per-run isolated store and ephemeral workspace, then drives a case's prompts
// and captures the durable journal for grading (docs/evals.md §5). The LLM
// provider is injected, so the same harness serves Track R (a recorded provider)
// and Track L (a live model).
//
// A Harness is reusable and stateless across runs; each run allocates and tears
// down its own store, workspace, plugins, and daemon. Runs are not safe to
// execute concurrently on one process because the pursue routine handler is a
// package global (see run); the runner executes them sequentially.
import net from "node:net";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";

import { Client, TypeHumanInputRequired, type ProgressEvent } from "../../../src/protocol/index.js";
import * as llm from "../../../src/llm/index.js";
import type { Embedder } from "../../../src/embed/embedder.js";
import { newManager, type Manager as PluginManager } from "../../../src/plugin/manager.js";
import type { ServerSpec } from "../../../src/mcp/mcp.js";
import { open as openSQLDB, type DB as SQLDB } from "../../../src/sqldb/index.js";
import { run as workerRun } from "../../../src/worker/worker.js";
import type { Dispatcher } from "../../../src/agent/dispatcher.js";

import {
  assemble,
  ConfigGoalOrigin,
  Daemon,
  DefaultIndexMaxFileBytes,
  DefaultIndexMaxFiles,
  DefaultMaxRunning,
  GenesisSession,
  ProcessRole,
  reconcileProcesses,
  runGenesis,
  runStandingTools,
  seedSkills,
  buildSystemPrompt,
  newHITL,
  newWorkspaceBackend,
  newWorkspaceScanner,
  type Assembly,
  type GenesisOptions,
  type GenesisTurns,
  type HITL,
  type LoopFactory,
  type StandingRunner,
} from "../../../src/runtime/index.js";
import { newConfig, validate as validateConfig, type ProcessConfig } from "../../../src/config/index.js";

import { type Store } from "../../../src/memory/db.js";
import "../../../src/memory/kv.js";
import "../../../src/memory/files.js";
import "../../../src/memory/skills.js";
import "../../../src/memory/vectors.js";
import "../../../src/memory/workflows.js";
import "../../../src/memory/goals.js";
import "../../../src/memory/processes.js";
import "../../../src/memory/events.js";
import { newID } from "../../../src/memory/workflows.js";
import type { Skill } from "../../../src/memory/skills.js";
import type { SessionEvent } from "../../../src/memory/events.js";

import { log } from "../../../src/util/logger.js";
import { Channel } from "../../../src/util/channel.js";

import { ArmKey } from "./arms.js"; // sibling agent; TS2307 expected until it lands
import { type Case, type ProcessSetup, type Setup, type WaitSpec, errMsg, expectHasAny } from "./case.js";
import { Grader } from "./assert.js";
import { openIsolatedStore } from "./isolation.js";

// Harness stands up the real daemon per run; see the file header.
export class Harness {
  // NineBin is the path to a built nine binary. Its built-in plugins
  // (shell/files/http/time) are started as `nine plugin serve <name>` child
  // processes, the same way the daemon starts them. Empty disables plugins,
  // leaving only the in-process core tools (memory_*, file_*, skill_*) —
  // enough for many cases and all harness self-tests.
  //
  // This is a binary, not the [plugins].bin directory: the Go built-ins no
  // longer ship as separate executables (internal/builtins).
  nineBin = "";
  // Embedder powers semantic memory, tool ranking, and related-session
  // surfacing. Null disables those features (the reads cost nothing when off).
  embedder: Embedder | null = null;
  // BaseDir overrides where each run's isolated database file is created
  // (else the system temp dir).
  baseDir = "";
  // ContextBudget is the per-loop token budget (default 100_000).
  contextBudget = 0;
  // MaxToolOutputTokens mirrors [tools] max_output_tokens (production:
  // cmd/nine/daemon.go). 0 keeps the default. A case can
  // override it via session.config "tools.max_output_tokens".
  maxToolOutputTokens = 0;

  // run executes one repetition of c against provider and returns a RunResult
  // whose store/workspace remain live for grading until close. Isolation is
  // total: a fresh schema, a fresh workspace, and a fresh daemon per call.
  async run(signal: AbortSignal | undefined, c: Case, provider: llm.Provider): Promise<RunResult> {
    const lv = await this.start(signal, c, provider);
    const r = lv.result;
    try {
      // 6b. A background case's processes, reconciled as the daemon does at boot.
      if ((c.setup?.processes ?? []).length > 0) {
        try {
          await startProcesses(signal, lv, c.setup!.processes!);
        } catch (err) {
          throw new Error(`setup processes: ${errMsg(err)}`, { cause: err });
        }
      }

      // Snapshot goal count before the prompts, so grading can count goals the
      // run itself created (setup may pre-seed some).
      try {
        const goals = r.store.goalList();
        if (goals != null) r.preGoals = goals.length;
      } catch {
        // Go: gerr != nil leaves PreGoals at 0.
      }

      // 7. Drive the prompts on one conversation. A background case may have none.
      if ((c.prompts ?? []).length > 0) {
        const client = await Client.connect(lv.sock);
        r.cleanups.push(() => client.close());

        const [agentID] = await client.newConversationInteractive(c.session?.interactive ?? false);
        r.agentID = agentID;

        r.answers = await driveTurns(signal, lv.sock, client, agentID, c);
      }

      // 7b. Give background work its time, then grade the session it names.
      if (c.wait != null) {
        await waitFor(signal, r, c.wait);
        if (c.wait.session) {
          r.agentID = c.wait.session;
        }
      }

      // 8. Drain the journal, then read it back for grading.
      lv.closeJournal();
      if (r.agentID !== "") {
        try {
          r.events = r.store.sessionEventsByAgent(r.agentID) ?? null;
        } catch (err) {
          throw new Error(`read journal: ${errMsg(err)}`, { cause: err });
        }
      }

      return r;
    } catch (err) {
      // Go: defer func() { if err != nil { r.Close(); res = nil } }()
      await r.close();
      throw err;
    }
  }

  // start builds and starts the daemon for c (steps 1–6 of run). The caller
  // drives it and closes lv.result when done; on error everything built is
  // torn down.
  private async start(signal: AbortSignal | undefined, c: Case, provider: llm.Provider): Promise<Live> {
    const r = new RunResult();
    try {
      // Wasm is the only spawn mode (adr/wasm-agents.md); an invalid
      // [agents].spawn value fails the run at load, as config validation does
      // in production.
      const spawn = caseString(c, "agents.spawn");
      if (spawn !== "" && spawn !== "wasm") {
        throw new Error(
          `session.config agents.spawn must be "wasm" (the only supported mode), got ${JSON.stringify(spawn)}`,
        );
      }

      // A case can run with no embedder, as a deployment with
      // [embeddings] provider = "none" does, to exercise the paths that work
      // without one.
      let embedder = this.embedder;
      if (caseString(c, "embeddings.provider") === "none") {
        embedder = null;
      }

      // 1. Isolated store (schema-per-run).
      const [store, dropStore] = await openIsolatedStore(this.baseDir);
      r.store = store;
      r.cleanups.push(dropStore);

      // 2. Ephemeral workspace. /tmp (not the default temp root) keeps the
      //    socket path short on macOS, which caps Unix-socket paths at 104 bytes.
      const workspace = await fs.mkdtemp("/tmp/nine-eval-ws-");
      r.workspace = workspace;
      r.cleanups.push(() => fs.rm(workspace, { recursive: true, force: true }).catch(() => {}));

      // 3. Seed the built-in skills, exactly as cmd/nine/daemon.go does at boot,
      //    then layer the case's own fixtures on top (production order: built-ins,
      //    then user skills).
      //
      //    Without this the eval world had *no* built-in skills at all: `nine`
      //    ships a dozen, production seeds and embeds them on every boot, and a
      //    case saw none of them. That silently put the whole built-in corpus
      //    beyond reach of the suite — no case could exercise the guidance in
      //    web-research, git-workflow, or any other, which is precisely the
      //    knowledge those skills exist to carry. It also left the `skills` vector
      //    namespace empty, so skill_search had nothing to rank unless the case's
      //    own model wrote something first.
      await seedSkills(store, embedder);

      // 4. Apply setup fixtures to the fresh store + workspace.
      await applySetup(store, embedder, workspace, c.setup ?? {});

      // 5. Plugins (optional). Each gets the workspace as its root so file writes
      //    and setup.files line up. A failed start is logged and skipped by
      //    tryStartMCPBuiltin.
      const pluginMgr = newManager("");
      if (this.nineBin !== "") {
        // os.Executable() here is the test binary, which has no `plugin serve`
        // subcommand — point the manager at the nine binary under test instead.
        await pluginMgr.setBuiltinBinary(this.nineBin);
        // shell is the only built-in plugin left; time, files and http are shipped
        // sandboxed tools now, loaded by the toolvm host above. It runs in the
        // case's workspace, as the daemon's shell runs in [workspace].root
        // (NINE_WORKSPACE): started without it, a model's commands ran in the test
        // process's directory — this repository's tests/evals.
        await pluginMgr.tryStartMCPBuiltin("shell", "NINE_WORKSPACE=" + workspace);
        // 5b. MCP servers the case declares, mirroring startMCPServers in
        //     cmd/nine/daemon.go. This is not an optional extra: a capability Nine
        //     does not implement itself now arrives this way and no other, so a
        //     harness that skipped it could not exercise a browser, or any other
        //     MCP-provided tool, at all.
        await startCaseMCPServers(pluginMgr, c.setup?.mcp_servers ?? []);
      }
      r.cleanups.push(() => {
        void pluginMgr.stopAll().catch(() => {});
      });

      // 6. Assemble the daemon core — the same wiring cmd/nine/daemon.go uses, minus
      //    the production-only bootstrap (resume, standing agents, self-reflection,
      //    subscribers). The store, plugins, provider queue, and per-case knobs are
      //    injected; the runner serializes runs because assemble registers the
      //    pursue routine handler over this run's store (a package global).
      let budget = this.contextBudget;
      if (budget === 0) {
        budget = 100_000;
      }
      // Per-case override of the window the loop assembles within
      // ([llm] context_budget in production).
      const cb = caseInt(c, "llm.context_budget", 0);
      if (cb > 0) {
        budget = cb;
      }

      let hitl: HITL | null = null;
      if (c.session?.interactive) {
        hitl = newHITL(store, 2 * 60 * 1000);
      }

      // Force the case's role on the conversation the case drives, by overriding
      // the resolved params before delegating to the production factory. A process
      // session keeps the role its process names, as in production: forcing the
      // case's role there ran every process under the case's (by default the
      // all-tools executor) instead of pursue, reflection or process.
      //
      // A case that names no role runs as executor, not orchestrator: since the
      // orchestrator's allowlist was narrowed to the orchestration set
      // (adr/orchestrator-board.md §2.2), the default conversation role no longer
      // carries shell/file tools, and tool-driving cases need the full leaf set.
      // Board/orchestration cases declare `role: orchestrator` themselves.
      const forcedRole = c.session?.role || "executor";
      const roleFactory = (inner: LoopFactory): LoopFactory => {
        return (agentID, p) => {
          if (forcedRole !== "" && !p.process && agentID !== GenesisSession) {
            p.role = forcedRole;
          }
          return inner(agentID, p);
        };
      };

      // The process database, outside the workspace as beside a store: the file
      // tools must not see it.
      let processDB: SQLDB | null = null;
      if (caseBool(c, "processes.database")) {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nine-eval-db-"));
        processDB = await openSQLDB(path.join(dir, "database.sqlite"), {});
        r.database = processDB;
        r.cleanups.push(async () => {
          try {
            processDB?.close();
          } catch {
            //nolint:errcheck
          }
          await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
        });
        for (const q of c.setup?.database ?? []) {
          try {
            await processDB.exec(signal, q);
          } catch (err) {
            throw new Error(`setup.database ${JSON.stringify(q)}: ${errMsg(err)}`, { cause: err });
          }
        }
      } else if ((c.setup?.database ?? []).length > 0) {
        throw new Error("setup.database needs session.config processes.database");
      }

      const sock = path.join(workspace, "d.sock");
      // The workspace index, as the daemon wires it. A case that writes a file and
      // then searches for it is exercising the scan, so the harness has to run one
      // — with a short interval, since an eval case is over in seconds.
      const workspaceScanner = newWorkspaceScanner(
        store,
        workspace,
        DefaultIndexMaxFileBytes,
        DefaultIndexMaxFiles,
        1000,
      );
      if (workspaceScanner != null) {
        await workspaceScanner.scanAll(undefined);
      }

      const asm: Assembly = await assemble({
        socketPath: sock,
        store,
        agentStores: null,
        plugins: pluginMgr,
        embedder,
        contextBudget: budget,
        maxTokens: 0,
        systemPrompt: buildSystemPrompt(),
        // Empty omits the Runtime line from the self-model — which is what the
        // eval harness wants, since a case's environment is the harness's.
        runtime: "",
        relatedSessions: embedder != null,
        surfaceMemories: embedder != null,
        maxToolOutputTokens: maxToolOutputTokens(this.maxToolOutputTokens, c),
        contextMode: caseString(c, "context.mode"),
        toolExposition: caseString(c, ArmKey),
        residentTools: caseStrings(c, "context.resident_tools"),
        promotedBudget: caseInt(c, "context.promoted_budget", 0),
        hybridPicks: caseInt(c, "context.hybrid_picks", 0),
        toolTopN: caseInt(c, "context.tool_top_n", 0),
        maxJobsPerConversation: 0,
        maxJobsTotal: 0,
        jobWaiters: null,
        queue: llm.newQueue(provider, 4),
        taskTimeoutSeconds: c.timeout_seconds ?? 0,
        hitl,
        // [hitl].require_approval / [hitl].gate_sub_agents, mirrored from
        // nine.toml: require_approval arms the approval gates on an
        // interactive session's tools; gate_sub_agents defaults to true (the
        // production default), extending those gates to sub-agent children.
        approvalTools: caseStrings(c, "hitl.require_approval"),
        workspace: newWorkspaceBackend(store, workspaceScanner, workspace),
        workspaceRoot: workspace,
        gateSubAgents: gateSubAgents(c),
        planApproval: "",
        planMode: "",
        defaultLeafRole: "executor",
        maxDelegationDepth: 0,
        // [agents].max_memory_mb caps each wasm worker instance's linear memory
        // in the wasm-runner (adr/wasm-agents.md §2).
        wasmRunnerBin: process.env.NINE_WASM_RUNNER_BIN ?? "",
        wasmAgentModule: process.env.NINE_WASM_AGENT_MODULE ?? "",
        workerMaxMemoryMB: caseInt(c, "agents.max_memory_mb", 0),
        // [daemon].supervisor_process / [daemon].related_sessions_index_process
        // (adr/agent-processes.md P4): the P4 worker children run through the
        // same assembly seam production uses, exec'd from the nine binary.
        workerBin: this.nineBin,
        selfReflectionIntervalMs: caseDuration(c, "daemon.self_reflection"),
        supervisorProcess: caseBool(c, "daemon.supervisor_process"),
        indexerProcess: caseBool(c, "daemon.related_sessions_index_process"),
        // Outbound sinks are infra, not model behavior: eval cases assert the
        // feed itself via the `notifications:` side-effect, and the sinks are
        // unit-tested in src/notify against a local HTTP server.
        notificationSinks: [],
        maxRunning: caseInt(c, "processes.max_running", DefaultMaxRunning),
        processBudget: { turns_per_day: 0, tokens_per_day: 0 },
        maxDepth: 0,
        board: { max_queued: caseInt(c, "board.max_queued", 0) },
        database: processDB,
        jobMinDelayMs: 0,
        jobWorkers: 0,
        roleFactory,
      });
      // Wasm is the only spawn mode: with the nine binary the daemon execs the
      // real wasm-runner; without it (unit tests), drive a worker over the real
      // daemon socket in-process instead — the scripted provider keeps it
      // deterministic either way (adr/wasm-agents.md).
      if (this.nineBin === "") {
        asm.builder.setSpawnWorkerHook(inprocWorkerHook);
      }
      // Same refusal for the P4 worker children: a case that asks for
      // supervisor_process/indexer_process but has no binary would silently fall
      // back to the in-process path and grade the wrong thing.
      if (
        (caseBool(c, "daemon.supervisor_process") || caseBool(c, "daemon.related_sessions_index_process")) &&
        this.nineBin === ""
      ) {
        throw new Error(
          "session.config daemon.supervisor_process / daemon.related_sessions_index_process need NINE_BINARY: the worker child is exec'd from it",
        );
      }
      const daemon = asm.daemon;

      // The sink is closed explicitly after the last turn (to drain the journal
      // before reads); guard against a double close on teardown.
      let sinkClosed = false; // sync.Once
      const closeSink = (): void => {
        if (sinkClosed) return;
        sinkClosed = true;
        void asm.eventSink.close().catch(() => {});
      };
      r.cleanups.push(closeSink);

      // 6. Start the daemon and wait for the socket.
      const dctl = childSignal(signal); // context.WithCancel(ctx)
      const dsig = dctl.signal;
      // P4 seam: in-process consumer, or a `nine supervisor-worker` child when the
      // case sets daemon.supervisor_process (adr/agent-processes.md P4).
      asm.startSupervisor(dsig);
      asm.startIndexer(dsig);
      // The process runner, as production starts it: goal sessions, standing
      // agents and standing tools all run through it (adr/process-sessions.md).
      // A short poll, since an eval case is over in seconds.
      void runStandingTools(dsig, asm.processes, 200).catch(() => {});
      // Genesis, as a first boot runs it: the document becomes processes.
      if ((c.setup?.genesis ?? "") !== "") {
        // Outside the workspace, where an operator's file would be: the file
        // tools must not see it.
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nine-eval-genesis-"));
        r.cleanups.push(() => fs.rm(dir, { recursive: true, force: true }).catch(() => {}));
        const doc = path.join(dir, "genesis.md");
        await fs.writeFile(doc, c.setup!.genesis!, { mode: 0o600 });
        let roles = caseStrings(c, "processes.process_roles");
        if (roles.length === 0) {
          roles = [ProcessRole];
        }
        const gopts: GenesisOptions = {
          turns: caseInt(c, "bootstrap.genesis_turns", 0),
          processRoles: roles,
          database: processDB != null,
        };
        try {
          await runGenesis(signal, daemon as unknown as GenesisTurns, store, doc, gopts);
        } catch (err) {
          log.warn("eval genesis", "case", c.id, "err", errMsg(err));
        }
      }
      void daemon.start(dsig).catch(() => {}); // Go: go daemon.Start(dctx) //nolint:errcheck
      r.cleanups.push(() => {
        dctl.abort(); // dcancel()
        void daemon.stop().catch(() => {});
      });
      await waitForSocket(sock, 5000);

      return {
        result: r,
        daemon,
        processes: asm.processes,
        core: asm.core,
        sock,
        closeJournal: closeSink,
      };
    } catch (err) {
      // On any setup error, unwind whatever we already built.
      await r.close();
      throw err;
    }
  }
}

// RunResult is everything grading needs from one execution of a case: the final
// answer per prompt, the full journal, and live handles to the isolated store and
// workspace for side-effect reads. close tears the run down; call it after
// grading (the store must stay open until then).
export class RunResult {
  agentID = "";
  answers: string[] = [];
  events: SessionEvent[] | null = null;
  store!: Store;
  workspace = "";
  // database is the database, when the case opts in (processes.database).
  database: SQLDB | null = null;
  // preGoals is the goal count after setup but before the prompts ran, so
  // grading can attribute newly-created goals to the run (docs/evals.md §3
  // goals.created).
  preGoals = 0;

  cleanups: Array<() => void | Promise<void>> = [];
  private closedFlag = false;

  // close runs teardown (daemon stop, plugin shutdown, schema drop, workspace
  // removal) in reverse order. Idempotent.
  async close(): Promise<void> {
    if (this.closedFlag) {
      return;
    }
    this.closedFlag = true;
    for (let i = this.cleanups.length - 1; i >= 0; i--) {
      await this.cleanups[i]!();
    }
  }
}

// Live is a started daemon for one case, before any conversation: the production
// assembly over the case's isolated store, workspace, plugins and tool host.
interface Live {
  result: RunResult;
  daemon: Daemon;
  // processes is the process runner the harness started.
  processes: StandingRunner | null;
  // core is the daemon's core dispatcher: tests register fixture tools on it
  // (injectHandler) for slice processes to call, the way production registers
  // Go built-ins.
  core: Dispatcher;
  sock: string;
  // closeJournal drains the event sink so the journal can be read; idempotent.
  closeJournal: () => void;
}

// startProcesses reconciles a case's [[process]] blocks the way cmd/nine does
// at boot: validated by the configuration's own rules, goal blocks becoming a
// config-owned goal and its pursue process, the rest written by
// reconcileProcesses; then the runner is asked for a pass.
async function startProcesses(signal: AbortSignal | undefined, lv: Live, setup: ProcessSetup[]): Promise<void> {
  const blocks: ProcessConfig[] = setup.map((p) => ({
    name: p.name ?? "",
    tool: p.tool ?? "",
    every: p.every ?? "",
    schedule: p.schedule ?? "",
    goal: p.goal ?? "",
    role: p.role ?? "",
    delegates: p.delegates ?? false,
    session: p.session ?? "",
    report_to: p.report_to ?? "",
    args: p.args ?? null,
    budget: {
      turns_per_day: p.budget?.turns_per_day ?? 0,
      tokens_per_day: p.budget?.tokens_per_day ?? 0,
    },
    on: p.on ?? null,
    on_filter: {
      tool: p.on_filter?.tool ?? "",
      sessions: p.on_filter?.sessions ?? "",
      session: p.on_filter?.session ?? "",
    },
    event_content: p.event_content ?? false,
  }));
  const cfg = newConfig();
  cfg.process = blocks;
  validateConfig(cfg); // throws on an invalid block, as Go's Validate returns
  const store = lv.result.store;
  reconcileProcesses(store, blocks);
  for (const p of setup) {
    if ((p.goal ?? "") === "") {
      applyStartState(store, p.name ?? "", p);
    }
  }
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    if (b.goal === "") {
      continue;
    }
    let everyMs = 0;
    if (b.every !== "") {
      everyMs = parseDurationMs(b.every); // throws on an unparseable duration
    }
    let role = b.role;
    if (role === "") {
      role = "monitor";
    }
    if ((setup[i]!.recurs ?? "") !== "") {
      // A recurring goal, created the way goal_create creates one.
      store.goalCreate(b.name, b.goal, "", "conversation");
      await lv.daemon.spawnGoalSession(signal, b.name, setup[i]!.recurs!);
    } else {
      store.goalCreate(b.name, b.goal, "", ConfigGoalOrigin);
      await lv.daemon.spawnStandingSession(signal, b.name, role, b.delegates, everyMs, b.schedule, b.budget);
    }
    // At once, so a process a case starts stopped does not count against
    // max_running when the next block is spawned.
    applyStartState(store, "goal:" + b.name, setup[i]!);
  }
  lv.processes?.wake();
}

// applyStartState puts process id in the state the case starts it in: its
// goal paused, or stopped by a given party, before the runner's first pass.
function applyStartState(store: Store, id: string, p: ProcessSetup): void {
  let stoppedBy = p.stopped_by ?? "";
  if (p.goal_status) {
    try {
      store.goalUpdateStatus(p.name ?? "", p.goal_status);
    } catch (err) {
      throw new Error(`process ${p.name}: goal status: ${errMsg(err)}`, { cause: err });
    }
    if (p.goal_status !== "active" && stoppedBy === "") {
      stoppedBy = "goal";
    }
  }
  if (stoppedBy === "") {
    return;
  }
  if (stoppedBy === "budget") {
    try {
      store.processUsageAdd(id, 0);
    } catch (err) {
      throw new Error(`process ${p.name}: start a budget day: ${errMsg(err)}`, { cause: err });
    }
  }
  let ok = false;
  let err: unknown = null;
  try {
    ok = store.processStop(id, stoppedBy);
  } catch (e) {
    err = e;
  }
  if (err !== null || !ok) {
    throw new Error(
      `process ${p.name}: stop by ${stoppedBy}: ok=${ok} err=${err === null ? "<nil>" : errMsg(err)}`,
    );
  }
}

// waitFor returns once every side effect in w.until holds, checked the way the
// grader checks them, or once w.seconds have passed.
async function waitFor(signal: AbortSignal | undefined, r: RunResult, w: WaitSpec): Promise<void> {
  const probe: Case = { expect: { side_effects: w.until } };
  const deadline = Date.now() + (w.seconds ?? 0) * 1000;
  // With nothing to wait for, the wait is the whole time: a case asserting
  // that background work did not happen gives it that long to.
  if (!expectHasAny({ side_effects: w.until })) {
    await sleep(Math.max(0, deadline - Date.now()), signal);
    return;
  }
  while (Date.now() < deadline && !signal?.aborted) {
    const g = new Grader(probe, r);
    await g.gradeSideEffects();
    if (g.failures.length === 0) {
      return;
    }
    await sleep(500, signal);
  }
}

// driveTurns sends each prompt in order and returns the final answers. When the
// case is interactive it answers ask_human prompts from the case's HumanAnswers
// (in order) over a second connection, since the turn connection is blocked
// reading the streamed response.
async function driveTurns(
  signal: AbortSignal | undefined,
  sock: string,
  client: Client,
  agentID: string,
  c: Case,
): Promise<string[]> {
  const answers: string[] = [];
  const prompts = c.prompts ?? [];
  const humanAnswers = c.human_answers ?? [];
  let answerIdx = 0;

  let onProgress: ((evt: ProgressEvent) => void) | null = null;
  let replier: Client | null = null;
  if (c.session?.interactive) {
    replier = await Client.connect(sock);
    onProgress = (evt: ProgressEvent): void => {
      if (evt.type !== TypeHumanInputRequired || !evt.humanRequest) {
        return;
      }
      // The Go original guards answerIdx with a mutex; the callback body below
      // is synchronous up to the fire-and-forget answerHuman, and Node runs it
      // atomically, so no lock is needed.
      // Answers are consumed in order; once the script is exhausted the
      // last answer sticks — a denial case must not flip to "yes" on a
      // retried question, and an empty script keeps the old "yes".
      let ans = "yes";
      if (answerIdx < humanAnswers.length) {
        ans = humanAnswers[answerIdx]!;
      } else if (humanAnswers.length > 0) {
        ans = humanAnswers[humanAnswers.length - 1]!;
      }
      answerIdx++;
      void replier!.answerHuman(agentID, evt.humanRequest.requestId, ans).catch(() => {});
    };
  }

  try {
    for (let i = 0; i < prompts.length; i++) {
      if (signal?.aborted) {
        throw abortError(signal);
      }
      let ans: string;
      try {
        // Go kills the daemon child at the case timeout, which unblocks a
        // waiting client with EOF; this port runs the daemon in-process, so
        // race the turn against the run signal instead — when it aborts, the
        // harness tears the daemon down (r.close()) and the next case starts.
        ans = await Promise.race([
          client.turnWithProgress(agentID, prompts[i]!, onProgress),
          signal === undefined
            ? new Promise<never>(() => {})
            : new Promise<never>((_res, rej) =>
                signal.aborted
                  ? rej(abortError(signal))
                  : signal.addEventListener("abort", () => rej(abortError(signal)), { once: true }),
              ),
        ]);
      } catch (err) {
        throw new Error(`turn ${i + 1}: ${errMsg(err)}`, { cause: err });
      }
      answers.push(ans);
    }
    return answers;
  } finally {
    replier?.close(); // defer replier.Close()
  }
}

// applySetup seeds the isolated store and workspace with the case's fixtures.
// embedder may be null, in which case seeded skills are stored but not indexed —
// and so are not reachable by skill_search.
async function applySetup(store: Store, embedder: Embedder | null, workspace: string, s: Setup): Promise<void> {
  for (const [k, v] of Object.entries(s.kv ?? {})) {
    try {
      store.set(k, v);
    } catch (err) {
      throw new Error(`seed kv ${JSON.stringify(k)}: ${errMsg(err)}`, { cause: err });
    }
  }
  for (const [p, content] of Object.entries(s.stored_files ?? {})) {
    try {
      store.fileStore(p, content);
    } catch (err) {
      throw new Error(`seed stored file ${JSON.stringify(p)}: ${errMsg(err)}`, { cause: err });
    }
  }
  for (const [name, sk] of Object.entries(s.skills ?? {})) {
    const skill: Skill = {
      name,
      description: sk.description ?? "",
      tags: sk.tags ?? null,
      content: sk.content,
      source: "eval",
    };
    try {
      store.skillUpsert(skill);
    } catch (err) {
      throw new Error(`seed skill ${JSON.stringify(name)}: ${errMsg(err)}`, { cause: err });
    }
    // Index it the same way skill_write does, or the skill exists but no
    // skill_search can find it.
    if (embedder != null && (sk.description ?? "") !== "") {
      let vec: number[];
      try {
        vec = await embedder.embed(undefined, sk.description!);
      } catch (err) {
        throw new Error(`embed seeded skill ${JSON.stringify(name)}: ${errMsg(err)}`, { cause: err });
      }
      try {
        store.vectorStore("skills:" + name, "skills", name, vec);
      } catch (err) {
        throw new Error(`index seeded skill ${JSON.stringify(name)}: ${errMsg(err)}`, { cause: err });
      }
    }
  }
  for (const desc of s.goals ?? []) {
    try {
      store.goalCreate(newID(), desc, "", "");
    } catch (err) {
      throw new Error(`seed goal ${JSON.stringify(desc)}: ${errMsg(err)}`, { cause: err });
    }
  }
  for (const [p, content] of Object.entries(s.files ?? {})) {
    const abs = workspacePath(workspace, p); // throws when the path escapes the root
    await fs.mkdir(path.dirname(abs), { recursive: true, mode: 0o755 });
    try {
      await fs.writeFile(abs, content, { mode: 0o644 });
    } catch (err) {
      throw new Error(`seed file ${JSON.stringify(p)}: ${errMsg(err)}`, { cause: err });
    }
  }
}

// workspacePath resolves a case-declared path against the workspace root. A
// leading "/work" (the schema's convention) or "/" is treated as workspace-root
// relative; any resolved path escaping the root is rejected.
export function workspacePath(root: string, p: string): string {
  let clean = p;
  if (clean.startsWith("/work/")) {
    clean = clean.slice("/work/".length);
  } else {
    clean = clean.startsWith("/") ? clean.slice(1) : clean;
  }
  const abs = path.join(root, path.resolve("/" + clean));
  const rootAbs = path.resolve(root);
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) {
    throw new Error(`path ${JSON.stringify(p)} escapes workspace root`);
  }
  return abs;
}

// waitForSocket polls until the daemon's Unix socket accepts a connection.
async function waitForSocket(sock: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await tryDial(sock)) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(`daemon socket ${sock} not ready after ${timeoutMs}ms`);
    }
    await sleep(10);
  }
}

// tryDial is one net.Dial("unix", sock) attempt, resolved as a boolean.
function tryDial(sock: string): Promise<boolean> {
  return new Promise((resolve) => {
    const conn = net.connect(sock);
    conn.once("connect", () => {
      conn.destroy();
      resolve(true);
    });
    conn.once("error", () => {
      conn.destroy();
      resolve(false);
    });
  });
}

// maxToolOutputTokens resolves the dispatcher's output cap for a run: the
// case's `session.config` override if present, else the harness default (0 =
// the default). Cases that exercise the large-output path use
// it to make a modest tool result exceed the cap without generating megabytes
// (adr/tool-output-spill.md).
function maxToolOutputTokens(harnessDefault: number, c: Case): number {
  const v = c.session?.config?.["tools.max_output_tokens"];
  if (v === undefined || v === null) {
    return harnessDefault;
  }
  if (typeof v === "number") {
    return Math.trunc(v); // Go int(n) truncates a float64
  }
  return harnessDefault;
}

// caseInt reads an integer session.config override, or def when it is absent.
function caseInt(c: Case, key: string, def: number): number {
  const v = c.session?.config?.[key];
  if (typeof v === "number") {
    return Math.trunc(v);
  }
  return def;
}

// caseString reads a string session.config override; absent is "".
function caseString(c: Case, key: string): string {
  const v = c.session?.config?.[key];
  return typeof v === "string" ? v : "";
}

// caseStrings reads a list-of-strings session.config override; absent is [].
function caseStrings(c: Case, key: string): string[] {
  const v = c.session?.config?.[key];
  if (!Array.isArray(v)) {
    return [];
  }
  const out: string[] = [];
  for (const item of v) {
    if (typeof item === "string") {
      out.push(item);
    }
  }
  return out;
}

// gateSubAgents reads session.config "hitl.gate_sub_agents", defaulting to
// true — the production default ([hitl].gate_sub_agents via
// cfg.HITL.GateSubAgentsEnabled in cmd/nine/daemon.go) — so an interactive
// case's sub-agents are gated unless the case explicitly opts out.
function gateSubAgents(c: Case): boolean {
  const v = c.session?.config?.["hitl.gate_sub_agents"];
  return typeof v === "boolean" ? v : true;
}

// inprocWorkerHook is the unit-test stand-in for the wasm-runner: it runs the
// same worker loop (src/worker) in-process over the daemon's real worker
// socket, so the full worker protocol is exercised without the runner binary.
// Production always execs the wasm-runner (wasm-only spawn).
//
// The Go hook returns a synchronous (stop, crashCh, err); Client.connect is
// async in this port, so a connect failure is delivered on crashCh instead of
// as the return value.
function inprocWorkerHook(
  socketPath: string,
  subID: string,
  role: string,
  parentID: string,
): [stop: () => void, crashCh: Channel<Error>, err: Error | null] {
  const crashCh = new Channel<Error | null>(1);
  let cl: Client | null = null;
  void Client.connect(socketPath).then(
    (c) => {
      cl = c;
      void (async () => {
        try {
          await workerRun(c, subID, role, parentID, 0);
          await crashCh.send(null);
        } catch (err) {
          await crashCh.send(err as Error);
        }
        c.close(); //nolint:errcheck
      })();
    },
    (err) => {
      void crashCh.send(err as Error);
    },
  );
  return [() => cl?.close(), crashCh as unknown as Channel<Error>, null];
}

// caseBool reads a boolean session.config override; absent or non-bool is false.
function caseBool(c: Case, key: string): boolean {
  const v = c.session?.config?.[key];
  return typeof v === "boolean" ? v : false;
}

// caseDuration reads a duration session.config override (e.g.
// "daemon.self_reflection": "1s"), in milliseconds; absent or unparseable is 0 (off).
function caseDuration(c: Case, key: string): number {
  const s = caseString(c, key);
  try {
    return parseDurationMs(s);
  } catch {
    return 0;
  }
}

// parseDurationMs parses a Go time.ParseDuration string ("300ms", "1s", "1m30s",
// "1h") into milliseconds, throwing on an invalid one. Go durations are
// nanoseconds; this port works in milliseconds (see CONVENTIONS.md).
const durationUnitMs: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  "µs": 1e-3,
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
};

export function parseDurationMs(s: string): number {
  // Go special-cases a bare "0" (no unit required).
  if (s === "0" || s === "+0" || s === "-0") return 0;
  let i = 0;
  const sign = s.startsWith("-") ? -1 : 1;
  if (s.startsWith("-") || s.startsWith("+")) i = 1;
  let total = 0;
  let any = false;
  while (i < s.length) {
    const num = /^\d+(?:\.\d+)?/.exec(s.slice(i));
    if (!num) {
      throw new Error(`time: invalid duration ${JSON.stringify(s)}`);
    }
    i += num[0].length;
    const unit = /^(ns|us|µs|ms|s|m|h)/.exec(s.slice(i));
    if (!unit) {
      throw new Error(`time: missing unit in duration ${JSON.stringify(s)}`);
    }
    i += unit[0].length;
    total += parseFloat(num[0]) * durationUnitMs[unit[0]]!;
    any = true;
  }
  if (!any) {
    throw new Error(`time: invalid duration ${JSON.stringify(s)}`);
  }
  return sign * total;
}

// startCaseMCPServers brings up one manager-held MCP connection per server the
// case declares.
//
// It hand-mirrors startMCPServers in cmd/nine/daemon.go — same spec shape, same
// instance naming, same concurrent start with a wait — so a case exercises the
// path production uses rather than a shortcut. The wait matters for the same
// reason it does there: the tool registry has to be complete before the first
// turn, or the model is asked to use a tool that has not registered yet and the
// case fails as a model error.
//
// A server that fails to start is logged by tryStartMCPServer and skipped,
// leaving its tools absent — which surfaces as the case failing its trajectory
// assertion, naming the tool that never arrived.
async function startCaseMCPServers(mgr: PluginManager, servers: NonNullable<Setup["mcp_servers"]>): Promise<void> {
  // sync.WaitGroup -> Promise.all: every server starts concurrently, and the
  // wait is the point (see above).
  await Promise.all(
    servers.map(async (srv) => {
      const spec: ServerSpec = {
        name: srv.name ?? "",
        command: expandEnv(srv.command ?? ""),
        args: expandAll(srv.args ?? []),
        env: srv.env,
      };
      await mgr.tryStartMCPServer(spec);
    }),
  );
}

// expandAll applies environment expansion to each argument, so a case can point
// at a fixture the suite builds at run time without hardcoding a temp path.
function expandAll(args: string[]): string[] {
  if (args.length === 0) {
    return [];
  }
  return args.map((a) => expandEnv(a));
}

// expandEnv is os.ExpandEnv: $VAR and ${VAR} expand from the environment, an
// unset variable to empty.
function expandEnv(s: string): string {
  return s.replace(/\$(\w+)|\$\{(\w+)\}/g, (_m, a: string, b: string) => process.env[a ?? b] ?? "");
}

// childSignal is context.WithCancel(parent): a controller that aborts when the
// parent signal aborts (propagating its reason).
function childSignal(parent: AbortSignal | undefined): AbortController {
  const ctl = new AbortController();
  if (parent) {
    if (parent.aborted) {
      ctl.abort(parent.reason);
    } else {
      parent.addEventListener("abort", () => ctl.abort(parent.reason), { once: true });
    }
  }
  return ctl;
}

// abortError is ctx.Err(): the signal's reason when it carries one, else the
// context-canceled equivalent.
function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  return new Error("context canceled");
}

// sleep is time.Sleep that also wakes on abort (for the ctx.Done() selects).
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
