// Ported from internal/memory/user_notifications.go.
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern).
import { Store } from "./db.js";
import { EvNotification } from "./journal_state.js";
import { patchClass } from "../util/patch.js";

// UserNotification is one row from the user_notifications table — a
// human-facing message posted by a background agent that has no interactive
// conversation (adr/predefined-agents-design.md §5 piece 2). Distinct from the
// per-session `notifications` table, which feeds an agent's own next turn.
//
// Wire type: property names are the json tag names.
export interface UserNotification {
  id: string;
  agent_id?: string;
  message: string;
  seen: boolean;
  created_at: string;
}

declare module "./db.js" {
  interface Store {
    // UserNotificationCreate posts a message to the human-facing feed,
    // attributed to agentID. Silently ignores duplicate ids.
    userNotificationCreate(id: string, agentID: string, message: string): void;
    // UserNotificationList returns feed entries oldest-first. When unseenOnly is
    // true only entries not yet marked seen are returned.
    userNotificationList(unseenOnly: boolean): UserNotification[] | null;
    // UserNotificationMarkSeen marks a single feed entry as seen.
    userNotificationMarkSeen(id: string): void;
    // UserNotificationCountUnseen returns how many feed entries are not yet seen.
    userNotificationCountUnseen(): number;
  }
}

// UserNotificationCreate posts a message to the human-facing feed, attributed
// to agentID. Silently ignores duplicate ids.
patchClass(() => Store, "userNotificationCreate", function (this: Store, id: string, agentID: string, message: string): void {
  const res = this.db.exec(
    `INSERT INTO user_notifications(id, agent_id, message)
		 VALUES(?,?,?)
		 ON CONFLICT (id) DO NOTHING`,
    id,
    agentID,
    message,
  );
  if (res.rowsAffected() > 0) {
    this.journalState(agentID, EvNotification, { id, message });
  }
});

// UserNotificationList returns feed entries oldest-first. When unseenOnly is
// true only entries not yet marked seen are returned.
patchClass(() => Store, "userNotificationList", function (this: Store, unseenOnly: boolean): UserNotification[] | null {
  let query = `SELECT id, agent_id, message, seen, created_at
	          FROM user_notifications`;
  if (unseenOnly) {
    query += ` WHERE seen = 0`;
  }
  query += ` ORDER BY created_at, id`;

  const rows = this.db.query(query);
  let ns: UserNotification[] | null = null;
  while (rows.next()) {
    const [id, agentID, message, seen, createdAt] = rows.scan() as [string, string, string, number, string];
    (ns ??= []).push({ id, agent_id: agentID, message, seen: seen === 1, created_at: createdAt });
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return ns;
});

// UserNotificationMarkSeen marks a single feed entry as seen.
patchClass(() => Store, "userNotificationMarkSeen", function (this: Store, id: string): void {
  this.db.exec(`UPDATE user_notifications SET seen=1 WHERE id=?`, id);
});

// UserNotificationCountUnseen returns how many feed entries are not yet seen —
// the number a status badge would surface.
patchClass(() => Store, "userNotificationCountUnseen", function (this: Store,): number {
  const [n] = this.db.queryRow(`SELECT COUNT(*) FROM user_notifications WHERE seen = 0`).scan() as [number];
  return n;
});
