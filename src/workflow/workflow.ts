/**
 * workflow holds the domain logic for named, persistent execution plans:
 * creating them, advancing step status, auto-closing when all steps reach a
 * terminal state, and operator actions (cancel/fail/scrub/retry).
 *
 * Persistence is abstracted behind the Repository interface so Service can be
 * tested without a database. The concrete SQLite-backed implementation lives
 * in src/memory, which is the sole owner of the shared database.
 */
import { randomBytes } from "node:crypto";

// Step is one step in a workflow's ordered plan.
export interface Step {
  id: string;
  label: string;
  status: string; // pending|running|done|failed|skipped
  agent_id?: string;
  result?: string;
  failure_reason?: string;
  depends_on?: string[];
  updated_at: string;
}

// Workflow is a named, persistent execution plan with an ordered list of steps.
export interface Workflow {
  id: string;
  name: string;
  status: string; // active|done|failed|cancelled
  agent_id: string;
  steps: Step[];
  created_at: string;
  updated_at: string;
}

// CreateResult is returned from Service.create.
export interface CreateResult {
  id: string;
  steps: Step[];
}

// UpdateResult is returned from Service.update.
export interface UpdateResult {
  ok: boolean;
  workflow_status: string;
  discarded?: boolean;
}

/**
 * Repository is the persistence seam Service depends on. The concrete
 * implementation (see src/memory) is backed by the shared SQLite store;
 * tests can supply a fake. better-sqlite3 is synchronous, so these methods
 * are synchronous too and throw on error (where Go returns error).
 */
export interface Repository {
  // insert persists a newly created workflow with status "active".
  insert(id: string, name: string, agentID: string, steps: Step[], createdAt: string): void;
  // load returns a workflow by ID, or throws if it doesn't exist.
  load(id: string): Workflow;
  // save persists the workflow's steps and derived status.
  save(id: string, steps: Step[], status: string): void;
  // listActive returns active workflows, newest first. agentID == "" matches all agents.
  listActive(agentID: string): Workflow[];
  // listRecent returns the most recently updated non-active workflows (most
  // recent first, capped at limit). agentID == "" matches all agents.
  listRecent(agentID: string, limit: number): Workflow[];
  // notify records a user-facing notification for conversationID.
  notify(conversationID: string, message: string): void;
}

// Service implements workflow domain logic against a Repository.
export class Service {
  private readonly repo: Repository;

  constructor(repo: Repository) {
    this.repo = repo;
  }

  // create starts a new workflow with the given ordered step labels, all initially pending.
  create(agentID: string, name: string, stepLabels: string[]): CreateResult {
    if (name === "") {
      throw new Error("name is required");
    }
    const id = newID();
    const ts = now();
    const steps: Step[] = stepLabels.map((label, i) => ({
      id: `s${i}`,
      label,
      status: "pending",
      depends_on: [],
      updated_at: ts,
    }));
    this.repo.insert(id, name, agentID, steps, ts);
    return { id, steps };
  }

  // get returns a workflow by ID.
  get(id: string): Workflow {
    return this.repo.load(id);
  }

  /**
   * update sets a step's status (and optionally its result/failure reason),
   * resolving dependency gates and auto-closing the workflow once every step
   * reaches a terminal state. A terminal step status posts a user-facing
   * notification to the workflow's owning conversation.
   */
  update(workflowID: string, stepID: string, status: string, result: string, failureReason: string): UpdateResult {
    const w = this.repo.load(workflowID);

    if (w.status === "cancelled") {
      return { ok: true, workflow_status: w.status, discarded: true };
    }

    const step = w.steps.find((s) => s.id === stepID);
    if (!step) {
      throw new Error(`step ${stepID} not found in workflow ${workflowID}`);
    }

    let newStatus = status;
    const dependsOn = step.depends_on ?? [];
    if (newStatus === "running" && dependsOn.length > 0) {
      for (const depID of dependsOn) {
        for (const dep of w.steps) {
          if (dep.id !== depID) {
            continue;
          }
          switch (dep.status) {
            case "failed":
            case "skipped":
              newStatus = "skipped";
              failureReason = "dependency " + depID + " did not complete successfully";
              break;
            case "pending":
            case "running":
              throw new Error(`dependency ${depID} is still ${dep.status}; cannot start step ${stepID} yet`);
          }
        }
      }
    }

    const ts = now();
    step.status = newStatus;
    if (result !== "") {
      step.result = result;
    }
    if (failureReason !== "") {
      step.failure_reason = failureReason;
    }
    step.updated_at = ts;

    const wfStatus = terminalStatus(w.status, w.steps);
    this.repo.save(workflowID, w.steps, wfStatus);

    if (isTerminal(newStatus)) {
      let msg = `[workflow step ${newStatus}] ${step.label}`;
      if (step.result) {
        msg += " → " + step.result;
      }
      try {
        this.repo.notify(w.agent_id, msg);
      } catch {
        // Notification failure is non-fatal; Go ignores the error too.
      }
    }

    return { ok: true, workflow_status: wfStatus };
  }

  // list returns active workflows and the 10 most recently completed ones.
  // Pass "" for agentID to list across all agents.
  list(agentID: string): Workflow[] {
    const active = this.repo.listActive(agentID);
    const recent = this.repo.listRecent(agentID, 10);
    // Go coerces a nil result to an empty slice so it marshals as [] not null;
    // spreading always yields a non-nil array, which has the same effect.
    return [...active, ...recent];
  }

  /**
   * scrub marks any "running" step as "failed" ("interrupted") across all active
   * workflows — recovery for ungraceful shutdowns where no process will ever
   * update those steps. Returns the number of workflows modified.
   */
  scrub(): number {
    const workflows = this.repo.listActive("");

    const ts = now();
    let scrubbed = 0;
    for (const w of workflows) {
      let changed = false;
      for (const step of w.steps) {
        if (step.status === "running") {
          step.status = "failed";
          step.failure_reason = "interrupted";
          step.updated_at = ts;
          changed = true;
        }
      }
      if (!changed) {
        continue;
      }
      this.repo.save(w.id, w.steps, terminalStatus("active", w.steps));
      scrubbed++;
    }
    return scrubbed;
  }

  /**
   * fail marks all pending/running steps as failed ("cancelled") and closes the
   * workflow as failed. Pass id="" with all=true to fail every active workflow.
   * Returns the number of workflows modified.
   */
  fail(id: string, all: boolean): number {
    let workflows: Workflow[];
    if (all) {
      workflows = this.repo.listActive("");
    } else {
      if (id === "") {
        throw new Error("id or all is required");
      }
      workflows = [this.repo.load(id)];
    }

    const ts = now();
    let updated = 0;
    for (const w of workflows) {
      for (const step of w.steps) {
        if (step.status === "running" || step.status === "pending") {
          step.status = "failed";
          step.failure_reason = "cancelled";
          step.updated_at = ts;
        }
      }
      this.repo.save(w.id, w.steps, "failed");
      updated++;
    }
    return updated;
  }

  /**
   * cancel cancels an ongoing workflow: pending steps are skipped, running steps
   * fail with reason "stopped". Returns the number of steps changed.
   */
  cancel(id: string): number {
    if (id === "") {
      throw new Error("id is required");
    }
    const w = this.repo.load(id);

    const ts = now();
    let updated = 0;
    for (const step of w.steps) {
      switch (step.status) {
        case "pending":
          step.status = "skipped";
          step.updated_at = ts;
          updated++;
          break;
        case "running":
          step.status = "failed";
          step.failure_reason = "stopped";
          step.updated_at = ts;
          updated++;
          break;
      }
    }
    this.repo.save(id, w.steps, "cancelled");
    return updated;
  }

  /**
   * resetStep resets a step back to pending, clearing its result and failure
   * reason, and re-opens the workflow if it had already closed.
   */
  resetStep(workflowID: string, stepID: string): void {
    const w = this.repo.load(workflowID);

    const ts = now();
    const step = w.steps.find((s) => s.id === stepID);
    if (!step) {
      throw new Error(`step ${stepID} not found in workflow ${workflowID}`);
    }
    step.status = "pending";
    step.result = "";
    step.failure_reason = "";
    step.updated_at = ts;

    let wfStatus = w.status;
    if (wfStatus === "done" || wfStatus === "failed") {
      wfStatus = "active";
    }
    this.repo.save(workflowID, w.steps, wfStatus);
  }
}

// newService returns a Service backed by repo.
export function newService(repo: Repository): Service {
  return new Service(repo);
}

function isTerminal(status: string): boolean {
  return status === "done" || status === "failed" || status === "skipped";
}

// newID generates a random UUID v4 (8-4-4-4-12 lowercase hex, version/variant
// bits set), matching Go's manual fmt.Sprintf("%08x-%04x-%04x-%04x-%012x").
function newID(): string {
  const b = randomBytes(16);
  b[6] = ((b[6] as number) & 0x0f) | 0x40;
  b[8] = ((b[8] as number) & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

// now returns the current UTC time as RFC3339 with no fractional seconds,
// matching Go's time.Now().UTC().Format(time.RFC3339).
function now(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * terminalStatus derives the workflow-level status implied by its steps:
 * "failed" if any step failed, "done" if all terminal and none failed, or the
 * workflow's current status if any step is still pending/running.
 */
function terminalStatus(current: string, steps: Step[]): string {
  let allTerminal = true;
  let anyFailed = false;
  for (const st of steps) {
    if (!isTerminal(st.status)) {
      allTerminal = false;
      break;
    }
    if (st.status === "failed") {
      anyFailed = true;
    }
  }
  if (!allTerminal) {
    return current;
  }
  if (anyFailed) {
    return "failed";
  }
  return "done";
}
