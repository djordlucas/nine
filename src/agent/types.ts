// Port of internal/agent/types.go.
//
// context.Context maps to `AbortSignal | undefined` (undefined plays
// context.Background()); Go error returns map to thrown Errors, so the
// spawn functions resolve with their result and reject on error.

/** SubAgentSpawnFn spawns a sub-agent for the given task and returns its result. */
export type SubAgentSpawnFn = (signal: AbortSignal | undefined, task: string, extraCtx: string) => Promise<string>;

/**
 * GoalSessionSpawnFn spawns a background "pursue" session for a newly-created
 * top-level goal (see docs/goal-sessions.md). spawned reports whether a
 * session was actually started; it is false (with no error) if the daemon is
 * at its concurrent goal-session limit — the goal itself is still recorded
 * either way. cadence, when set, makes the goal recurring (cron.parseCadence).
 */
export type GoalSessionSpawnFn = (
  signal: AbortSignal | undefined,
  goalID: string,
  cadence: string,
) => Promise<boolean>;

/**
 * SubAgentTask is one task entry passed to RegisterRunAgents. Role optionally
 * names the worker role for the sub-agent; empty resolves to the default leaf
 * role (spec/contracts/roles.md R-ROLE.8).
 */
export interface SubAgentTask {
  task: string;
  context: string;
  role: string;
}

/** SubAgentResult is the result of one sub-agent execution. */
export interface SubAgentResult {
  task: string;
  result: string;
  err: Error | null;
}
