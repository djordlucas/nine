import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import "./user_notifications.js";

// Port of internal/memory/user_notifications_test.go.
describe("user notifications", () => {
  it("counts, lists, marks seen and ignores duplicates", async () => {
    const store = await openTestStore();

    store.userNotificationCreate("n1", "sec-watch", "CVE-2026-1 affects our deps");
    store.userNotificationCreate("n2", "dep-monitor", "3 dependencies are behind");

    expect(store.userNotificationCountUnseen()).toBe(2);
    const unseen = store.userNotificationList(true)!;
    expect(unseen).toHaveLength(2);
    // Oldest-first ordering and attribution.
    expect(unseen[0]!.id).toBe("n1");
    expect(unseen[0]!.agent_id).toBe("sec-watch");

    store.userNotificationMarkSeen("n1");
    expect(store.userNotificationCountUnseen()).toBe(1);
    // Seen entries stay in the full list.
    expect(store.userNotificationList(false)).toHaveLength(2);

    // Duplicate id is ignored, not an error.
    store.userNotificationCreate("n1", "x", "dup");
    expect(store.userNotificationCountUnseen()).toBe(1);
  });
});
