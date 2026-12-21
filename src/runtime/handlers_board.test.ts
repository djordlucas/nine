import { describe, expect, it } from "vitest";

import type { Request, Response } from "../llm/provider.js";
import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import { providerFunc } from "../llm/provider.js";
import { dial, finalResp, makeFactory, startDaemon } from "./harness.test.js";
import "./index.js";

// Port of internal/runtime/handlers_board_test.go.

// Posting a task to a session's board wakes that session, so an idle
// orchestrator picks the task up instead of leaving it queued forever when no
// boardworker process is running (adr/orchestrator-board.md §2.3, wake
// primary). An operator post has no session to wake and must not.
describe("board post wake", () => {
  it("wakes the idle poster's session", async () => {
    const store = await openTestStore();
    let calls = 0;
    let lastReq: Request | null = null;
    const provider = providerFunc((_signal, req: Request): Promise<Response> => {
      calls++;
      lastReq = req;
      return Promise.resolve(finalResp("dispatched"));
    });
    const [d, sock] = await startDaemon(makeFactory(provider), null, null);
    d.configureMemory(store);
    const c = await dial(sock);

    const id = await c.newConversation();

    // An operator post wakes nobody: the poster is not a session.
    await c.boardCreate("Operator task", "", "", 0, "");
    // A post to the conversation's board wakes it.
    const task = await c.boardCreate("Review the queue", "look at it", "", 0, id);
    expect(task.status).toBe("queued");

    const deadline = Date.now() + 5000;
    while (calls < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(calls).toBeGreaterThan(0);
    expect(lastReq).not.toBeNull();
    const req = lastReq!;
    const found = (req.messages ?? []).some(
      (m) => (m.Text ?? "").includes("queued on your board") && (m.Text ?? "").includes("Review the queue"),
    );
    expect(found, "the wake notice with the task title never reached the model").toBe(true);

    // The task itself is queued and readable on the board.
    const list = await c.boardList("queued");
    expect(list.length).toBe(2);
  });
});
