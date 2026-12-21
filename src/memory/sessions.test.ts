import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import type { Store } from "./db.js";
import type { SessionDeleteCounts } from "./sessions.js";
import type { ToolStateQuota } from "./tool_state.js";
import { JobBackendTool, type Job } from "./jobs.js";
import type { Process } from "./processes.js";
import { writeTime } from "./time.js";
import { newID } from "./workflows.js";
import "./conversations.js";
import "./notifications.js";
import "./user_notifications.js";
import "./events.js";
import "./tool_state.js";
import "./jobs.js";
import "./goals.js";
import "./processes.js";
import "./sessions.js";

// Port of internal/memory/sessions_test.go.
const zeroQuota: ToolStateQuota = { maxKeys: 0, maxValueKB: 0, maxTotalKB: 0, ttlMs: 0 };
//
// seedSession creates a conversation and one row in every table keyed to it,
// so a cascade test asserts against a session that is actually entangled.
async function seedSession(store: Store, id: string): Promise<void> {
  store.conversationCreate(id);
  store.conversationNameSave(id, `name of ${id}`);
  store.notificationCreate(newID(), id, "a note", false);
  store.userNotificationCreate(newID(), id, "for the human");
  store.sessionEventsAppend([{ agent_id: id, turn: 1, span_id: "", type: "turn_start", payload: {} }]);
  store.toolStateSet("cache", id, "k", "v", zeroQuota);
  const job: Job = {
    handle: `job_${id}`,
    backend: JobBackendTool,
    plugin: "",
    tool: "t",
    backend_ref: "",
    owner_id: id,
    state: "running",
  };
  store.jobCreate(job);
}

describe("session delete cascades", () => {
  it("removes only the doomed session's rows", async () => {
    const store = await openTestStore();
    await seedSession(store, "agent-doomed");
    await seedSession(store, "agent-keeper");

    // Tool-scoped state (scope_key "") belongs to no session and must survive.
    store.toolStateSet("cache", "", "shared", "v", zeroQuota);

    const counts: SessionDeleteCounts = store.sessionDelete("agent-doomed");
    expect(counts.conversations).toBe(1);
    // The turn, and the notification's own journal event.
    expect(counts.events).toBe(2);
    expect(counts.notifications).toBe(1);
    expect(counts.user_notifications).toBe(1);
    expect(counts.tool_state).toBe(1);
    expect(counts.jobs).toBe(1);

    expect(store.sessionExists("agent-doomed")).toBe(false);
    expect(store.conversationNameLoad("agent-doomed")).toBe("");

    // Everything belonging to the other session is untouched.
    expect(store.sessionExists("agent-keeper")).toBe(true);
    expect(store.toolStateList("cache", "agent-keeper", "")).toHaveLength(1);
    expect(store.jobGet("job_agent-keeper")[1]).toBe(true);

    // Shared, tool-scoped state is nobody's session to delete.
    expect(store.toolStateList("cache", "", "")).toHaveLength(1);
  });
});

describe("sessions reapable", () => {
  it("protects goal sessions, standing agents and fresh sessions", async () => {
    const store = await openTestStore();
    const old = new Date(Date.now() - 30 * 24 * 3_600_000);

    for (const id of ["plain-stale", "goal-session", "standing", "fresh"]) {
      store.conversationCreate(id);
    }
    // Age three of them; "fresh" keeps its creation timestamp.
    for (const id of ["plain-stale", "goal-session", "standing"]) {
      store.db.exec(`UPDATE conversations SET updated_at = ? WHERE id = ?`, writeTime(old), id);
    }

    // A pursue session's id IS its goal id, so an active goal protects it.
    store.goalCreate("goal-session", "keep pursuing", "", "");
    // A standing agent's session is driven by its process.
    const proc: Process = {
      id: "goal:standing",
      tool: "pursue",
      mode: "live",
      session_id: "standing",
      owner: true,
      state: "",
    };
    store.processUpsertDefinition(proc);

    const got = new Set((store.sessionsReapable(10 * 24 * 3_600_000) ?? []).map((s) => s.id));
    expect(got.has("plain-stale")).toBe(true);
    expect(got.has("goal-session")).toBe(false);
    expect(got.has("standing")).toBe(false);
    expect(got.has("fresh")).toBe(false);
  });

  it("returns nothing when retention is disabled", async () => {
    const store = await openTestStore();
    store.conversationCreate("whatever");
    expect(store.sessionsReapable(0) ?? []).toHaveLength(0);
    expect(store.sessionsReapable(-3_600_000) ?? []).toHaveLength(0);
  });

  it("measures age from last activity, not creation", async () => {
    const store = await openTestStore();
    store.conversationCreate("long-lived");
    store.db.exec(
      `UPDATE conversations SET created_at = ? WHERE id = ?`,
      writeTime(new Date(Date.now() - 365 * 24 * 3_600_000)),
      "long-lived",
    );

    expect(store.sessionsReapable(10 * 24 * 3_600_000) ?? []).toHaveLength(0);
  });
});
