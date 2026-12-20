// Ported from internal/memory/notifications.go.
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern).
import { Store } from "./db.js";
import { patchClass } from "../util/patch.js";

// Notification is one row from the notifications table.
//
// Wire type: property names are the json tag names.
export interface Notification {
  id: string;
  conversation_id?: string;
  message: string;
  requires_approval: boolean;
  delivered: boolean;
  created_at: string;
}

declare module "./db.js" {
  interface Store {
    // NotificationCreate creates a notification. Silently ignores duplicates.
    notificationCreate(id: string, conversationID: string, message: string, requiresApproval: boolean): void;
    // NotificationListPending returns undelivered notifications for
    // conversationID. Pass "" to return all undelivered notifications.
    notificationListPending(conversationID: string): Notification[] | null;
    // NotificationMarkDelivered marks a notification as delivered.
    notificationMarkDelivered(id: string): void;
  }
}

// NotificationCreate creates a notification. Silently ignores duplicates.
patchClass(() => Store, "notificationCreate", function (this: Store, id: string, conversationID: string, message: string, requiresApproval: boolean): void {
  // sql.NullString: NULL when conversationID is "".
  const convID = conversationID === "" ? null : conversationID;
  const ra = requiresApproval ? 1 : 0;
  this.db.exec(
    `INSERT INTO notifications(id, conversation_id, message, requires_approval)
		 VALUES(?,?,?,?)
		 ON CONFLICT (id) DO NOTHING`,
    id,
    convID,
    message,
    ra,
  );
});

// NotificationListPending returns undelivered notifications for conversationID.
// Pass "" to return all undelivered notifications.
patchClass(() => Store, "notificationListPending", function (this: Store, conversationID: string): Notification[] | null {
  const rows =
    conversationID === ""
      ? this.db.query(
          `SELECT id, conversation_id, message, requires_approval, delivered, created_at
			 FROM notifications WHERE delivered = 0 ORDER BY created_at`,
        )
      : this.db.query(
          `SELECT id, conversation_id, message, requires_approval, delivered, created_at
			 FROM notifications
			 WHERE delivered = 0
			   AND (conversation_id IS NULL OR conversation_id = ?)
			 ORDER BY created_at`,
          conversationID,
        );
  let ns: Notification[] | null = null;
  while (rows.next()) {
    const [id, convID, message, ra, del, createdAt] = rows.scan() as [string, string | null, string, number, number, string];
    const n: Notification = { id, message, requires_approval: ra === 1, delivered: del === 1, created_at: createdAt };
    if (convID !== null) {
      n.conversation_id = convID;
    }
    (ns ??= []).push(n);
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return ns;
});

// NotificationMarkDelivered marks a notification as delivered.
patchClass(() => Store, "notificationMarkDelivered", function (this: Store, id: string): void {
  this.db.exec(`UPDATE notifications SET delivered=1 WHERE id=?`, id);
});
