// Port of internal/agent/register_goals.go.

import type * as llm from "../llm/index.js";
import { schema } from "../plugin/contract.js";
import type { Store } from "../memory/db.js";
import { newID } from "../memory/workflows.js";
import type { Goal } from "../memory/goals.js";
import { parseCadence } from "../cron/cadence.js";
import type { GoalSessionSpawnFn } from "./types.js";
import type { Dispatcher } from "./dispatcher.js";
import { decodeArgs, errMsg } from "./workspace.js";

export const goalToolDefs: llm.ToolDef[] = [
  {
    name: "goal_create",
    displayName: "Create Goal",
    description:
      "Create a persistent, open-ended goal (no defined end condition, e.g. 'monitor this repo for security issues'). A top-level goal gets a background session that works on it between your turns. Give a schedule for recurring work ('keep me updated', 'a daily digest'): the session then does the whole job once per run instead of checking every few minutes.",
    input_schema: schema(
      `{"type":"object","required":["description"],"properties":{"description":{"type":"string"},"schedule":{"type":"string","description":"For recurring work on a top-level goal: how often it runs, as a duration (24h, 6h) or a 5-field cron expression ('0 8 * * *' is daily at 08:00 UTC). Leave out for a goal to work on until it is done."},"parent_id":{"type":"string","description":"The conversation or goal this one comes from. Defaults to the current conversation."},"parent_type":{"type":"string","enum":["conversation","goal"]}}}`,
    ),
  },
  {
    name: "goal_get",
    displayName: "Get Goal",
    description: "Get a goal by ID, including its status and sub-goal/task tree.",
    input_schema: schema(`{"type":"object","required":["goal_id"],"properties":{"goal_id":{"type":"string"}}}`),
  },
  {
    name: "goal_list",
    displayName: "List Goals",
    description:
      "List all goals. Call this at the start of any turn that involves open-ended, persistent work to check for active goals and recover after a restart.",
    input_schema: schema(`{"type":"object","properties":{}}`),
  },
  {
    name: "goal_update_status",
    displayName: "Update Goal",
    description: "Update a goal's status.",
    input_schema: schema(
      `{"type":"object","required":["goal_id","status"],"properties":{"goal_id":{"type":"string"},"status":{"type":"string","enum":["active","paused","done","archived"],"description":"active = in progress, paused = temporarily on hold, done = completed or resolved, archived = retired without completion."}}}`,
    ),
  },
];

/** goalStatuses are the statuses goal_update_status accepts, as its schema lists. */
const goalStatuses = ["active", "paused", "done", "archived"];

/**
 * RegisterGoalTools registers all four goal handlers into d (goal_create plus
 * the three self-management tools). It is the combined convenience used where a
 * role gets both delegation and goal-ownership; the daemon's loop builder wires
 * the two subsets independently (adr/predefined-agents-design.md §3.1).
 */
export function registerGoalTools(d: Dispatcher, agentID: string, store: Store, spawnFn: GoalSessionSpawnFn | null): void {
  registerGoalCreate(d, agentID, store, spawnFn);
  registerGoalManagement(d, store);
}

/**
 * RegisterGoalCreate registers the goal_create handler into d. agentID is the
 * conversation that owns goals created without an explicit parent. spawnFn,
 * if non-null, is called for newly-created top-level goals to start their
 * background "pursue" session — pass null for sub-goals or at depths that
 * should not spawn sessions (see docs/goal-sessions.md).
 *
 * goal_create is a delegation/orchestration tool: it is gated behind a role's
 * Delegates flag. The goal *self-management* tools (goal_get, goal_list,
 * goal_update_status) are registered separately by
 * registerGoalManagement, since a standing agent must steer its own goal
 * regardless of whether it can delegate (adr/predefined-agents-design.md §3.1).
 */
export function registerGoalCreate(d: Dispatcher, agentID: string, store: Store, spawnFn: GoalSessionSpawnFn | null): void {
  d.handlers["goal_create"] = async (signal, args) => {
    const req = decodeArgs<{ description: string; schedule?: string; parent_id?: string; parent_type?: string }>(args);
    if (req === null) {
      throw new Error("goal_create: json: cannot unmarshal value into Go value of type struct");
    }
    if ((req.description ?? "") === "") {
      throw new Error("goal_create: description is required");
    }
    const parentID = req.parent_id ?? "";
    let parentType = req.parent_type ?? "";
    const schedule = req.schedule ?? "";
    if (parentID === "") {
      // Go mutates req.ParentID/ParentType here.
      (req as { parent_id: string }).parent_id = agentID;
      parentType = "conversation";
    }
    if (schedule !== "") {
      if (parentType !== "conversation") {
        throw new Error("goal_create: only a top-level goal recurs; a sub-goal is worked on in its parent's runs");
      }
      if (spawnFn === null) {
        throw new Error("goal_create: this session cannot start a goal's runs, so its goal cannot recur; leave out the schedule");
      }
      try {
        parseCadence(schedule);
      } catch (err) {
        throw new Error(`goal_create: ${errMsg(err)}`, { cause: err });
      }
    }
    const id = newID();
    store.goalCreate(id, req.description!, parentID === "" ? agentID : parentID, parentType);
    const g = store.goalGet(id);
    // Go: marshal g, then unmarshal into map[string]any — a JSON round trip.
    const result: Record<string, unknown> = JSON.parse(JSON.stringify(g)) as Record<string, unknown>;

    if (spawnFn !== null && parentType === "conversation") {
      const spawned = await spawnFn(signal, id, schedule);
      if (spawned) {
        result["pursue_session"] = "spawned";
      } else {
        result["pursue_session"] = "limit_reached";
      }
      // The cadence lives on the goal's process, which the spawn wrote.
      const g2 = store.goalGet(id);
      if (g2 !== null && g2.schedule !== "" && g2.schedule !== undefined) {
        result["schedule"] = g2.schedule;
      }
    }

    return JSON.stringify(result);
  };
}

/**
 * RegisterGoalManagement registers the goal self-management handlers into d:
 * goal_get, goal_list, and goal_update_status. These are
 * the tools a goal-owning session uses to steer its own goal (read status,
 * pause/finish itself, record findings). They carry no delegation authority and
 * are registered for every pursue-shell session regardless of role
 * (adr/predefined-agents-design.md §3.1), and for delegating roles alongside
 * registerGoalCreate.
 */
export function registerGoalManagement(d: Dispatcher, store: Store): void {
  d.handlers["goal_get"] = (_signal, args) => {
    const req = decodeArgs<{ goal_id: string }>(args);
    if (req === null) {
      throw new Error("goal_get: json: cannot unmarshal value into Go value of type struct");
    }
    const g: Goal | null = store.goalGet(req.goal_id ?? "");
    if (g === null) {
      throw new Error(`goal not found: ${req.goal_id ?? ""}`);
    }
    return JSON.stringify(g);
  };

  d.handlers["goal_list"] = () => {
    const goals = store.goalList();
    return JSON.stringify({ goals });
  };

  d.handlers["goal_update_status"] = (_signal, args) => {
    const req = decodeArgs<{ goal_id: string; status: string }>(args);
    if (req === null) {
      throw new Error("goal_update_status: json: cannot unmarshal value into Go value of type struct");
    }
    // The store writes any string to any id and reports success even when
    // no goal matched, so a wrong id or a misspelt status came back "ok"
    // and the model believed the goal had changed.
    if ((req.goal_id ?? "") === "") {
      throw new Error("goal_update_status: goal_id is required");
    }
    if (!goalStatuses.includes(req.status ?? "")) {
      throw new Error(`goal_update_status: status ${JSON.stringify(req.status ?? "")} is not one of ${goalStatuses.join(", ")}`);
    }
    const g = store.goalGet(req.goal_id!);
    if (g === null) {
      throw new Error(`goal not found: ${req.goal_id}; goal_list shows every goal's id`);
    }
    store.goalUpdateStatus(req.goal_id!, req.status!);
    return "ok";
  };
}
