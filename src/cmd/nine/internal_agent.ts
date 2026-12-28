// Port of cmd/nine/internal_agent.go — Nine's own agent around the runtime
// (adr/agent-boundary.md): what it puts in the store before the daemon is
// assembled, and what it runs beside the daemon once it is wired. The sessions
// themselves come from runtime.InternalAgent.
import {
  buildProvider,
  selfReflectionIntervalMs,
  type Config,
} from "../../config/index.js";
// TS2307 until the runtime package is ported (concurrent agent).
import * as runtime from "../../runtime/index.js";
import type { Embedder } from "../../embed/embedder.js";
import type { Store } from "../../memory/db.js";
import type { Manager } from "../../plugin/manager.js";
import { log } from "../../util/logger.js";
import { errText } from "./main.js";
import { reconcileStandingAgents } from "./standing_agents.js";

// bootInternalAgent seeds the store with what the internal agent's sessions
// read: skills, the self-model, and the self-reflection session. An error
// stops the boot.
export async function bootInternalAgent(
  cfg: Config,
  store: Store,
  embedder: Embedder | null,
  plugins: Manager,
): Promise<void> {
  // Seed built-in skills from the binary into the store (immutable; refreshed
  // every boot). Agent-authored skills persist across restarts untouched.
  try {
    await runtime.seedSkills(store, embedder);
  } catch (err) {
    log.warn("seed skills", "err", err);
  }

  // Seed operator-authored skills and roles from [skills].user_dir, after the
  // built-ins so a collision is caught against the full built-in set. Invalid
  // files are skipped with a logged reason; the daemon still boots.
  try {
    await runtime.seedUserSkills(store, embedder, cfg.skills.user_dir);
  } catch (err) {
    log.warn("seed user skills", "dir", cfg.skills.user_dir, "err", err);
  }

  // A packaged self-model, if the operator configured one, runs first: it fills
  // self/identity so the generic default below is never written over the
  // identity this instance was shipped with (adr/personality-pattern.md §4).
  // A malformed file stops the boot rather than silently producing generic Nine
  // under a personality's name.
  try {
    await runtime.bootstrapSelfModel(store, cfg.bootstrap.self_model_path);
  } catch (err) {
    throw new Error(`self-model bootstrap: ${errText(err)}`, { cause: err });
  }

  // Bootstrap the self-model with the current plugin list, so it can answer questions about them.
  try {
    await runtime.bootstrapSelfKV(store, await plugins.listRunning());
  } catch (err) {
    log.error("failed to bootstrap self KV", "err", err);
  }

  // Reconcile the self-reflection process against config — writing it, or
  // stopping it when the operator has turned reflection off. The process
  // runner starts it.
  try {
    await runtime.reconcileSelfReflection(store, selfReflectionIntervalMs(cfg));
  } catch (err) {
    log.error("failed to reconcile self-reflection session", "err", err);
  }
}

// startInternalAgent starts the internal agent's background work on a wired
// daemon: the related-session indexer, the instance name, the supervisor, and
// the standing agents declared in config. It runs before the daemon starts.
// The indexer/supervisor in-process-vs-child choice lives in the assembly seam
// (runtime.Assembly.StartIndexer/StartSupervisor, adr/agent-processes.md P4),
// shared with the eval harness.
export async function startInternalAgent(
  signal: AbortSignal,
  cfg: Config,
  store: Store,
  embedder: Embedder | null,
  asm: runtime.Assembly,
): Promise<void> {
  const daemon = asm.daemon;

  // Out-of-band subscribers (adr/reactive-events.md): on by default, but a
  // no-op without an embedder and never on the agent loop. Set
  // related_sessions_index = false to disable.
  await asm.startIndexer(signal);

  // Resolve this instance's display name (sent to clients as the instance name): the
  // configured name if set, else a previously generated one from the store,
  // else a placeholder that a background LLM call replaces with a random name
  // and persists (docs/configuration.md). Non-blocking.
  daemon.resolveInstanceName(signal, cfg.daemon.instance_name, store, buildProvider(cfg));

  // P4 (adr/agent-processes.md): with supervisor_process the consumer runs as a
  // child process instead; producers still journal daemon-side.
  await asm.startSupervisor(signal);

  // Reconcile pre-defined agents declared in nine.toml: seed a config-owned
  // goal + pursue shell for each, and bring existing ones' definitions in line
  // with the file (docs/predefined-agents.md). Their goals and processes are
  // agent-owned (§1): under the per-agent layout they seat in the default
  // agent's database, so the reconcile runs through the store router.
  const goalStore = (asm.storeRouter ?? store) as unknown as Store;
  await reconcileStandingAgents(signal, goalStore, daemon, cfg.process, cfg.processes.authoritative);
}
