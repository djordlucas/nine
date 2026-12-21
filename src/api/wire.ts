// Ported from internal/api/wire.go — the daemon's list-envelope decoding and
// the mapping from daemon rows to the API's response types.
//
// The daemon answers list queries with a single-key object wrapping the rows —
// `{"goals": [...]}`, `{"workflows": [...]}`, `{"notifications": [...]}` — and
// falls back to a bare `[]` for goals and workflows when it has no store. The
// types below match those payloads exactly so the API layer decodes what the
// daemon actually sends rather than what its own response schema wishes it sent.
//
// Decoding straight into the public response types silently failed on every
// non-empty list: the envelope is an object, the target was an array, and the
// error path returned the raw JSON as a string under `data`. Empty lists
// decoded fine, so the endpoints looked correct until they had something to
// report.
//
// The apigen response types (GoalInfo, WorkflowInfo, WorkflowStep,
// Notification) are hand-written below, inline, because the generated module
// is not ported. Wire field names are the Go json tags verbatim; time.Time
// fields are Date in memory (ISO string on the wire).
import { ptr } from "./handlers_conversations.js"; // TS2307 until handlers_conversations.ts lands

/** wireGoal is one row of the daemon's `list_goals` reply (memory.Goal). */
export interface wireGoal {
  id: string;
  description: string;
  status: string;
  parent_id?: string;
  parent_type?: string;
  schedule?: string;
  subtree?: string[];
  created_at: string;
  updated_at: string;
}

/**
 * wireWorkflow is one row of the daemon's `list_workflows` reply
 * (workflow.Workflow). Steps is the full step list, not a count.
 */
export interface wireWorkflow {
  id: string;
  name: string;
  status: string;
  agent_id: string;
  steps: wireStep[];
  created_at: string;
  updated_at: string;
}

/** wireStep is one step of a workflow (workflow.Step). */
export interface wireStep {
  id: string;
  label: string;
  status: string;
  agent_id?: string;
  result?: string;
  failure_reason?: string;
  depends_on?: string[];
  updated_at: string;
}

/** wireNotification is one row of the daemon's `list_notifications` reply (memory.UserNotification). */
export interface wireNotification {
  id: string;
  agent_id?: string;
  message: string;
  seen: boolean;
  created_at: string;
}

// ---------------------------------------------------------------------------
// Hand-written stand-ins for the generated response types (apigen not ported).
// ---------------------------------------------------------------------------

export interface GoalInfo {
  created_at?: Date;
  description?: string;
  id?: string;
  parent_id?: string;
  parent_type?: string;
  /** How often a recurring goal runs, as a duration (24h) or a cron expression. Absent for a goal worked on until it is done. */
  schedule?: string;
  status?: string;
  subtree?: string[];
  updated_at?: Date;
}

export interface WorkflowInfo {
  agent_id?: string;
  completed_steps?: number;
  created_at?: Date;
  id?: string;
  name?: string;
  /** Status active, done, failed, cancelled */
  status?: string;
  /** StepList The steps in plan order. */
  step_list?: WorkflowStep[];
  steps?: number;
  updated_at?: Date;
}

export interface WorkflowStep {
  /** AgentId The session that ran the step, when one did. */
  agent_id?: string;
  /** DependsOn IDs of the steps this one waits for. */
  depends_on?: string[];
  /** FailureReason Why the step failed, when it did. */
  failure_reason?: string;
  id?: string;
  label?: string;
  /** Result What the step produced, once done. */
  result?: string;
  /** Status pending, running, done, failed, skipped */
  status?: string;
  updated_at?: Date;
}

export interface Notification {
  agent_id?: string;
  created_at?: Date;
  id?: string;
  message?: string;
  seen?: boolean;
}

// ---------------------------------------------------------------------------

/**
 * decodeList unwraps the daemon's single-key list envelope. It also accepts a
 * bare array, which the daemon emits for goals and workflows when it is running
 * without a store.
 */
export function decodeList<T>(raw: string, key: string): [T[] | null, Error | null] {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return [null, null];
  }

  if (trimmed[0] === "[") {
    try {
      return [JSON.parse(trimmed) as T[], null];
    } catch (err) {
      return [null, new Error(`decode ${key} array: ${(err as Error).message}`, { cause: err })];
    }
  }

  let envelope: Record<string, unknown>;
  try {
    envelope = JSON.parse(trimmed) as Record<string, unknown>;
  } catch (err) {
    return [null, new Error(`decode ${key} envelope: ${(err as Error).message}`, { cause: err })];
  }
  if (!(key in envelope)) {
    return [null, new Error(`decode ${key} envelope: no ${JSON.stringify(key)} key`)];
  }
  try {
    return [JSON.parse(JSON.stringify(envelope[key])) as T[], null];
  } catch (err) {
    return [null, new Error(`decode ${key} rows: ${(err as Error).message}`, { cause: err })];
  }
}

/**
 * optionalTime is parseStoredTime for an optional field: an unparseable or
 * absent value is omitted rather than serialised as the zero date, which a
 * client would otherwise read as a real timestamp in year 1.
 */
export function optionalTime(s: string): Date | undefined {
  const t = parseStoredTime(s);
  if (t.getTime() === 0) return undefined;
  return t;
}

/**
 * parseStoredTime reads the fixed-width RFC3339 UTC timestamp every nine store
 * writes (see memory's stored-timestamp invariant). An unparseable value yields
 * the zero time rather than an error: a malformed timestamp on one row should
 * not fail the whole list.
 */
// rfc3339RE is the shape time.Parse(time.RFC3339, …) accepts. JS's Date
// constructor is far laxer (it happily reads "2026-08-04 12:34:56"), and the
// zero-time sentinel below must not let such a value through: a stray
// CURRENT_TIMESTAMP must parse as the zero time the way Go's parser makes it.
const rfc3339RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

export function parseStoredTime(s: string): Date {
  if (!rfc3339RE.test(s)) return new Date(0);
  const t = new Date(s); // RFC3339(Nano) parses as ISO in JS
  if (Number.isNaN(t.getTime())) return new Date(0);
  return new Date(t.getTime()); // .UTC() in Go normalizes the zone; Date keeps the instant
}

/** toGoalInfo maps a daemon goal row to the API representation. */
export function toGoalInfo(g: wireGoal): GoalInfo {
  const out: GoalInfo = {
    id: ptr(g.id),
    description: ptr(g.description),
    status: ptr(g.status),
    created_at: optionalTime(g.created_at),
    updated_at: optionalTime(g.updated_at),
  };
  if (g.parent_id) out.parent_id = ptr(g.parent_id);
  if (g.parent_type) out.parent_type = ptr(g.parent_type);
  if (g.schedule) out.schedule = ptr(g.schedule);
  if (g.subtree && g.subtree.length > 0) out.subtree = ptr(g.subtree);
  return out;
}

/**
 * toWorkflowInfo maps a daemon workflow row to the API representation,
 * summarising the step list as a total and a completed count.
 */
export function toWorkflowInfo(w: wireWorkflow): WorkflowInfo {
  let completed = 0;
  const steps: WorkflowStep[] = [];
  for (const step of w.steps) {
    switch (step.status) {
      case "done":
      case "skipped":
        completed++;
    }
    steps.push(toWorkflowStep(step));
  }

  const out: WorkflowInfo = {
    id: ptr(w.id),
    name: ptr(w.name),
    status: ptr(w.status),
    steps: ptr(w.steps.length),
    completed_steps: ptr(completed),
    step_list: ptr(steps),
    created_at: optionalTime(w.created_at),
    updated_at: optionalTime(w.updated_at),
  };
  if (w.agent_id) out.agent_id = ptr(w.agent_id);
  return out;
}

/** toWorkflowStep maps one stored step to the API representation, leaving out the fields the step has not set. */
export function toWorkflowStep(st: wireStep): WorkflowStep {
  const out: WorkflowStep = {
    id: ptr(st.id),
    label: ptr(st.label),
    status: ptr(st.status),
    updated_at: optionalTime(st.updated_at),
  };
  if (st.agent_id) out.agent_id = ptr(st.agent_id);
  if (st.result) out.result = ptr(st.result);
  if (st.failure_reason) out.failure_reason = ptr(st.failure_reason);
  if (st.depends_on && st.depends_on.length > 0) out.depends_on = ptr(st.depends_on);
  return out;
}

/** toNotification maps a daemon notification row to the API representation. */
export function toNotification(n: wireNotification): Notification {
  const out: Notification = {
    id: ptr(n.id),
    message: ptr(n.message),
    seen: ptr(n.seen),
    created_at: optionalTime(n.created_at),
  };
  if (n.agent_id) out.agent_id = ptr(n.agent_id);
  return out;
}
