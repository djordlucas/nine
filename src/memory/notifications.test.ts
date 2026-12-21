import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import "./notifications.js";

// Port of internal/memory/notifications_test.go.
describe("notifications pending and delivered", () => {
  it("scopes pending to the conversation and drops delivered", async () => {
    const store = await openTestStore();

    store.notificationCreate("n1", "conv1", "task done", false);
    store.notificationCreate("n2", "conv1", "needs approval", true);
    store.notificationCreate("n3", "conv2", "other convo", false);

    const pending = store.notificationListPending("conv1")!;
    expect(pending).toHaveLength(2);
    for (const n of pending) {
      expect(n.conversation_id).toBe("conv1");
    }

    store.notificationMarkDelivered("n1");
    const after = store.notificationListPending("conv1")!;
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe("n2");
    expect(after[0]!.requires_approval).toBe(true);
  });
});
