import { describe, expect, it, vi } from "vitest";
import { openTestStore } from "../memory/helpers.test.js";
import type { Store } from "../memory/db.js";
import { ProcessRunning } from "../memory/processes.js";
import { handleProcessUpdate } from "./handlers.js";
import type { Daemon } from "./daemon.js";
import type { ProcessBackend } from "./goal_session.js";
import { MsgEncoder } from "./daemon.js";
import { Socket } from "node:net";
import * as protocol from "../protocol/index.js";
import "./index.js";
import "../memory/index.js";

// The §2b editing surface (adr/agent-db-consolidation.md): what a process
// runs — tool, args, clock — is agent-database state, edited through the
// process_update verb, which resolves through the process backend so the
// write lands in the process's agent database. Run state and cursor are kept,
// except that an args change restarts the cycle, as a config edit used to.
describe("process update", () => {
  function fakeDaemon(store: Store, wake: (() => void) | null): Daemon {
    return { procs: store as unknown as ProcessBackend, procWake: wake } as unknown as Daemon;
  }

  class Capture extends MsgEncoder {
    last: protocol.Msg | null = null;
    constructor() {
      super(new Socket());
    }
    encode(m: protocol.Msg): boolean {
      this.last = m;
      return true;
    }
  }

  async function seed(store: Store): Promise<void> {
    store.processUpsertDefinition({
      id: "w1",
      tool: "watcher",
      args: JSON.stringify({ path: "/a" }),
      interval_secs: 60,
      schedule: "",
      state: "running",
      cursor: "",
      calls: 0,
      cycles: 0,
      failures: 0,
      last_error: "",
      last_call_at: "",
      next_at: "",
      generated: false,
      report_to: "",
      mode: "slice",
      session_id: "",
      owner: true,
      role: "",
      delegates: false,
      goal_id: "",
      stopped_by: "",
      stopped_at: "",
      budget_turns: 0,
      budget_tokens: 0,
      usage_turns: 0,
      usage_tokens: 0,
      usage_since: "",
      declared: true,
      on_events: "",
      event_filter: "",
      event_content: false,
      created_at: "",
      updated_at: "",
    });
    store.processSetState("w1", ProcessRunning);
  }

  it("changes tool, args and clock, keeping run state", async () => {
    const store = await openTestStore();
    await seed(store);
    store.processAdvance("w1", "mid-cycle", new Date());
    const wake = vi.fn();
    const enc = new Capture();
    await handleProcessUpdate(fakeDaemon(store, wake), enc, "w1", { tool: "other", every: "10s" });
    expect(enc.last?.type).toBe(protocol.TypeProcessUpdate);
    const [p] = store.processGet("w1");
    expect(p.tool).toBe("other");
    expect(p.interval_secs).toBe(10);
    expect(p.schedule).toBe("");
    // the args are untouched and so is the cursor
    expect(p.args).toBe(JSON.stringify({ path: "/a" }));
    expect(p.cursor).toBe("mid-cycle");
    expect(wake).toHaveBeenCalled();
  });

  it("restarts the cycle when args change", async () => {
    const store = await openTestStore();
    await seed(store);
    store.processAdvance("w1", "mid-cycle", new Date());
    const enc = new Capture();
    await handleProcessUpdate(fakeDaemon(store, null), enc, "w1", { args: { path: "/b" } });
    const [p] = store.processGet("w1");
    expect(p.args).toBe(JSON.stringify({ path: "/b" }));
    // processSetState(running) resets the cursor for the next cycle
    expect(p.cursor).toBe("");
    expect(p.state).toBe(ProcessRunning);
  });

  it("sets the schedule clock and clears every", async () => {
    const store = await openTestStore();
    await seed(store);
    const enc = new Capture();
    await handleProcessUpdate(fakeDaemon(store, null), enc, "w1", { schedule: "0 3 * * *" });
    const [p] = store.processGet("w1");
    expect(p.schedule).toBe("0 3 * * *");
    expect(p.interval_secs).toBe(0);
  });

  it("refuses a bad patch", async () => {
    const store = await openTestStore();
    await seed(store);
    const enc = new Capture();
    await handleProcessUpdate(fakeDaemon(store, null), enc, "w1", {});
    expect(enc.last?.type).toBe(protocol.TypeError);
    await handleProcessUpdate(fakeDaemon(store, null), enc, "w1", { every: "10s", schedule: "0 3 * * *" });
    expect((enc.last?.text ?? "")).toContain("not both");
    await handleProcessUpdate(fakeDaemon(store, null), enc, "w1", { every: "not-a-duration" });
    expect((enc.last?.text ?? "")).toContain("every");
    await handleProcessUpdate(fakeDaemon(store, null), enc, "w1", { schedule: "not cron" });
    expect((enc.last?.text ?? "")).toContain("schedule");
    await handleProcessUpdate(fakeDaemon(store, null), enc, "nope", { tool: "x" });
    expect((enc.last?.text ?? "")).toContain("no process");
  });
});
