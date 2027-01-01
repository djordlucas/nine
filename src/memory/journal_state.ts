// Ported from internal/memory/journal_state.go.
//
// State-change events (spec/contracts/event-journal.md R-EVT.6).
//
// The journal began as a record of what sessions execute. Approvals, questions,
// notifications, goals and workflows change state outside any turn, so they
// never reached it, and a client following the journal could not see an
// approval arrive. The store journals them itself, beside the write that makes
// the change: every path that changes one goes through these methods — the
// daemon, a tool in a turn, the CLI — so none is missed.
//
// They are written with turn 0, like a process's transitions: they belong to
// no turn. A change with no session behind it is attributed to DaemonAgentID.
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern).
import { Store } from "./db.js";
import { log } from "../util/logger.js";
import "./events.js"; // installs sessionEventsAppend, called by journalState
import { patchClass } from "../util/patch.js";

// DaemonAgentID is the agent_id of a state-change event no session made: an
// operator's decision, a notification from the daemon itself.
export const DaemonAgentID = "daemon";

// The state-change event types.
export const EvHumanInputRequested = "human_input_requested";
export const EvHumanInputAnswered = "human_input_answered";
export const EvHumanInputTimedOut = "human_input_timed_out";
export const EvCapabilityRequested = "capability_requested";
export const EvCapabilityDecided = "capability_decided";
export const EvCapabilityRevoked = "capability_revoked";
export const EvNotification = "notification";
export const EvGoalCreated = "goal_created";
export const EvGoalStatus = "goal_status";
export const EvGoalDeleted = "goal_deleted";
export const EvGoalUpdated = "goal_updated";
export const EvWorkflowCreated = "workflow_created";
export const EvWorkflowStep = "workflow_step";
export const EvWorkflowFailed = "workflow_failed";
export const EvWorkflowCancelled = "workflow_cancelled";

// stateSpanID marks a state-change event's span: it has no turn tree to sit in.
const stateSpanID = "state";

// journalHook is called after every successful journal write. The daemon sets
// it to wake whoever follows the journal; null means no one does.
export type journalHook = () => void;

declare module "./db.js" {
  interface Store {
    // OnJournal sets the function called after each journal write, from the
    // writing goroutine. It must not block. Passing null removes it.
    onJournal(f: journalHook | null): void;
    journalWritten(): void;
    // journalState appends one state-change event.
    journalState(agentID: string, typ: string, payload: unknown): void;
    // SessionEventsBounds returns the oldest seq still in the journal and the
    // highest seq ever assigned.
    sessionEventsBounds(): [number, number];
  }
}

// OnJournal sets the function called after each journal write, from the
// writing goroutine. It must not block. Passing null removes it.
patchClass(() => Store, "onJournal", function (this: Store, f: journalHook | null): void {
  this.journalHook = f ?? null;
});

patchClass(() => Store, "journalWritten", function (this: Store,): void {
  const f = this.journalHook;
  if (f) f();
});

// journalState appends one state-change event. It never fails the change it
// records: the change has already happened, and a missing journal row is a
// monitoring gap, as for the session sink.
patchClass(() => Store, "journalState", function (this: Store, agentID: string, typ: string, payload: unknown): void {
  if (agentID === "") agentID = DaemonAgentID;
  let raw: string | undefined;
  try {
    raw = JSON.stringify(payload);
  } catch {
    raw = "{}";
  }
  if (raw === undefined) raw = "null"; // Go: json.Marshal(nil) is "null"
  try {
    this.sessionEventsAppend([{ agent_id: agentID, span_id: stateSpanID, type: typ, payload: raw }]);
  } catch (err) {
    log.warn("journal state change", "type", typ, "agent_id", agentID, "err", err instanceof Error ? err.message : String(err));
  }
});

// SessionEventsBounds returns the oldest seq still in the journal and the
// highest seq ever assigned. latest is the AUTOINCREMENT high-water mark, not
// max(seq): a scrub can delete the newest row, and a follower's cursor must
// still compare against the seq the next event will exceed. Both are 0 for a
// journal that has never been written.
patchClass(() => Store, "sessionEventsBounds", function (this: Store,): [number, number] {
  const [oldest, latest] = this.db
    .queryRow(
      `SELECT COALESCE((SELECT min(seq) FROM session_events), 0),
		        COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'session_events'), 0)`,
    )
    .scan() as [number, number];
  return [oldest, latest];
});
