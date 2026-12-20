// Port of cmd/nine/standing_agents.go — boot-time reconciliation of the
// pre-defined (standing) agents declared in nine.toml.
import { parseDurationMs, type ProcessConfig } from "../../config/index.js";
import { parse as parseCron } from "../../cron/cron.js";
// TS2307 until the runtime package is ported (concurrent agent).
import * as runtime from "../../runtime/index.js";
import type { Daemon } from "../../runtime/index.js";
import type { Store } from "../../memory/db.js";
import type { Goal } from "../../memory/goals.js";
import { log } from "../../util/logger.js";

// configGoalOrigin is the goals.parent_type sentinel marking a goal seeded from
// a goal [[process]] block rather than a conversation. Reconciliation touches
// only these, never a conversation-created goal (adr/predefined-agents-design.md §3.3).
const configGoalOrigin = runtime.configGoalOrigin;

// defaultStandingRole is the role a goal [[process]] runs when none is configured: the
// read-only monitor (adr/predefined-agents-design.md §6).
const defaultStandingRole = "monitor";

// reconcileStandingAgents brings the pre-defined agents declared in nine.toml
// up to their desired state at boot (adr/predefined-agents-design.md §3.3, §4). Config
// owns each agent's *definition* (description/role/delegates/trigger, reconciled
// in place every boot); the agent owns its *run-state* (goal status) — a goal
// the agent paused or finished is never resurrected. It runs after the daemon is
// fully wired and before ResumeSessions, which revives anything already seeded.
export async function reconcileStandingAgents(
  signal: AbortSignal,
  store: Store,
  daemon: Daemon,
  blocks: ProcessConfig[] | null,
  authoritative: boolean,
): Promise<void> {
  const agents = goalBlocks(blocks ?? []);
  for (const a of agents) {
    if (a.name === "" || a.goal === "") {
      continue;
    }

    // Resolve the wake trigger: a cron schedule, a fixed interval, or the
    // default interval when neither is set.
    let interval = 0; // 0 ms = unset; time.Duration zero value
    if (a.every !== "") {
      let d = 0;
      let err: unknown = null;
      try {
        d = parseDurationMs(a.every);
      } catch (e) {
        err = e;
      }
      if (err !== null || d <= 0) {
        log.warn("skipping goal [[process]]: invalid interval", "id", a.name, "every", a.every, "err", err);
        continue;
      }
      interval = d;
    }
    if (a.schedule !== "") {
      try {
        parseCron(a.schedule);
      } catch (err) {
        log.warn("skipping goal [[process]]: invalid cron schedule", "id", a.name, "schedule", a.schedule, "err", err);
        continue;
      }
    }

    let role = a.role;
    if (role === "") {
      role = defaultStandingRole;
    }

    let goal: Goal | null;
    try {
      goal = store.goalGet(a.name);
    } catch (err) {
      log.warn("standing agent reconcile: goal lookup failed", "id", a.name, "err", err);
      continue;
    }

    if (goal === null) {
      // First sighting: seed the goal (config origin) and start its shell.
      try {
        store.goalCreate(a.name, a.goal, "", configGoalOrigin);
      } catch (err) {
        log.warn("standing agent reconcile: goal create failed", "id", a.name, "err", err);
        continue;
      }
      try {
        await daemon.spawnStandingSession(signal, a.name, role, a.delegates, interval, a.schedule, a.budget);
      } catch (err) {
        log.warn("standing agent reconcile: spawn failed", "id", a.name, "err", err);
        continue;
      }
      log.info("standing agent created", "id", a.name, "role", role);
      continue;
    }

    // Never reconcile a goal Nine didn't seed from config — a conversation
    // may have created a goal that happens to share this id.
    if (goal.parent_type !== configGoalOrigin) {
      log.warn("standing agent reconcile: id collides with a non-config goal; skipping", "id", a.name);
      continue;
    }

    // Config owns the definition: reconcile the description in place.
    if (goal.description !== a.goal) {
      try {
        store.goalUpdateDescription(a.name, a.goal);
      } catch (err) {
        log.warn("standing agent reconcile: description update failed", "id", a.name, "err", err);
      }
    }

    // The agent owns run-state: only an active goal is (re)spawned; a paused
    // or finished agent keeps its status and is not resurrected (§4).
    if (goal.status === "active") {
      try {
        await daemon.spawnStandingSession(signal, a.name, role, a.delegates, interval, a.schedule, a.budget);
      } catch (err) {
        log.warn("standing agent reconcile: spawn failed", "id", a.name, "err", err);
      }
    } else {
      log.info("standing agent not resurrected (agent-owned status)", "id", a.name, "status", goal.status);
    }
  }

  // Subtractive reconciliation (opt-in): when config is authoritative, retire
  // config-origin goals no longer listed in nine.toml (docs/predefined-agents.md
  // §7 v3). Runs after the additive pass so a re-declared id is never treated as
  // removed.
  if (authoritative) {
    await subtractStandingAgents(signal, store, daemon, agents);
  }
}

// subtractStandingAgents archives and stops every config-origin standing agent
// whose id is no longer present in the config, leaving conversation-created
// goals untouched. Only live (active/paused) agents are archived; already-
// terminal ones are left as-is (their session is not running post-boot anyway).
async function subtractStandingAgents(
  signal: AbortSignal,
  store: Store,
  daemon: Daemon,
  agents: ProcessConfig[],
): Promise<void> {
  const desired = desiredAgentIDs(agents);
  let goals: Goal[] | null;
  try {
    goals = store.goalList();
  } catch (err) {
    log.warn("subtractive reconcile: goal list failed", "err", err);
    return;
  }
  for (const g of removedConfigGoals(goals ?? [], desired)) {
    try {
      await daemon.teardownStandingSession(signal, g.id);
    } catch (err) {
      log.warn("subtractive reconcile: teardown failed", "id", g.id, "err", err);
    }
    if (g.status === "active" || g.status === "paused") {
      try {
        store.goalUpdateStatus(g.id, "archived");
      } catch (err) {
        log.warn("subtractive reconcile: archive failed", "id", g.id, "err", err);
        continue;
      }
    }
    log.info("standing agent removed from config; retired", "id", g.id, "was", g.status);
  }
}

// desiredAgentIDs is the set of non-empty ids declared in the config — the
// standing agents the operator still wants Nine to manage.
function desiredAgentIDs(agents: ProcessConfig[]): Map<string, boolean> {
  const set = new Map<string, boolean>();
  for (const a of agents) {
    if (a.name !== "") {
      set.set(a.name, true);
    }
  }
  return set;
}

// removedConfigGoals returns the config-origin goals not present in desired —
// the standing agents to tear down. Goals created by a conversation
// (parent_type != "config") are never included, so subtractive reconciliation
// can never touch a human-created goal (adr/predefined-agents-design.md §4).
function removedConfigGoals(goals: Goal[], desired: Map<string, boolean>): Goal[] {
  const out: Goal[] = [];
  for (const g of goals) {
    if (g.parent_type !== configGoalOrigin) {
      continue;
    }
    if (desired.get(g.id) === true) {
      continue;
    }
    out.push(g);
  }
  return out;
}

// goalBlocks are the [[process]] blocks that declare a standing agent: a pursue
// process bound to a goal this file owns.
function goalBlocks(blocks: ProcessConfig[]): ProcessConfig[] {
  const out: ProcessConfig[] = [];
  for (const b of blocks) {
    if (b.goal !== "") {
      out.push(b);
    }
  }
  return out;
}
