// Port of internal/agent/register_workflow.go.

import type * as llm from "../llm/index.js";
import { schema } from "../plugin/contract.js";
import type { Store } from "../memory/db.js";
import type { CreateResult, UpdateResult, Workflow } from "../workflow/workflow.js";
import type { SubAgentSpawnFn } from "./types.js";
import type { Dispatcher } from "./dispatcher.js";
import { decodeArgs, errMsg } from "./workspace.js";

export const workflowToolDefs: llm.ToolDef[] = [
  {
    name: "workflow_create",
    displayName: "Create Workflow",
    description:
      "Create a named workflow with an ordered list of step labels. Use this before delegating multi-step work to sub-agents. Returns a workflow_id and step IDs to reference in subsequent workflow_update calls.",
    input_schema: schema(
      `{"type":"object","required":["name","steps"],"properties":{"name":{"type":"string","description":"Short human-readable workflow name."},"steps":{"type":"array","items":{"type":"string"},"description":"Ordered list of step labels describing the work to be done."}}}`,
    ),
  },
  {
    name: "workflow_get",
    displayName: "Get Workflow",
    description: "Get the full plan and current step statuses for a workflow by ID.",
    input_schema: schema(`{"type":"object","required":["workflow_id"],"properties":{"workflow_id":{"type":"string"}}}`),
  },
  {
    name: "workflow_update",
    displayName: "Update Workflow",
    description:
      "Update a workflow step's status after work completes. When all steps reach a terminal status the workflow closes automatically.",
    input_schema: schema(
      `{"type":"object","required":["workflow_id","step_id","status"],"properties":{"workflow_id":{"type":"string"},"step_id":{"type":"string"},"status":{"type":"string","enum":["running","done","failed","skipped"]},"result":{"type":"string","description":"Final output of the step (optional)."},"failure_reason":{"type":"string","description":"Why the step failed (optional)."}}}`,
    ),
  },
  {
    name: "workflow_list",
    displayName: "List Workflows",
    description:
      "List your active workflows and the 10 most recently completed ones. Call this at the start of every turn to check for in-progress work and to recover after a restart.",
    input_schema: schema(`{"type":"object","properties":{}}`),
  },
  {
    name: "workflow_run_step",
    displayName: "Run Step",
    description:
      "Run a pending step for the first time: marks it running, spawns a sub-agent for the step, and marks it done or failed — one call instead of run_agent plus two workflow_update calls. For a failed step use workflow_retry_step.",
    input_schema: schema(
      `{"type":"object","required":["workflow_id","step_id"],"properties":{"workflow_id":{"type":"string"},"step_id":{"type":"string"}}}`,
    ),
  },
  {
    name: "workflow_retry_step",
    displayName: "Retry Step",
    description: "Reset a failed step to pending and immediately re-run it with a new sub-agent.",
    input_schema: schema(
      `{"type":"object","required":["workflow_id","step_id"],"properties":{"workflow_id":{"type":"string"},"step_id":{"type":"string"}}}`,
    ),
  },
];

/**
 * RegisterWorkflowTools registers all six workflow handlers into d. agentID
 * is the conversation that owns the workflows created by this loop. spawnFn
 * is used by workflow_run_step/workflow_retry_step to (re-)run a step's
 * sub-agent.
 */
export function registerWorkflowTools(d: Dispatcher, agentID: string, store: Store, spawnFn: SubAgentSpawnFn): void {
  d.handlers["workflow_create"] = (_signal, args) => {
    const req = decodeArgs<{ name: string; steps: string[] }>(args);
    if (req === null) {
      throw new Error("workflow_create: json: cannot unmarshal value into Go value of type struct");
    }
    const result: CreateResult = store.workflowCreate(agentID, req.name ?? "", req.steps ?? []);
    return JSON.stringify(result);
  };

  d.handlers["workflow_get"] = (_signal, args) => {
    const req = decodeArgs<{ workflow_id: string }>(args);
    if (req === null) {
      throw new Error("workflow_get: json: cannot unmarshal value into Go value of type struct");
    }
    const wf: Workflow = store.workflowGet(req.workflow_id ?? "");
    return JSON.stringify(wf);
  };

  d.handlers["workflow_update"] = (_signal, args) => {
    const req = decodeArgs<{ workflow_id: string; step_id: string; status: string; result?: string; failure_reason?: string }>(args);
    if (req === null) {
      throw new Error("workflow_update: json: cannot unmarshal value into Go value of type struct");
    }
    const result: UpdateResult = store.workflowUpdate(
      req.workflow_id ?? "",
      req.step_id ?? "",
      req.status ?? "",
      req.result ?? "",
      req.failure_reason ?? "",
    );
    return JSON.stringify(result);
  };

  d.handlers["workflow_list"] = () => {
    const workflows = store.workflowList(agentID);
    return JSON.stringify({ workflows });
  };

  d.handlers["workflow_run_step"] = async (signal, args) => {
    const req = decodeArgs<{ workflow_id: string; step_id: string }>(args);
    if (req === null) {
      throw new Error("workflow_run_step: json: cannot unmarshal value into Go value of type struct");
    }
    let wf: Workflow;
    try {
      wf = store.workflowGet(req.workflow_id ?? "");
    } catch (err) {
      throw new Error(`get workflow: ${errMsg(err)}`, { cause: err });
    }
    for (const s of wf.steps) {
      if (s.id === req.step_id && s.status !== "pending") {
        throw new Error(
          `step ${req.step_id} is ${s.status}, not pending — update it with workflow_update, or workflow_retry_step if it failed`,
        );
      }
    }
    return await runWorkflowStep(signal, store, spawnFn, req.workflow_id ?? "", req.step_id ?? "");
  };

  d.handlers["workflow_retry_step"] = async (signal, args) => {
    const req = decodeArgs<{ workflow_id: string; step_id: string }>(args);
    if (req === null) {
      throw new Error("workflow_retry_step: json: cannot unmarshal value into Go value of type struct");
    }
    try {
      store.workflowResetStep(req.workflow_id ?? "", req.step_id ?? "");
    } catch (err) {
      throw new Error(`reset step: ${errMsg(err)}`, { cause: err });
    }
    return await runWorkflowStep(signal, store, spawnFn, req.workflow_id ?? "", req.step_id ?? "");
  };
}

/**
 * runWorkflowStep marks a step running, spawns a sub-agent for its label, and
 * marks the step done/failed — the atomic run path shared by
 * workflow_run_step (first attempt, from pending) and workflow_retry_step
 * (after a reset to pending). Marking running is checked, not ignored: a
 * dependency gate refusal must not spawn a sub-agent whose result nothing
 * can record.
 */
async function runWorkflowStep(
  signal: AbortSignal | undefined,
  store: Store,
  spawnFn: SubAgentSpawnFn,
  workflowID: string,
  stepID: string,
): Promise<string> {
  let wf: Workflow;
  try {
    wf = store.workflowGet(workflowID);
  } catch (err) {
    throw new Error(`get workflow: ${errMsg(err)}`, { cause: err });
  }
  let label = stepID;
  for (const s of wf.steps) {
    if (s.id === stepID) {
      label = s.label;
      break;
    }
  }
  try {
    store.workflowUpdate(workflowID, stepID, "running", "", "");
  } catch (err) {
    throw new Error(`mark step running: ${errMsg(err)}`, { cause: err });
  }
  let result: string;
  try {
    result = await spawnFn(signal, label, "");
  } catch (err) {
    try {
      store.workflowUpdate(workflowID, stepID, "failed", "", errMsg(err)); //nolint:errcheck
    } catch {
      //nolint:errcheck
    }
    throw err;
  }
  try {
    store.workflowUpdate(workflowID, stepID, "done", result, ""); //nolint:errcheck
  } catch {
    //nolint:errcheck
  }
  return result;
}
