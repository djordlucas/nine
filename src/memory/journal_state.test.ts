import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import type { Store } from "./db.js";
import type { SessionEvent } from "./events.js";
import {
  DaemonAgentID,
  EvCapabilityDecided,
  EvCapabilityRequested,
  EvCapabilityRevoked,
  EvGoalCreated,
  EvGoalDeleted,
  EvGoalStatus,
  EvHumanInputAnswered,
  EvHumanInputRequested,
  EvHumanInputTimedOut,
  EvNotification,
  EvWorkflowCancelled,
  EvWorkflowCreated,
  EvWorkflowFailed,
  EvWorkflowStep,
} from "./journal_state.js";
import { CapabilityRequestApproved } from "./capabilities.js";
import "./events.js";
import "./cursors.js";
import "./hitl.js";
import "./capabilities.js";
import "./notifications.js";
import "./user_notifications.js";
import "./goals.js";
import "./workflows.js";
import "./journal_state.js";

// Port of internal/memory/journal_state_test.go.
//
// stateEvents returns the journal's state-change events, oldest first.
// stateSpanID is module-private in journal_state.ts, so the literal is used.
function stateEvents(store: Store): SessionEvent[] {
  return (store.sessionEventsAfter(0, 1000) ?? []).filter((e) => e.span_id === "state");
}

function payloadOf(e: SessionEvent): Record<string, unknown> {
  return (e.payload ?? {}) as Record<string, unknown>;
}

// wantTypes checks the state-change events are exactly these, in order, each
// attributed to the agent given beside it.
function wantTypes(store: Store, want: Array<[string, string]>): SessionEvent[] {
  const got = stateEvents(store);
  expect(got.map((e) => `${e.type}:${e.agent_id}`)).toEqual(want.map(([type, agent]) => `${type}:${agent}`));
  for (const e of got) {
    expect(e.turn ?? 0).toBe(0);
  }
  return got;
}

describe("journal human requests", () => {
  it("records request, answer and timeout events", async () => {
    const store = await openTestStore();
    const exp = new Date(Date.now() + 3_600_000);
    store.humanRequestCreate("q1", "conv1", "Proceed?", ["yes", "no"], exp);
    store.humanRequestAnswer("q1", "yes");
    store.humanRequestCreate("q2", "conv1", "Again?", null, exp);
    store.humanRequestMarkTimedOut("q2");
    // Already settled: nothing changes, so nothing is journaled.
    store.humanRequestMarkTimedOut("q2");
    store.humanRequestAnswer("missing", "x");
    store.humanRequestCreate("q3", "conv2", "Stale?", null, new Date(Date.now() - 60_000));
    store.humanRequestExpireStale(new Date());

    expect(store.humanRequestListPending()).toHaveLength(0);
    store.humanRequestCreate("q4", "conv3", "Open?", ["a"], exp);
    const pending = store.humanRequestListPending();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.id).toBe("q4");
    expect(pending[0]!.options![0]).toBe("a");

    const evs = wantTypes(store, [
      [EvHumanInputRequested, "conv1"],
      [EvHumanInputAnswered, "conv1"],
      [EvHumanInputRequested, "conv1"],
      [EvHumanInputTimedOut, "conv1"],
      [EvHumanInputRequested, "conv2"],
      [EvHumanInputTimedOut, "conv2"],
      [EvHumanInputRequested, "conv3"],
    ]);
    expect(payloadOf(evs[0]!)["question"]).toBe("Proceed?");
    expect(payloadOf(evs[0]!)["id"]).toBe("q1");
    expect(payloadOf(evs[1]!)["answer"]).toBe("yes");
  });
});

describe("journal capabilities", () => {
  it("records request, decision and revocation", async () => {
    const store = await openTestStore();
    store.capabilityRequestCreate("r1", "conv1", "fetcher", "net.http", `{"hosts":["a.example"]}`, "to fetch");
    expect(store.capabilityRequestDecide("r1", CapabilityRequestApproved, "g1")).toBe(true);
    // A second decision changes nothing.
    expect(store.capabilityRequestDecide("r1", "denied", "")).toBe(false);
    expect(store.capabilityGrantRevoke("g1")).toBe(true);
    expect(store.capabilityGrantRevoke("g1")).toBe(false);

    const evs = wantTypes(store, [
      [EvCapabilityRequested, "conv1"],
      [EvCapabilityDecided, "conv1"],
      [EvCapabilityRevoked, DaemonAgentID],
    ]);
    expect(payloadOf(evs[0]!)["capability"]).toBe("net.http");
    expect(payloadOf(evs[0]!)["tool"]).toBe("fetcher");
    expect(payloadOf(evs[1]!)["status"]).toBe(CapabilityRequestApproved);
    expect(payloadOf(evs[1]!)["grant_id"]).toBe("g1");
  });
});

describe("journal notifications", () => {
  it("deduplicates and attributes daemon vs agent posts", async () => {
    const store = await openTestStore();
    store.userNotificationCreate("n1", "", "backup done");
    store.userNotificationCreate("n1", "", "backup done"); // duplicate: ignored
    store.userNotificationCreate("n2", "conv1", "found it");

    const evs = wantTypes(store, [
      [EvNotification, DaemonAgentID],
      [EvNotification, "conv1"],
    ]);
    expect(payloadOf(evs[0]!)["message"]).toBe("backup done");
  });
});

describe("journal goals", () => {
  it("records created, status and deleted events", async () => {
    const store = await openTestStore();
    store.goalCreate("g1", "learn Go", "", "");
    store.goalCreate("g1", "learn Go", "", ""); // duplicate: ignored
    store.goalCreate("g2", "read the spec", "g1", "goal");
    store.goalUpdateStatus("g1", "paused");
    store.goalUpdateStatus("missing", "paused"); // no-op
    store.goalDelete("g1");
    store.goalDelete("g1"); // second delete is empty: no-op

    const evs = wantTypes(store, [
      [EvGoalCreated, "g1"],
      [EvGoalCreated, "g2"],
      [EvGoalStatus, "g1"],
      [EvGoalDeleted, "g1"],
    ]);
    expect(payloadOf(evs[1]!)["parent_id"]).toBe("g1");
    expect((payloadOf(evs[3]!)["ids"] as unknown[])).toHaveLength(2);
  });
});

describe("journal workflows", () => {
  it("records create, step, fail and cancel events", async () => {
    const store = await openTestStore();
    const wf = store.workflowCreate("conv1", "ship", ["build", "test"]);
    store.workflowUpdate(wf.id, wf.steps[0]!.id, "done", "built", "");
    store.workflowFail(wf.id, false);
    const wf2 = store.workflowCreate("conv2", "other", ["one"]);
    store.workflowCancel(wf2.id);

    const evs = wantTypes(store, [
      [EvWorkflowCreated, "conv1"],
      [EvWorkflowStep, "conv1"],
      [EvWorkflowFailed, "conv1"],
      [EvWorkflowCreated, "conv2"],
      [EvWorkflowCancelled, "conv2"],
    ]);
    expect(payloadOf(evs[1]!)["status"]).toBe("done");
    expect(payloadOf(evs[1]!)["workflow_status"]).toBeDefined();
  });
});

describe("journal hook and bounds", () => {
  it("fires the hook per write and keeps the high-water mark across scrubs", async () => {
    const store = await openTestStore();
    let [oldest, latest] = store.sessionEventsBounds();
    expect(oldest).toBe(0);
    expect(latest).toBe(0);

    let calls = 0;
    store.onJournal(() => {
      calls++;
    });
    store.goalCreate("g1", "a", "", "");
    store.sessionEventsAppend([{ agent_id: "a", turn: 1, span_id: "t", type: "turn_start" }]);
    expect(calls).toBe(2);
    store.onJournal(null);
    store.goalCreate("g2", "b", "", "");
    expect(calls).toBe(2);

    // A scrub of every row keeps the high-water mark: the next event's seq
    // still exceeds a cursor taken before the scrub. Timestamps are
    // millisecond-precision, so age the rows past a 1ms cutoff first.
    await new Promise((r) => setTimeout(r, 5));
    store.sessionEventsScrub(0, 1);
    [oldest, latest] = store.sessionEventsBounds();
    expect(oldest).toBe(0);
    expect(latest).toBe(3);
  });
});
