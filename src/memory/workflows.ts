// Ported from internal/memory/workflows.go.
//
// internal/memory remains the sole owner of the database handle; workflow.Service
// holds no database reference and depends only on the narrow Repository
// interface. The sqlWorkflowRepo class below is that SQL-backed Repository —
// db.ts dynamically imports it from here and wires it into Store.workflows.
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern).
import { randomBytes } from "node:crypto";

import { ErrNoRows, Store, errorMessage, type Rows, type db } from "./db.js";
import type { CreateResult, Repository, Step, UpdateResult, Workflow } from "../workflow/workflow.js";
import { EvWorkflowCancelled, EvWorkflowCreated, EvWorkflowFailed, EvWorkflowStep } from "./journal_state.js";
import { patchClass } from "../util/patch.js";

// newID generates a random UUID v4 (8-4-4-4-12 lowercase hex, version/variant
// bits set), matching Go's manual fmt.Sprintf("%08x-%04x-%04x-%04x-%012x").
export function newID(): string {
  const b = randomBytes(16);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

// rfc3339 renders t the way Go's t.UTC().Format(time.RFC3339) does: RFC3339 in
// UTC with no fractional seconds.
function rfc3339(t: Date): string {
  return t.toISOString().replace(/\.\d{3}Z$/, "Z");
}

// sqlWorkflowRepo is the SQL-backed workflow.Repository implementation.
export class sqlWorkflowRepo implements Repository {
  constructor(private readonly db: db) {}

  insert(id: string, name: string, agentID: string, steps: Step[], createdAt: string): void {
    const stepsJSON = JSON.stringify(steps);
    this.db.exec(
      `INSERT INTO workflows (id, name, status, agent_id, steps, created_at, updated_at)
		 VALUES (?, ?, 'active', ?, ?, ?, ?)`,
      id,
      name,
      agentID,
      stepsJSON,
      createdAt,
      createdAt,
    );
  }

  load(id: string): Workflow {
    let cols: unknown[];
    try {
      cols = this.db
        .queryRow(
          `SELECT id, name, status, agent_id, steps, created_at, updated_at
		 FROM workflows WHERE id = ?`,
          id,
        )
        .scan();
    } catch (e) {
      if (e === ErrNoRows) throw new Error(`workflow not found: ${id}`);
      throw e;
    }
    const [wID, wName, wStatus, wAgentID, stepsJSON, wCreatedAt, wUpdatedAt] = cols as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    let steps: Step[];
    try {
      steps = JSON.parse(stepsJSON) as Step[];
    } catch (e) {
      throw new Error(`parse steps: ${errorMessage(e)}`);
    }
    return {
      id: wID,
      name: wName,
      status: wStatus,
      agent_id: wAgentID,
      steps,
      created_at: wCreatedAt,
      updated_at: wUpdatedAt,
    };
  }

  save(id: string, steps: Step[], status: string): void {
    const stepsJSON = JSON.stringify(steps);
    const now = rfc3339(new Date());
    this.db.exec(`UPDATE workflows SET steps = ?, status = ?, updated_at = ? WHERE id = ?`, stepsJSON, status, now, id);
  }

  private scan(rows: Rows): Workflow[] {
    const out: Workflow[] = [];
    while (rows.next()) {
      const [id, name, status, agentID, stepsJSON, createdAt, updatedAt] = rows.scan() as [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ];
      let steps: Step[];
      try {
        steps = JSON.parse(stepsJSON) as Step[];
      } catch {
        steps = []; // Go: w.Steps = []workflow.Step{}
      }
      out.push({ id, name, status, agent_id: agentID, steps, created_at: createdAt, updated_at: updatedAt });
    }
    const err = rows.err();
    rows.close();
    if (err) throw err;
    return out;
  }

  listActive(agentID: string): Workflow[] {
    const sel = `SELECT id, name, status, agent_id, steps, created_at, updated_at FROM workflows`;
    if (agentID === "") {
      return this.scan(this.db.query(sel + ` WHERE status = 'active' ORDER BY created_at DESC`));
    }
    return this.scan(this.db.query(sel + ` WHERE agent_id = ? AND status = 'active' ORDER BY created_at DESC`, agentID));
  }

  listRecent(agentID: string, limit: number): Workflow[] {
    const sel = `SELECT id, name, status, agent_id, steps, created_at, updated_at FROM workflows`;
    if (agentID === "") {
      return this.scan(this.db.query(sel + ` WHERE status != 'active' ORDER BY updated_at DESC LIMIT ?`, limit));
    }
    return this.scan(
      this.db.query(sel + ` WHERE agent_id = ? AND status != 'active' ORDER BY updated_at DESC LIMIT ?`, agentID, limit),
    );
  }

  notify(conversationID: string, message: string): void {
    const now = rfc3339(new Date());
    this.db.exec(
      `INSERT INTO notifications (id, conversation_id, message, requires_approval, delivered, created_at)
		 VALUES (?, ?, ?, 0, 0, ?)`,
      newID(),
      conversationID,
      message,
      now,
    );
  }
}

declare module "./db.js" {
  interface Store {
    // WorkflowCreate creates a new workflow and returns its id and initial steps.
    workflowCreate(agentID: string, name: string, stepLabels: string[]): CreateResult;
    // WorkflowGet returns a workflow by id.
    workflowGet(id: string): Workflow;
    // WorkflowUpdate updates a step's status and auto-closes the workflow when
    // all steps reach a terminal state.
    workflowUpdate(workflowID: string, stepID: string, status: string, result: string, failureReason: string): UpdateResult;
    // WorkflowList returns active workflows and the 10 most recently completed.
    // Pass "" for agentID to list across all agents.
    workflowList(agentID: string): Workflow[];
    // WorkflowScrub marks any running steps as failed ("interrupted") on startup.
    // Returns the number of workflows that were modified.
    workflowScrub(): number;
    // WorkflowFail marks all pending/running steps as failed and closes the
    // workflow. Pass id="" with all=true to fail all active workflows.
    workflowFail(id: string, all: boolean): number;
    // WorkflowCancel cancels a workflow: pending steps are skipped, running steps fail.
    workflowCancel(id: string): number;
    // WorkflowResetStep resets a step back to pending and re-opens the workflow
    // if it was closed.
    workflowResetStep(workflowID: string, stepID: string): void;
    // workflowAgent returns the session a workflow belongs to, for attributing
    // its journal events; "" (the daemon) when it cannot be read.
    workflowAgent(id: string): string;
  }
}

// WorkflowCreate creates a new workflow and returns its id and initial steps.
patchClass(() => Store, "workflowCreate", function (this: Store, agentID: string, name: string, stepLabels: string[]): CreateResult {
  const res = this.workflows.create(agentID, name, stepLabels);
  this.journalState(agentID, EvWorkflowCreated, { id: res.id, name, steps: res.steps.length });
  return res;
});

// WorkflowGet returns a workflow by id.
patchClass(() => Store, "workflowGet", function (this: Store, id: string): Workflow {
  return this.workflows.get(id);
});

// WorkflowUpdate updates a step's status and auto-closes the workflow when all
// steps reach a terminal state.
patchClass(() => Store, "workflowUpdate", function (this: Store,
  workflowID: string,
  stepID: string,
  status: string,
  result: string,
  failureReason: string,
): UpdateResult {
  const res = this.workflows.update(workflowID, stepID, status, result, failureReason);
  if (res.ok) {
    this.journalState(this.workflowAgent(workflowID), EvWorkflowStep, {
      id: workflowID,
      step_id: stepID,
      status,
      workflow_status: res.workflow_status,
    });
  }
  return res;
});

// workflowAgent returns the session a workflow belongs to, for attributing its
// journal events; "" (the daemon) when it cannot be read.
patchClass(() => Store, "workflowAgent", function (this: Store, id: string): string {
  try {
    return this.workflows.get(id).agent_id;
  } catch {
    return "";
  }
});

// WorkflowList returns active workflows and the 10 most recently completed.
// Pass "" for agentID to list across all agents.
patchClass(() => Store, "workflowList", function (this: Store, agentID: string): Workflow[] {
  return this.workflows.list(agentID);
});

// WorkflowScrub marks any running steps as failed ("interrupted") on startup.
// Returns the number of workflows that were modified.
patchClass(() => Store, "workflowScrub", function (this: Store,): number {
  return this.workflows.scrub();
});

// WorkflowFail marks all pending/running steps as failed and closes the workflow.
// Pass id="" with all=true to fail all active workflows.
patchClass(() => Store, "workflowFail", function (this: Store, id: string, all: boolean): number {
  const n = this.workflows.fail(id, all);
  if (n > 0) {
    const agent = id !== "" ? this.workflowAgent(id) : "";
    this.journalState(agent, EvWorkflowFailed, { id, all, count: n });
  }
  return n;
});

// WorkflowCancel cancels a workflow: pending steps are skipped, running steps fail.
patchClass(() => Store, "workflowCancel", function (this: Store, id: string): number {
  const n = this.workflows.cancel(id);
  if (n > 0) {
    this.journalState(this.workflowAgent(id), EvWorkflowCancelled, { id });
  }
  return n;
});

// WorkflowResetStep resets a step back to pending and re-opens the workflow if it was closed.
patchClass(() => Store, "workflowResetStep", function (this: Store, workflowID: string, stepID: string): void {
  this.workflows.resetStep(workflowID, stepID);
});
