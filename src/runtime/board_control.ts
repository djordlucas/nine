// Port of internal/runtime/board_control.go.

import { log } from "./log.js";
import type { BoardControl } from "../agent/register_board.js";
import type { Store } from "../memory/db.js";
import { type BoardTask, BoardSourcePost, BoardSourceRunAgent, BoardDone, BoardFailed } from "../memory/board.js";
import { journalTransition, clipDetail } from "./standing_observe.js";
import { pipeLabel, StandingRunner } from "./standing_tools.js";
import type { RoleRegistry } from "./roles.js";
import type { Daemon } from "./daemon.js";
import { patchClass } from "../util/patch.js";

// Board journal event types (adr/orchestrator-board.md §2.1): every transition
// on the board is written to session_events, so the event stream, `nine trace`
// and the web UI see it live.
export const EvTaskPosted = "task_posted";
export const EvTaskClaimed = "task_claimed";
export const EvTaskDone = "task_done";
export const EvTaskFailed = "task_failed";
export const EvTaskCancelled = "task_cancelled";
export const EvTaskUpdated = "task_updated";
export const EvTaskDeleted = "task_deleted";

// boardStoreResolver resolves the board one session interacts with: the board
// of the agent the session runs from (adr/agent-db-consolidation.md §6). A
// board and its tasks live in the owning agent's database, and only that
// agent's sessions and sub-agents see them — there is no daemon-wide board.
export type boardStoreResolver = (sessionID: string) => Store | null;

// boardControl is the daemon's implementation of agent.BoardControl: the store
// owns the rows and the atomic transitions; this type owns admission (the §2.4
// guards), the journal events, and result delivery to the poster. Wired by
// Assemble, granted per role by the builder's filterByRole. The board store is
// either one store (tests, single-store layouts) or a resolver over the
// per-agent layout; journaling follows it — a transition journals into the
// acting agent's own database, where its board events belong (§6a) — with the
// wired journal store (the registry; the single store otherwise) as the
// fallback.
export class boardControl implements BoardControl {
  store: Store | boardStoreResolver | null;
  journal: Store | null = null;
  maxDepth = 0; // [processes] max_depth, defaulted
  maxQueued = 0; // [board] max_queued, defaulted
  // roles validates a task-named role (adr/agents-concept.md A6, Q16/Q18):
  // it must exist and be a leaf, same as a delegation target. Null in tests
  // that never name a role.
  roles: RoleRegistry | null;
  // wake delivers a finished task's result to its poster as a restricted
  // condition turn (daemon.WakeAgent); feed posts to the human feed when the
  // poster is gone. Null disables delivery (tests).
  wake: ((agentID: string, text: string, depth: number) => boolean) | null = null;
  feed: ((text: string) => void) | null = null;

  constructor(
    store: Store | boardStoreResolver | null = null,
    maxDepth = 0,
    maxQueued = 0,
    roles: RoleRegistry | null = null,
    wake: ((agentID: string, text: string, depth: number) => boolean) | null = null,
    feed: ((text: string) => void) | null = null,
    journal: Store | null = null,
  ) {
    this.store = store;
    this.maxDepth = maxDepth;
    this.maxQueued = maxQueued;
    this.roles = roles;
    this.wake = wake;
    this.feed = feed;
    this.journal = journal;
  }

  // resolveBoard returns the board store for one session: the database of the
  // agent it runs from, when a resolver is wired; the single store otherwise.
  resolveBoard(sessionID: string): Store | null {
    if (typeof this.store === "function") {
      return (this.store as boardStoreResolver)(sessionID);
    }
    return this.store;
  }

  // journalFor returns the store board transitions journal to: the board store
  // the session resolves to — the acting agent's own database, where its board
  // events belong (§6a) — with the wired journal (the registry, or the single
  // store of a non-per-agent layout) as the fallback.
  private journalFor(sessionID: string): Store | null {
    return this.resolveBoard(sessionID) ?? this.journal;
  }

  // depthLimit mirrors the runner's bound for the posting guard.
  depthLimit(): number {
    if (this.maxDepth > 0) return this.maxDepth;
    return 2; // config.DefaultMaxDepth
  }

  // post admits a task or refuses with the reason (§2.4): depth, queue bound,
  // duplicate, and — when the poster names a role — role admission
  // (adr/agents-concept.md A6, Q15–Q18): the role must exist in the registry and
  // be a leaf, exactly as a delegation target; the depth and queue guards are
  // the same ones delegation posts under. Conversations post at depth 0; a
  // process poster's depth is recorded on its process row (phase 3).
  post(agentID: string, title: string, spec: string, role: string, priority: number): BoardTask {
    const st = this.resolveBoard(agentID);
    if (st == null) throw new Error("board is not enabled here");
    if (this.depthLimit() <= 0) {
      throw new Error("board_post: posting is disabled (max_depth 0)");
    }
    role = role.trim();
    if (role !== "") {
      const err = this.validateTaskRole(role);
      if (err != null) throw err;
    }
    // A duplicate is not a new task: the alike check runs before the queue cap.
    const [dup, dupOk] = st.boardTaskFindAlike(agentID, title, spec);
    if (dupOk) {
      throw new Error(`board_post: ${title} is already open as ${dup.id} — read its result with board_get instead of posting it again`);
    }
    const n = st.boardTaskCountOpen(agentID);
    if (n >= this.maxQueued) {
      throw new Error(`board_post: ${n} open tasks is at your max_queued ${this.maxQueued}; finish or cancel some first`);
    }
    const t = st.boardTaskCreate(title, spec, agentID, BoardSourcePost, role, priority, 0);
    journalTransition(this.journalFor(agentID), agentID, EvTaskPosted, {
      id: t.id,
      title: t.title,
      spec: clipDetail(t.spec ?? "", 2000),
      status: t.status,
      role: t.role,
    });
    return t;
  }

  // validateTaskRole enforces the task-named role's admission (Q16/Q18): the
  // name must resolve to a registry role and that role must be a leaf — workers
  // are sub-agent sessions, and non-leaf roles cannot be workers.
  validateTaskRole(role: string): Error | null {
    if (this.roles == null) return null;
    if (!this.roles.leafRoles().includes(role)) {
      return new Error(`board_post: role ${JSON.stringify(role)} is unknown or not a leaf role — role_list shows the delegatable leaves`);
    }
    return null;
  }

  // list reads the board; reads are open to every session (§2.1).
  list(agentID: string, status: string, limit: number, offset: number): BoardTask[] | null {
    const st = this.resolveBoard(agentID);
    if (st == null) throw new Error("board is not enabled here");
    if (limit <= 0 || limit > 200) limit = 200;
    return st.boardTaskList(status, limit, offset);
  }

  // get reads one task.
  get(agentID: string, id: string): BoardTask {
    const st = this.resolveBoard(agentID);
    if (st == null) throw new Error("board is not enabled here");
    const [t, ok] = st.boardTaskGet(id);
    if (!ok) {
      throw new Error(`board task ${JSON.stringify(id)} not found (board_list shows the ids)`);
    }
    return t;
  }

  // claim takes a queued task atomically and journals it.
  claim(agentID: string, id: string): BoardTask {
    const st = this.resolveBoard(agentID);
    if (st == null) throw new Error("board is not enabled here");
    const [t, ok] = st.boardTaskClaim(id, agentID);
    if (!ok) {
      throw new Error(`board_claim: ${id} is not queued (another worker may have taken it)`);
    }
    journalTransition(this.journalFor(agentID), agentID, EvTaskClaimed, { id: t.id, title: t.title });
    return t;
  }

  // complete finishes a running task with a result; only the claimant.
  complete(agentID: string, id: string, result: string): BoardTask {
    return this.finish(agentID, id, BoardDone, result, EvTaskDone);
  }

  // fail finishes a running task with a reason; only the claimant.
  fail(agentID: string, id: string, reason: string): BoardTask {
    return this.finish(agentID, id, BoardFailed, reason, EvTaskFailed);
  }

  finish(agentID: string, id: string, status: string, text: string, evType: string): BoardTask {
    const st = this.resolveBoard(agentID);
    if (st == null) throw new Error("board is not enabled here");
    const [t, ok] = st.boardTaskFinish(id, agentID, status, text);
    if (!ok) {
      throw new Error(`board task ${id} is not running under you — claim it first, or it is already finished`);
    }
    journalTransition(this.journalFor(agentID), agentID, evType, { id: t.id, title: t.title, result: clipDetail(text, 2000) });
    // Result delivery (§2.3): a posted or detached task's result goes to its
    // poster as a restricted condition turn, framed as data (the pipe label);
    // a waited run_agent's result is the tool's return value already, so it is
    // not delivered again. A poster that is gone gets the human feed.
    if (t.source !== BoardSourceRunAgent && t.posted_by !== "" && t.posted_by !== agentID) {
      const labeled = pipeLabel(agentID, clipDetail(text, 2000));
      if (this.wake != null && this.wake(t.posted_by, labeled, t.depth + 1)) {
        return t;
      }
      if (this.feed != null) {
        this.feed(`[Board task ${t.id} finished by ${agentID}, poster ${t.posted_by} not running] ${clipDetail(text, 500)}`);
      }
    }
    return t;
  }

  // recordRun records a delegation's run on the board (adr §2.3: waited and
  // posted work share one record). It creates the task queued under the parent
  // and returns it; the child claims it and finishes it. source is
  // "run_agent" for a waited call, "detached" for run_agent wait:false.
  recordRun(parentID: string, title: string, spec: string, source: string): BoardTask {
    const st = this.resolveBoard(parentID);
    if (st == null) throw new Error("board is not enabled here");
    const t = st.boardTaskCreate(title, spec, parentID, source, "", 0, 0);
    journalTransition(this.journalFor(parentID), parentID, EvTaskPosted, {
      id: t.id,
      title: t.title,
      source,
      status: t.status,
    });
    return t;
  }

  // cancel moves a task to cancelled; the poster (or, in phase 3, the operator)
  // may cancel.
  cancel(agentID: string, id: string): BoardTask {
    const st = this.resolveBoard(agentID);
    if (st == null) throw new Error("board is not enabled here");
    const [t, ok] = st.boardTaskGet(id);
    if (!ok) {
      throw new Error(`board task ${JSON.stringify(id)} not found (board_list shows the ids)`);
    }
    if (t.posted_by !== agentID) {
      throw new Error(`board_cancel: ${id} was posted by ${t.posted_by}; only the poster can cancel it`);
    }
    const [ct, ctOk] = st.boardTaskCancel(id);
    if (!ctOk) {
      throw new Error(`board_cancel: ${id} is already in a terminal state (${t.status})`);
    }
    journalTransition(this.journalFor(agentID), agentID, EvTaskCancelled, { id: ct.id, title: ct.title });
    return ct;
  }
}

// sessionControl adapts the daemon's StopSession to agent.SessionControl. The
// daemon is assigned after construction (assembly: new sessionControl();
// sc.daemon = daemon).
export class sessionControl {
  daemon: Daemon;

  constructor(daemon?: Daemon) {
    this.daemon = daemon as Daemon; // assembly may also assign sc.daemon after construction
  }

  stop(_callerID: string, id: string): void {
    // stopSession is ported with handlers.go (a sibling file); reach it through
    // a structural type so this file compiles before that file lands.
    const d = this.daemon as unknown as { stopSession(id: string): unknown };
    d.stopSession(id);
  }
}

declare module "./standing_tools.js" {
  interface StandingRunner {
    // finishBoardTask closes the task a boardworker process claimed for its
    // turn: done with the reply, failed with the error. Delivery to the poster
    // rides boardControl.finish (§2.3).
    finishBoardTask(sessionID: string, taskID: string, reply: string, turnErr: Error | null): void;
  }
}

patchClass(() => StandingRunner, "finishBoardTask", function (this: StandingRunner,
  sessionID: string,
  taskID: string,
  reply: string,
  turnErr: Error | null,
): void {
  if (this == null || this.board == null || taskID === "") return;
  if (turnErr != null) {
    try {
      this.board.fail(sessionID, taskID, turnErr.message);
    } catch (err) {
      log.warn("board: fail worker task", "task", taskID, "err", err);
    }
    return;
  }
  try {
    this.board.complete(sessionID, taskID, reply);
  } catch (err) {
    log.warn("board: complete worker task", "task", taskID, "err", err);
  }
});
