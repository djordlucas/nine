// Ported from internal/memory/goals.go.
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern).
import { ErrNoRows, Store, errorMessage } from "./db.js";
import { nowText } from "./time.js";
import { EvGoalCreated, EvGoalDeleted, EvGoalStatus } from "./journal_state.js";
import { patchClass } from "../util/patch.js";

// PursueDefaultIntervalSecs is how often a goal session with no cadence of its
// own wakes: every five minutes (docs/goal-sessions.md).
export const PursueDefaultIntervalSecs = 300;

// goalColumns are a goal's columns and the schedule its pursue process was
// given, read with goalFrom.
const goalColumns = `g.id, g.description, g.status, g.parent_id, g.parent_type, g.created_at, g.updated_at,
	coalesce(json_extract(p.args, '$.schedule'), '')`;

// goalFrom joins each goal to its pursue process, whose id is "goal:" and the
// goal's.
const goalFrom = `FROM goals g LEFT JOIN processes p ON p.id = 'goal:' || g.id`;

// Goal is one row from the goals table.
//
// Wire type: property names are the json tag names.
export interface Goal {
  id: string;
  description: string;
  status: string;
  parent_id?: string;
  parent_type?: string;

  // Subtree is the goal's child goal ids, derived from their parent_id at read
  // time. It is not stored: the edge lives on the child, and a second copy on
  // the parent was a denormalized index the model was asked to maintain by
  // hand — wrong at some rate, and unverifiable
  // (adr/concept-consolidation.md C6). The JSON key is unchanged so the
  // model-facing shape of goal_get is what it always was.
  subtree: string[] | null;
  // Schedule is how often the goal recurs: a cron expression or an interval
  // such as "24h", as it was given when the goal was created and recorded in
  // its pursue process's args. Empty for a goal worked on until it is done,
  // whatever its process's wake cadence.
  schedule?: string;
  created_at: string;
  updated_at: string;
}

function scanGoal(row: { scan(): unknown[] }): Goal {
  const [id, description, status, parentID, parentType, createdAt, updatedAt, schedule] = row.scan() as [
    string,
    string,
    string,
    string | null,
    string | null,
    string,
    string,
    string,
  ];
  // sql.NullString: "" when the column is NULL (the omitempty fields stay
  // unset on the wire).
  const g: Goal = { id, description, status, subtree: null, schedule, created_at: createdAt, updated_at: updatedAt };
  if (parentID !== null) g.parent_id = parentID;
  if (parentType !== null) g.parent_type = parentType;
  return g;
}

declare module "./db.js" {
  interface Store {
    // GoalCreate creates a new goal. Silently ignores duplicates.
    goalCreate(id: string, description: string, parentID: string, parentType: string): void;
    // GoalGet returns a goal by id. Returns null if not found.
    goalGet(id: string): Goal | null;
    // GoalList returns all goals ordered by creation time (null when none, as a
    // Go nil slice).
    goalList(): Goal[] | null;
    // GoalUpdateStatus updates the status of a goal.
    goalUpdateStatus(id: string, status: string): void;
    // GoalUpdateDescription updates the description of a goal.
    goalUpdateDescription(id: string, description: string): void;
    // GoalListChildren returns the ids of goals whose parent is id, oldest first
    // (null when none).
    goalListChildren(id: string): string[] | null;
    // GoalDelete removes a goal and every goal beneath it, returning the ids
    // removed, the goal itself first (null when the id is missing).
    goalDelete(id: string): string[] | null;
  }
}

// GoalCreate creates a new goal. Silently ignores duplicates.
patchClass(() => Store, "goalCreate", function (this: Store, id: string, description: string, parentID: string, parentType: string): void {
  const res = this.db.exec(
    `INSERT INTO goals(id, description, parent_id, parent_type)
		 VALUES(?,?,nullif(?,?),nullif(?,?))
		 ON CONFLICT (id) DO NOTHING`,
    id,
    description,
    parentID,
    "",
    parentType,
    "",
  );
  if (res.rowsAffected() > 0) {
    this.journalState(id, EvGoalCreated, { id, description, parent_id: parentID });
  }
});

// GoalGet returns a goal by id. Returns null if not found.
patchClass(() => Store, "goalGet", function (this: Store, id: string): Goal | null {
  let g: Goal;
  try {
    g = scanGoal(this.db.queryRow(`SELECT ` + goalColumns + ` ` + goalFrom + ` WHERE g.id = ?`, id));
  } catch (e) {
    if (e === ErrNoRows) return null;
    throw e;
  }
  // Derived, not stored — see Goal.subtree. Only GoalGet fills it: it is the
  // read a model uses to inspect one goal, and doing it per row in GoalList
  // would be a query per goal for a field that listing does not show.
  try {
    g.subtree = this.goalListChildren(id);
  } catch (err) {
    throw new Error(`list children of ${id}: ${errorMessage(err)}`);
  }
  return g;
});

// GoalList returns all goals ordered by creation time.
patchClass(() => Store, "goalList", function (this: Store,): Goal[] | null {
  const rows = this.db.query(`SELECT ` + goalColumns + ` ` + goalFrom + ` ORDER BY g.created_at`);
  let goals: Goal[] | null = null;
  while (rows.next()) {
    (goals ??= []).push(scanGoal(rows));
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return goals;
});

// GoalUpdateStatus updates the status of a goal.
patchClass(() => Store, "goalUpdateStatus", function (this: Store, id: string, status: string): void {
  const res = this.db.exec(`UPDATE goals SET status=?, updated_at=? WHERE id=?`, status, nowText(), id);
  if (res.rowsAffected() > 0) {
    this.journalState(id, EvGoalStatus, { id, status });
  }
});

// GoalUpdateDescription updates the description of a goal. Used by standing-agent
// reconciliation to keep a config-owned goal's definition in sync with nine.toml
// (adr/predefined-agents-design.md §4).
patchClass(() => Store, "goalUpdateDescription", function (this: Store, id: string, description: string): void {
  this.db.exec(`UPDATE goals SET description=?, updated_at=? WHERE id=?`, description, nowText(), id);
});

// GoalListChildren returns the ids of goals whose parent is id, oldest first.
//
// This replaces the stored `subtree` column: parent_id is the authoritative
// edge, written by goal_create, so the children can simply be asked for. The
// column it replaces was a free-text copy of the same relation that nothing read
// and the model was told to keep up to date by hand.
patchClass(() => Store, "goalListChildren", function (this: Store, id: string): string[] | null {
  const rows = this.db.query(`SELECT id FROM goals WHERE parent_id = ? ORDER BY created_at ASC, id ASC`, id);
  let out: string[] | null = null;
  while (rows.next()) {
    const [childID] = rows.scan() as [string];
    (out ??= []).push(childID);
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return out;
});

// GoalDelete removes a goal and every goal beneath it, returning the ids
// removed, the goal itself first. A missing id removes nothing and returns an
// empty list rather than an error, so the caller decides whether that is a 404.
//
// Sub-goals go with their parent because nothing else would reach them: a
// sub-goal has no session of its own and is worked on by the session pursuing
// its top-level ancestor (docs/goal-sessions.md), so once that ancestor is gone
// the subtree is orphaned rows. The walk and the delete share one transaction,
// so a goal created under the subtree mid-delete is either seen or not parented
// to anything deleted.
patchClass(() => Store, "goalDelete", function (this: Store, id: string): string[] | null {
  const tx = this.db.beginWrite();
  try {
    const rows = tx.query(
      `WITH RECURSIVE tree(id, depth) AS (
		   SELECT id, 0 FROM goals WHERE id = ?
		   UNION
		   SELECT g.id, t.depth + 1 FROM goals g JOIN tree t ON g.parent_id = t.id
		 )
		 SELECT id FROM tree ORDER BY depth, id`,
      id,
    );
    let ids: string[] | null = null;
    while (rows.next()) {
      const [gid] = rows.scan() as [string];
      (ids ??= []).push(gid);
    }
    const err = rows.err();
    rows.close();
    if (err) throw err;
    for (const gid of ids ?? []) {
      tx.exec(`DELETE FROM goals WHERE id = ?`, gid);
    }
    tx.commit();
    if (ids !== null && ids.length > 0) {
      this.journalState(id, EvGoalDeleted, { id, ids });
    }
    return ids;
  } finally {
    tx.rollback(); // no-op once commit succeeded (Go's deferred tx.Rollback())
  }
});
