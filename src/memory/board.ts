// Ported from internal/memory/board.go.
//
// Board tasks (adr/orchestrator-board.md §2.1): the board is the one durable,
// shared work queue in the store. A task is posted by a session, claimed
// atomically by one worker, and finished with a result or a failure. Reads are
// open to every session; writes go through the daemon's role-gated handlers,
// each transition journaled as a task_* event.
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern).
import { ErrNoRows, Store, errorMessage } from "./db.js";
import { newID } from "./workflows.js";
import { patchClass } from "../util/patch.js";

// Board task statuses: queued → running → done / failed; cancelled from queued
// or running.
export const BoardQueued = "queued";
export const BoardRunning = "running";
export const BoardDone = "done";
export const BoardFailed = "failed";
export const BoardCancelled = "cancelled";

// BoardOpenStatuses are the statuses an alike-duplicate check treats as open.
export const BoardOpenStatuses = [BoardQueued, BoardRunning];

// BoardTask is one row of board_tasks.
//
// Wire type: property names are the json tag names.
export interface BoardTask {
  id: string;
  title: string;
  spec?: string;
  posted_by: string;
  claimed_by?: string;
  status: string;
  result?: string;
  // Source is how the task entered the board: "post" (board_post),
  // "run_agent" (a waited delegation), "detached" (run_agent wait:false).
  // Only non-waited sources deliver their result to the poster on finish.
  source: string;
  // Role is the leaf role the claiming worker runs the task under
  // (adr/agents-concept.md A6, Q15): named at post time, immutable at claim.
  // "" means the claiming worker's own process role (Q17).
  role?: string;
  priority: number;
  depth: number;
  created_at: string;
  claimed_at?: string;
  finished_at?: string;
  updated_at: string;
}

// BoardTaskPatch is an operator or poster update (§2.6, §2.1): nil fields are
// left unchanged.
//
// Internal (non-wire) struct, so camelCase; a field left undefined (or null)
// is the Go nil pointer.
export interface BoardTaskPatch {
  title?: string | null;
  spec?: string | null;
  status?: string | null;
  result?: string | null;
  role?: string | null;
  priority?: number | null;
  claimed?: string | null; // clears the claim when set to ""
}

function validBoardStatus(s: string): boolean {
  switch (s) {
    case BoardQueued:
    case BoardRunning:
    case BoardDone:
    case BoardFailed:
    case BoardCancelled:
      return true;
  }
  return false;
}

function scanBoardTask(row: { scan(): unknown[] }): BoardTask {
  const [id, title, spec, postedBy, claimedBy, status, result, source, role, priority, depth, createdAt, claimedAt, finishedAt, updatedAt] =
    row.scan() as [string, string, string, string, string, string, string, string, string, number, number, string, string, string, string];
  return {
    id,
    title,
    spec,
    posted_by: postedBy,
    claimed_by: claimedBy,
    status,
    result,
    source,
    role,
    priority,
    depth,
    created_at: createdAt,
    claimed_at: claimedAt,
    finished_at: finishedAt,
    updated_at: updatedAt,
  };
}

// zeroBoardTask is the Go zero BoardTask value returned alongside ok=false.
function zeroBoardTask(): BoardTask {
  return {
    id: "",
    title: "",
    spec: "",
    posted_by: "",
    claimed_by: "",
    status: "",
    result: "",
    source: "",
    role: "",
    priority: 0,
    depth: 0,
    created_at: "",
    claimed_at: "",
    finished_at: "",
    updated_at: "",
  };
}

const boardTaskCols = `id, title, spec, posted_by, claimed_by, status, result, source, role, priority, depth,
	created_at, claimed_at, finished_at, updated_at`;

// Board task sources.
export const BoardSourcePost = "post";
export const BoardSourceRunAgent = "run_agent";
export const BoardSourceDetached = "detached";

declare module "./db.js" {
  interface Store {
    // BoardTaskCreate appends a queued task.
    boardTaskCreate(title: string, spec: string, postedBy: string, source: string, role: string, priority: number, depth: number): BoardTask;
    // BoardTaskList returns tasks newest-first (by created_at, id), optionally
    // filtered to one status ("" is all). limit <= 0 means no limit.
    boardTaskList(status: string, limit: number, offset: number): BoardTask[] | null;
    // BoardTaskGet returns one task by id.
    boardTaskGet(id: string): [BoardTask, boolean];
    // BoardTaskClaim atomically moves a queued task to running under claimant.
    boardTaskClaim(id: string, claimant: string): [BoardTask, boolean];
    // BoardTaskFinish sets a running task to a terminal state, only for its claimant.
    boardTaskFinish(id: string, claimant: string, status: string, result: string): [BoardTask, boolean];
    // BoardTaskCancel moves a queued or running task to cancelled.
    boardTaskCancel(id: string): [BoardTask, boolean];
    // BoardTaskUpdate applies a patch to a task (operator CRUD, §2.6).
    boardTaskUpdate(id: string, p: BoardTaskPatch): [BoardTask, boolean];
    // BoardTaskDelete removes a row outright (operator delete, §2.6).
    boardTaskDelete(id: string): boolean;
    // BoardTaskCountOpen counts a poster's queued+running tasks.
    boardTaskCountOpen(poster: string): number;
    // BoardTaskFindAlike returns an open task with the same title and spec from
    // the same poster, for the duplicate admission guard (§2.4).
    boardTaskFindAlike(poster: string, title: string, spec: string): [BoardTask, boolean];
    // BoardTaskNextQueued returns the oldest queued task, for a board worker's
    // clock tick (adr/orchestrator-board.md §5 P3: process-backed workers).
    boardTaskNextQueued(): [BoardTask, boolean];
  }
}

// readBack renders the "read back %s: %w" error every mutating board method
// raises when the post-write re-read fails.
function readBack(id: string, err: unknown): Error {
  return new Error(`board task: read back ${id}: ${errorMessage(err)}`);
}

// BoardTaskCreate appends a queued task. The title must be non-empty; depth is
// the poster's lineage depth, recorded so posting chains can end at max_depth.
// role names the leaf role the worker runs under ('' = the worker's own).
patchClass(() => Store, "boardTaskCreate", function (this: Store,
  title: string,
  spec: string,
  postedBy: string,
  source: string,
  role: string,
  priority: number,
  depth: number,
): BoardTask {
  title = title.trim();
  if (title === "") {
    throw new Error("board task: title is required");
  }
  const id = "task_" + newID();
  if (source === "") {
    source = BoardSourcePost;
  }
  this.db.exec(
    `INSERT INTO board_tasks (id, title, spec, posted_by, status, source, role, priority, depth)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    title,
    spec,
    postedBy,
    BoardQueued,
    source,
    role,
    priority,
    depth,
  );
  let t: BoardTask;
  let ok: boolean;
  try {
    [t, ok] = this.boardTaskGet(id);
  } catch (err) {
    throw readBack(id, err);
  }
  if (!ok) throw readBack(id, null);
  return t!;
});

// BoardTaskList returns tasks newest-first (by created_at, id), optionally
// filtered to one status ("" is all). limit <= 0 means no limit.
patchClass(() => Store, "boardTaskList", function (this: Store, status: string, limit: number, offset: number): BoardTask[] | null {
  let q = `SELECT ` + boardTaskCols + ` FROM board_tasks`;
  const args: unknown[] = [];
  if (status !== "") {
    if (!validBoardStatus(status)) {
      // Go: fmt.Errorf("board task: unknown status %q", status)
      throw new Error(`board task: unknown status ${JSON.stringify(status)}`);
    }
    q += ` WHERE status = ?`;
    args.push(status);
  }
  q += ` ORDER BY rowid DESC`;
  if (limit > 0) {
    q += ` LIMIT ? OFFSET ?`;
    args.push(limit, offset);
  }
  const rows = this.db.query(q, ...args);
  let out: BoardTask[] | null = null;
  while (rows.next()) {
    (out ??= []).push(scanBoardTask(rows));
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return out;
});

// BoardTaskGet returns one task by id.
patchClass(() => Store, "boardTaskGet", function (this: Store, id: string): [BoardTask, boolean] {
  let t: BoardTask;
  try {
    t = scanBoardTask(this.db.queryRow(`SELECT ` + boardTaskCols + ` FROM board_tasks WHERE id = ?`, id));
  } catch (e) {
    if (e === ErrNoRows) return [zeroBoardTask(), false];
    throw e;
  }
  return [t, true];
});

// BoardTaskClaim atomically moves a queued task to running under claimant. It
// reports false when the task is missing or already taken — two workers cannot
// claim one task.
patchClass(() => Store, "boardTaskClaim", function (this: Store, id: string, claimant: string): [BoardTask, boolean] {
  const res = this.db.exec(
    `UPDATE board_tasks SET status = ?, claimed_by = ?, claimed_at = strftime('%Y-%m-%dT%H:%M:%f000Z','now'),
			updated_at = strftime('%Y-%m-%dT%H:%M:%f000Z','now')
		 WHERE id = ? AND status = ?`,
    BoardRunning,
    claimant,
    id,
    BoardQueued,
  );
  if (res.rowsAffected() === 0) {
    return [zeroBoardTask(), false];
  }
  let t: BoardTask;
  let ok: boolean;
  try {
    [t, ok] = this.boardTaskGet(id);
  } catch (err) {
    throw readBack(id, err);
  }
  if (!ok) throw readBack(id, null);
  return [t!, true];
});

// BoardTaskFinish sets a running task to a terminal state, only for its
// claimant: done with a result, or failed with a reason.
patchClass(() => Store, "boardTaskFinish", function (this: Store, id: string, claimant: string, status: string, result: string): [BoardTask, boolean] {
  if (status !== BoardDone && status !== BoardFailed) {
    // Go: fmt.Errorf("board task: %q is not a terminal status", status)
    throw new Error(`board task: ${JSON.stringify(status)} is not a terminal status`);
  }
  const res = this.db.exec(
    `UPDATE board_tasks SET status = ?, result = ?, finished_at = strftime('%Y-%m-%dT%H:%M:%f000Z','now'),
			updated_at = strftime('%Y-%m-%dT%H:%M:%f000Z','now')
		 WHERE id = ? AND claimed_by = ? AND status = ?`,
    status,
    result,
    id,
    claimant,
    BoardRunning,
  );
  if (res.rowsAffected() === 0) {
    return [zeroBoardTask(), false];
  }
  let t: BoardTask;
  let ok: boolean;
  try {
    [t, ok] = this.boardTaskGet(id);
  } catch (err) {
    throw readBack(id, err);
  }
  if (!ok) throw readBack(id, null);
  return [t!, true];
});

// BoardTaskCancel moves a queued or running task to cancelled.
patchClass(() => Store, "boardTaskCancel", function (this: Store, id: string): [BoardTask, boolean] {
  const res = this.db.exec(
    `UPDATE board_tasks SET status = ?, finished_at = strftime('%Y-%m-%dT%H:%M:%f000Z','now'),
			updated_at = strftime('%Y-%m-%dT%H:%M:%f000Z','now')
		 WHERE id = ? AND status IN (?, ?)`,
    BoardCancelled,
    id,
    BoardQueued,
    BoardRunning,
  );
  if (res.rowsAffected() === 0) {
    return [zeroBoardTask(), false];
  }
  let t: BoardTask;
  let ok: boolean;
  try {
    [t, ok] = this.boardTaskGet(id);
  } catch (err) {
    throw readBack(id, err);
  }
  if (!ok) throw readBack(id, null);
  return [t!, true];
});

// BoardTaskUpdate applies a patch to a task (operator CRUD, §2.6). It reports
// false when the id is unknown.
patchClass(() => Store, "boardTaskUpdate", function (this: Store, id: string, p: BoardTaskPatch): [BoardTask, boolean] {
  if (p.status != null && !validBoardStatus(p.status)) {
    // Go: fmt.Errorf("board task: unknown status %q", *p.Status)
    throw new Error(`board task: unknown status ${JSON.stringify(p.status)}`);
  }
  const res = this.db.exec(
    `UPDATE board_tasks SET
			title = COALESCE(?, title),
			spec = COALESCE(?, spec),
			status = COALESCE(?, status),
			result = COALESCE(?, result),
			role = COALESCE(?, role),
			claimed_by = CASE WHEN ? THEN '' ELSE claimed_by END,
			priority = COALESCE(?, priority),
			updated_at = strftime('%Y-%m-%dT%H:%M:%f000Z','now')
		 WHERE id = ?`,
    // Go binds the *string fields: nil binds NULL, which COALESCE skips.
    p.title ?? null,
    p.spec ?? null,
    p.status ?? null,
    p.result ?? null,
    p.role ?? null,
    p.claimed != null, // binds 0/1 (see bindArgs)
    p.priority ?? null,
    id,
  );
  if (res.rowsAffected() === 0) {
    return [zeroBoardTask(), false];
  }
  let t: BoardTask;
  let ok: boolean;
  try {
    [t, ok] = this.boardTaskGet(id);
  } catch (err) {
    throw readBack(id, err);
  }
  if (!ok) throw readBack(id, null);
  return [t!, true];
});

// BoardTaskDelete removes a row outright (operator delete, §2.6).
patchClass(() => Store, "boardTaskDelete", function (this: Store, id: string): boolean {
  const res = this.db.exec(`DELETE FROM board_tasks WHERE id = ?`, id);
  return res.rowsAffected() > 0;
});

// BoardTaskCountOpen counts a poster's queued+running tasks, for the
// [board] max_queued admission guard (§2.4).
patchClass(() => Store, "boardTaskCountOpen", function (this: Store, poster: string): number {
  const [n] = this.db
    .queryRow(`SELECT count(*) FROM board_tasks WHERE posted_by = ? AND status IN (?, ?)`, poster, BoardQueued, BoardRunning)
    .scan() as [number];
  return n;
});

// BoardTaskFindAlike returns an open task with the same title and spec from the
// same poster, for the duplicate admission guard (§2.4).
patchClass(() => Store, "boardTaskFindAlike", function (this: Store, poster: string, title: string, spec: string): [BoardTask, boolean] {
  let t: BoardTask;
  try {
    t = scanBoardTask(
      this.db.queryRow(
        `SELECT ` +
          boardTaskCols +
          ` FROM board_tasks
		 WHERE posted_by = ? AND title = ? AND spec = ? AND status IN (?, ?)
		 ORDER BY rowid DESC LIMIT 1`,
        poster,
        title,
        spec,
        BoardQueued,
        BoardRunning,
      ),
    );
  } catch (e) {
    if (e === ErrNoRows) return [zeroBoardTask(), false];
    throw e;
  }
  return [t, true];
});

// BoardTaskNextQueued returns the highest-priority oldest queued task, for a
// board worker's clock tick (adr/orchestrator-board.md §5 P3: process-backed
// workers).
patchClass(() => Store, "boardTaskNextQueued", function (this: Store,): [BoardTask, boolean] {
  let t: BoardTask;
  try {
    t = scanBoardTask(
      this.db.queryRow(
        `SELECT ` + boardTaskCols + ` FROM board_tasks WHERE status = ? ORDER BY priority DESC, rowid ASC LIMIT 1`,
        BoardQueued,
      ),
    );
  } catch (e) {
    if (e === ErrNoRows) return [zeroBoardTask(), false];
    throw e;
  }
  return [t, true];
});
