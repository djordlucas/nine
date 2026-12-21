import Database from "better-sqlite3";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import "../memory/index.js";
import { open, type Store } from "../memory/db.js";
import { JobBackendTool, type Job } from "../memory/jobs.js";
import type { ToolStateQuota } from "../memory/tool_state.js";
import type { Process } from "../memory/processes.js";
import { ProcessLive } from "../memory/processes.js";
import { InternalAgent } from "./agents.js";
import { newDaemon, type Daemon } from "./daemon.js";
import { deleteSession, runSessionReaper } from "./session_delete.js";
import "./index.js";

// Port of internal/runtime/session_delete_test.go.

// deleteHarness builds a daemon over a real store. The cascade is SQL, so the
// in-memory mocks the other daemon tests use cannot exercise it.
async function deleteHarness(): Promise<[Daemon, Store, string]> {
  const dir = mkdtempSync(path.join(tmpdir(), "nine-del-"));
  const dbPath = path.join(dir, "nine.db");
  const store = await open(dbPath);
  const a = new InternalAgent();
  a.build = () => null as never;
  const d = newDaemon("", a, null);
  d.configureMemory(store);
  return [d, store, dbPath];
}

function seedSession(s: Store, id: string): void {
  s.conversationCreate(id);
  s.sessionEventsAppend([{ agent_id: id, turn: 1, span_id: "", type: "turn_start", payload: "{}" }]);
  s.toolStateSet("cache", id, "k", "v", {} as ToolStateQuota);
  const j: Job = {
    handle: "job_" + id,
    backend: JobBackendTool,
    plugin: "",
    tool: "t",
    backend_ref: "",
    owner_id: id,
    state: "running",
  };
  s.jobCreate(j);
}

// Backdate moves a conversation's last-activity timestamp into the past, in the
// exact format the store writes (microsecond precision).
function backdate(dbPath: string, sessionID: string, ageMs: number): void {
  const db = new Database(dbPath);
  db.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").run(
    new Date(Date.now() - ageMs).toISOString().replace("Z", "000Z"),
    sessionID,
  );
  db.close();
}

// oneReap runs the reaper's first pass under a retention window, then stops it.
async function oneReap(d: Daemon, retentionDays: number): Promise<void> {
  const ctrl = new AbortController();
  const p = runSessionReaper(ctrl.signal, d, retentionDays);
  await new Promise((r) => setTimeout(r, 50));
  ctrl.abort();
  await p;
}

describe("deleteSession", () => {
  it("removes everything keyed to the session", async () => {
    const [d, store] = await deleteHarness();
    seedSession(store, "agent-1");

    const counts = await deleteSession(d, undefined, "agent-1");
    expect(counts.total()).toBeGreaterThanOrEqual(4);
    expect(store.sessionExists("agent-1")).toBe(false);
    // Deleting a tool job's row *is* its cancellation: the sweeper finds
    // nothing to call.
    const [, found] = store.jobGet("job_agent-1");
    expect(found).toBe(false);
  });

  it("rejects an unknown id", async () => {
    const [d] = await deleteHarness();
    await expect(deleteSession(d, undefined, "never-existed")).rejects.toThrow();
  });
});

// The reaper's exclusions, end to end through the daemon rather than at the
// store. These are what make automatic deletion safe to switch on.
describe("session reaper", () => {
  it("spares live work", async () => {
    const [d, store, dbPath] = await deleteHarness();
    for (const id of ["abandoned", "has-goal", "has-plan"]) {
      seedSession(store, id);
      backdate(dbPath, id, 30 * 24 * 3_600_000);
    }
    // A pursue session's id is its goal id, so an active goal protects it.
    store.goalCreate("has-goal", "keep going", "", "");
    // A standing agent's session is driven by its process.
    store.processUpsertDefinition({
      id: "goal:has-plan",
      tool: "pursue",
      mode: ProcessLive,
      session_id: "has-plan",
      owner: true,
    } as Process);

    await oneReap(d, 10);

    expect(store.sessionExists("abandoned")).toBe(false);
    expect(store.sessionExists("has-goal")).toBe(true);
    expect(store.sessionExists("has-plan")).toBe(true);
  });

  // A session that came alive between the query and the delete is no longer
  // abandoned, and taking it would erase something a human is looking at.
  it("skips a session that came alive", async () => {
    const [d, store, dbPath] = await deleteHarness();
    seedSession(store, "live-again");
    backdate(dbPath, "live-again", 30 * 24 * 3_600_000);

    // Mark it running, as an attach would.
    await d.mu.withLock(() => {
      d.sessions["live-again"] = {} as never;
    });

    await oneReap(d, 10);
    expect(store.sessionExists("live-again")).toBe(true);
  });

  // Retention off must mean off. Getting this wrong on an operator who believed
  // they had disabled it would be unrecoverable.
  it("with retention 0 deletes nothing", async () => {
    const [d, store, dbPath] = await deleteHarness();
    seedSession(store, "ancient");
    backdate(dbPath, "ancient", 365 * 24 * 3_600_000);

    await runSessionReaper(undefined, d, 0);
    expect(store.sessionExists("ancient")).toBe(true);
  });
});
