import { log } from "../util/logger.js";
import { ProcessStopped } from "../memory/processes.js";
import type { Store } from "../memory/db.js";
import type { ProcessBackend } from "./goal_session.js";

// SelfReflectionAgentID is the well-known, fixed session ID for the dedicated
// self-reflection session, and the id of the process driving it.
// new_conversation always assigns a generated UUID, so this fixed string can
// never collide.
export const SelfReflectionAgentID = "self-reflection";

// BootstrapSelfKV writes initial self/* KV seeds on first start.
// self/learned is intentionally omitted — the first reflection turn creates it.
export function bootstrapSelfKV(store: Store, loadedPlugins: string[]): void {
  const [, found] = store.get("self/identity");
  if (found) {
    return; // already bootstrapped
  }

  const toolList = loadedPlugins.join(", ");
  store.set(
    "self/identity",
    "Nine is a persistent AI agent daemon. It maintains conversation history, can execute shell commands, manage files, make HTTP requests, browse the web, run background goals and workflows, delegate to sub-agents, and write its own skills. It is self-improving and stores its evolving self-model in the self/ key-value namespace.",
  );
  store.set("self/capabilities", "Loaded plugins: " + toolList + ". Can use all tools exposed by these plugins.");
  log.info("bootstrapped self/* KV keys");
}

// ReconcileSelfReflection migrates the legacy global self-reflection process:
// reflection is now per-session, spawned as a child agent on each session's
// turns (reflect_agent.go), so the single global `reflect` process is stopped
// if a previous version left one running. The row and session are kept, so the
// history stays readable. intervalMs is accepted for call-site compatibility and
// no longer creates anything.
export function reconcileSelfReflection(store: ProcessBackend, intervalMs: number): void {
  void intervalMs; // accepted for call-site compatibility; no longer used
  const [existing, found] = store.processGet(SelfReflectionAgentID);
  if (!found || existing.state === ProcessStopped) {
    return;
  }
  try {
    store.processSetState(SelfReflectionAgentID, ProcessStopped);
  } catch (err) {
    throw new Error(`stop the legacy self-reflection process: ${(err as Error).message}`, { cause: err });
  }
  log.info("legacy global self-reflection process stopped; reflection is per-session now (reflect_agent.go)");
}
