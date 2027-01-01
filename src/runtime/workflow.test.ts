import { describe, expect, it } from "vitest";

import type { queryBackend } from "./daemon.js";
import type { Agent as MemoryAgent, AgentPatch, AgentVersion } from "../memory/agents.js";
import type { BoardTask, BoardTaskPatch } from "../memory/board.js";
import type { SessionEvent } from "../memory/events.js";
import type { Goal } from "../memory/goals.js";
import type { HumanRequest } from "../memory/hitl.js";
import type { Job } from "../memory/jobs.js";
import type { SessionDeleteCounts, SessionSummary } from "../memory/sessions.js";
import type { Skill } from "../memory/skills.js";
import type { UserNotification } from "../memory/user_notifications.js";
import type { Workflow } from "../workflow/workflow.js";
import { dial, makeFactory, startDaemon, finalResp } from "./harness.test.js";
import { providerFunc } from "../llm/provider.js";
import "./index.js";

// Port of internal/runtime/workflow_test.go.

// mockStore implements queryBackend for testing. Each workflow method
// delegates to an optional function field; the rest are inert stubs, exactly
// the shape of the Go mock.
class mockStore implements queryBackend {
  workflowListFn?: (id: string) => Workflow[];
  workflowCancelFn?: (id: string) => number;
  workflowFailFn?: (id: string, all: boolean) => number;

  goalList(): Goal[] | null {
    return null;
  }
  goalGet(_id: string): Goal | null {
    return null;
  }
  goalCreate(): void {}
  goalDelete(_id: string): string[] | null {
    return null;
  }
  goalUpdateStatus(): void {}
  goalUpdateDescription(): void {}
  journalState(): void {}
  skillList(): Skill[] {
    return [];
  }
  skillGet(_name: string): [Skill, boolean] {
    return [{ name: "", description: "", tags: null, source: "" }, false];
  }
  skillUpsert(_sk: Skill): void {}
  skillDelete(_name: string): void {}
  backupTo(_path: string): Promise<string> {
    return Promise.resolve("");
  }
  workflowList(id: string): Workflow[] {
    return this.workflowListFn ? this.workflowListFn(id) : [];
  }
  workflowCancel(id: string): number {
    return this.workflowCancelFn ? this.workflowCancelFn(id) : 0;
  }
  workflowFail(id: string, all: boolean): number {
    return this.workflowFailFn ? this.workflowFailFn(id, all) : 0;
  }
  userNotificationList(_unseenOnly: boolean): UserNotification[] | null {
    return null;
  }
  userNotificationMarkSeen(_id: string): void {}
  sessionEventsByAgent(_agentID: string): SessionEvent[] | null {
    return null;
  }
  sessionList(): SessionSummary[] | null {
    return null;
  }
  sessionGet(_id: string): [SessionSummary | null, boolean] {
    return [null, false];
  }
  sessionsReapable(_maxAgeMs: number): SessionSummary[] | null {
    return null;
  }
  sessionDelete(_id: string): SessionDeleteCounts {
    return {} as SessionDeleteCounts;
  }
  jobsRunning(): Job[] | null {
    return null;
  }
  sessionEventsAfter(_afterSeq: number, _limit: number): SessionEvent[] | null {
    return null;
  }
  sessionEventsBounds(): [oldest: number, latest: number] {
    return [0, 0];
  }
  humanRequestListPending(): HumanRequest[] {
    return [];
  }
  eventCursorGet(_subscriberID: string): number {
    return 0;
  }
  eventCursorSet(_subscriberID: string, _seq: number): void {}
  queueMessage(_agentID: string, _message: string): Promise<void> {
    return Promise.resolve();
  }
  boardTaskCreate(): BoardTask {
    return {} as BoardTask;
  }
  boardTaskList(_status: string, _limit: number, _offset: number): BoardTask[] | null {
    return null;
  }
  boardTaskGet(_id: string): [BoardTask, boolean] {
    return [{} as BoardTask, false];
  }
  boardTaskUpdate(_id: string, _p: BoardTaskPatch): [BoardTask, boolean] {
    return [{} as BoardTask, false];
  }
  boardTaskDelete(_id: string): boolean {
    return false;
  }
  unconsumedMessagesCount(_agentID: string): number {
    return 0;
  }
  drainQueuedMessage(_agentID: string): Promise<string> {
    return Promise.resolve("");
  }
  agentList(): MemoryAgent[] | null {
    return null;
  }
  agentGet(_id: string): [MemoryAgent | null, boolean] {
    return [null, false];
  }
  agentCreate(): MemoryAgent {
    return {} as MemoryAgent;
  }
  agentCreateWithStatus(): MemoryAgent {
    return {} as MemoryAgent;
  }
  agentUpdate(_id: string, _p: AgentPatch): [MemoryAgent | null, boolean] {
    return [null, false];
  }
  agentDelete(_id: string): boolean {
    return false;
  }
  agentVersions(_id: string): AgentVersion[] | null {
    return null;
  }
  agentApprove(_id: string): [MemoryAgent | null, boolean] {
    return [null, false];
  }
}

// makeSimpleDaemon returns a running daemon backed by an always-answer
// provider; startDaemon (harness.test.js) cleans it up.
async function makeSimpleDaemon(): Promise<[ReturnType<typeof startDaemon> extends Promise<[infer D, string]> ? D : never, string]> {
  return startDaemon(makeFactory(providerFunc(() => Promise.resolve(finalResp("ok")))), null, null);
}

const wf = (id: string, name: string, status: string): Workflow =>
  ({ id, name, status, agent_id: "", steps: [], created_at: "", updated_at: "" }) as Workflow;

describe("workflow verbs", () => {
  // --- ListWorkflows ---

  it("lists workflows", async () => {
    const [d, sock] = await makeSimpleDaemon();

    d.configureMemory(
      Object.assign(new mockStore(), {
        workflowListFn: () => [wf("wf-1", "alpha", "active")],
      }),
    );

    const c = await dial(sock);
    const raw = await c.listWorkflows();
    expect(raw).not.toBe("");
    expect(raw).not.toBe("[]");
    c.close();
  });

  it("lists workflows with no store", async () => {
    const [, sock] = await makeSimpleDaemon();

    const c = await dial(sock);
    const raw = await c.listWorkflows();
    expect(raw).toBe("[]");
    c.close();
  });

  it("propagates a store error from list", async () => {
    const [d, sock] = await makeSimpleDaemon();

    d.configureMemory(
      Object.assign(new mockStore(), {
        workflowListFn: () => {
          throw new Error("db down");
        },
      }),
    );

    const c = await dial(sock);
    await expect(c.listWorkflows()).rejects.toThrow();
    c.close();
  });

  // --- StopWorkflow ---

  it("stops a workflow", async () => {
    const [d, sock] = await makeSimpleDaemon();

    let cancelledID = "";
    d.configureMemory(
      Object.assign(new mockStore(), {
        workflowCancelFn: (id: string) => {
          cancelledID = id;
          return 1;
        },
      }),
    );

    const c = await dial(sock);
    await c.stopWorkflow("wf-abc");
    expect(cancelledID).toBe("wf-abc");
    c.close();
  });

  it("stops a workflow with no store", async () => {
    const [, sock] = await makeSimpleDaemon();

    const c = await dial(sock);
    await expect(c.stopWorkflow("wf-1")).rejects.toThrow();
    c.close();
  });

  it("propagates a store error from stop", async () => {
    const [d, sock] = await makeSimpleDaemon();

    d.configureMemory(
      Object.assign(new mockStore(), {
        workflowCancelFn: () => {
          throw new Error("workflow not found");
        },
      }),
    );

    const c = await dial(sock);
    await expect(c.stopWorkflow("wf-missing")).rejects.toThrow();
    c.close();
  });

  // --- FailWorkflow ---

  it("fails a workflow by id", async () => {
    const [d, sock] = await makeSimpleDaemon();

    let failedID = "";
    let failedAll = false;
    d.configureMemory(
      Object.assign(new mockStore(), {
        workflowFailFn: (id: string, all: boolean) => {
          failedID = id;
          failedAll = all;
          return 1;
        },
      }),
    );

    const c = await dial(sock);
    await c.failWorkflow("wf-xyz", false);
    expect(failedID).toBe("wf-xyz");
    expect(failedAll).toBe(false);
    c.close();
  });

  it("fails all workflows", async () => {
    const [d, sock] = await makeSimpleDaemon();

    let failedAll = false;
    d.configureMemory(
      Object.assign(new mockStore(), {
        workflowFailFn: (_id: string, all: boolean) => {
          failedAll = all;
          return 1;
        },
      }),
    );

    const c = await dial(sock);
    await c.failWorkflow("", true);
    expect(failedAll).toBe(true);
    c.close();
  });

  it("fails a workflow with no store", async () => {
    const [, sock] = await makeSimpleDaemon();

    const c = await dial(sock);
    await expect(c.failWorkflow("wf-1", false)).rejects.toThrow();
    c.close();
  });

  it("propagates a store error from fail", async () => {
    const [d, sock] = await makeSimpleDaemon();

    d.configureMemory(
      Object.assign(new mockStore(), {
        workflowFailFn: () => {
          throw new Error("already closed");
        },
      }),
    );

    const c = await dial(sock);
    await expect(c.failWorkflow("wf-1", false)).rejects.toThrow();
    c.close();
  });

  // --- concurrent dispatch sanity check ---

  it("dispatches concurrently", async () => {
    const [d, sock] = await makeSimpleDaemon();

    d.configureMemory(
      Object.assign(new mockStore(), {
        workflowCancelFn: () => 1,
        workflowFailFn: () => 1,
      }),
    );

    // Exercise all three workflow messages concurrently using three clients.
    const c1 = await dial(sock);
    const c2 = await dial(sock);
    const c3 = await dial(sock);
    const results = await Promise.allSettled([
      c1.listWorkflows(),
      c2.stopWorkflow("wf-1"),
      c3.failWorkflow("wf-2", false),
    ]);
    for (const r of results) {
      expect(r.status).toBe("fulfilled");
    }
    c1.close();
    c2.close();
    c3.close();
  }, 20_000);
});
