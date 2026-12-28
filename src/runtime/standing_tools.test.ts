import { describe, expect, it } from "vitest";

import { ProcessLive, ProcessRunning, ProcessStopped, ProcessFailing, type Process } from "../memory/processes.js";
import type { ProcessConfig } from "../config/config.js";
import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import type { Store } from "../memory/db.js";
import type { ProcessToolCaller } from "./liveprog.js";
import { StandingGeneratedDisableAfter, StandingFailureThreshold, StandingRunner, reconcileProcesses } from "./standing_tools.js";
import { evStandingReported, evStandingStopped } from "./standing_observe.js";
import { ByOperator } from "./process_control.js";
import "./index.js";

// Port of internal/runtime/standing_tools_test.go.

// fakeCaller stands in for the wired ProcessToolCaller (core dispatcher for Go
// builtins, plugin manager for MCP plugins): one synchronous call per tick,
// behavior injected per test.
class fakeCaller implements ProcessToolCaller {
  calls = 0;
  fn: (args: string) => [string, Error | null];

  constructor(fn: (args: string) => [string, Error | null]) {
    this.fn = fn;
  }

  async callProcessTool(_signal: AbortSignal | undefined, _tool: string, args: unknown): Promise<string> {
    this.calls++;
    const [out, err] = this.fn(typeof args === "string" ? args : JSON.stringify(args ?? {}));
    if (err !== null) {
      throw err;
    }
    return out;
  }
}

// watcherFn is the standing-tool shape: speaks only when it has something to
// say, so a quiet run posts nothing to the human feed.
const watcherFn = (args: string): [string, Error | null] => {
  const a = JSON.parse(args) as { quiet?: boolean };
  if (a.quiet) {
    return ["", null];
  }
  return ["found something", null];
};

const brokenFn = (_args: string): [string, Error | null] => ["", new Error("upstream is down")];

function newStandingRunner(store: Store, fn: (args: string) => [string, Error | null]): [StandingRunner, fakeCaller] {
  const c = new fakeCaller(fn);
  const r = new StandingRunner(store, 1, 2);
  r.setToolCaller(c);
  return [r, c];
}

const proc = (over: Partial<Process>): Process =>
  ({ id: "", tool: "", state: "", mode: "", owner: false, args: "{}", ...over } as Process);

function declare(store: Store, id: string, tool: string, interval: number, args = "{}"): void {
  store.processUpsertDefinition(proc({ id, tool, args, interval_secs: interval }));
  store.processSetState(id, ProcessRunning);
}

// The config parser always fills every field; the Go tests rely on the zero
// value for the ones a block omits, so the objects here do too.
const cfg = (over: Partial<ProcessConfig>): ProcessConfig =>
  ({
    name: "", tool: "", every: "", schedule: "", args: null, goal: "", role: "",
    delegates: false, session: "", report_to: "", on: null,
    budget: { turns_per_day: 0, tokens_per_day: 0 },
    ...over,
  } as ProcessConfig);

describe("standing tools", () => {
  // One call completes a cycle: the cycle count moves, the cursor resets, and
  // the next cycle waits for the trigger rather than firing at once.
  it("completes a cycle and reschedules", async () => {
    const store = await openTestStore();
    const [r, c] = newStandingRunner(store, watcherFn);
    declare(store, "w1", "watcher", 3600);

    await r.runDue(undefined);
    expect(c.calls).toBe(1);
    const got = store.processGet("w1")[0];
    expect(got.cycles ?? 0).toBe(1);
    expect(got.cursor ?? "").toBe("");
    // The next cycle waits for the trigger, not for the tool.
    const next = new Date(got.next_at!).getTime() - Date.now();
    expect(next).toBeGreaterThanOrEqual(30 * 60_000);
  });

  // A cycle that produces output posts to the human feed; one that returns
  // nothing stays silent. That convention is what stops a ten-second watcher
  // becoming a notification storm.
  for (const tc of [
    { name: "speaks when it finds something", args: "{}", wantNotes: 1 },
    { name: "silent when it does not", args: JSON.stringify({ quiet: true }), wantNotes: 0 },
  ]) {
    it(tc.name, async () => {
      const store = await openTestStore();
      const [r] = newStandingRunner(store, watcherFn);
      store.processUpsertDefinition(proc({ id: "w1", tool: "watcher", args: tc.args, interval_secs: 3600 }));
      store.processSetState("w1", ProcessRunning);

      await r.runDue(undefined);

      expect(store.userNotificationList(false)?.length ?? 0).toBe(tc.wantNotes);
    });
  }

  // The failure that actually happens: a tool throwing on every call while
  // nobody notices. Failures back off, the breaker makes it visible, and only
  // the transition notifies — a flapping tool must not produce a storm.
  it("trips the breaker once and backs off", async () => {
    const store = await openTestStore();
    const [r] = newStandingRunner(store, brokenFn);
    declare(store, "b1", "broken", 1);

    for (let i = 0; i < StandingFailureThreshold + 3; i++) {
      // Force it due, so the backoff does not stall the test.
      store.processFail("b1", "", new Date(), "");
      store.processSetState("b1", ProcessRunning);
      store.processUpsertDefinition(proc({ id: "b1", tool: "broken", interval_secs: 1 }));
      await r.runDue(undefined);
    }

    const got = store.processGet("b1")[0];
    expect(got.last_error ?? "").toContain("upstream is down");

    const notes = store.userNotificationList(false) ?? [];
    expect(notes.length).toBeLessThanOrEqual(1);
  }, 20_000);

  // A stopped standing tool is not called, and reconciling config does not
  // restart it — config owns the definition, the runtime owns the run state.
  it("stays stopped across reconcile", async () => {
    const store = await openTestStore();
    const [r, c] = newStandingRunner(store, watcherFn);
    declare(store, "w1", "watcher", 1);

    store.processSetState("w1", ProcessStopped);
    await r.runDue(undefined);
    expect(store.processGet("w1")[0].calls ?? 0).toBe(0);
    expect(c.calls).toBe(0);

    // The operator's file still declares it, as it did before they stopped it.
    reconcileProcesses(store, [cfg({ name: "w1", tool: "watcher", every: "1s" })]);
    expect(store.processGet("w1")[0].state).toBe(ProcessStopped);
  });

  // Changing args restarts the cycle: the cursor was produced under the old
  // arguments and resuming with it would be incoherent.
  // §2b (adr/agent-db-consolidation.md): a block seeds the row once; from
  // then on the database owns what the process runs, so a changed block —
  // args or clock — never clobbers an edited definition at boot. The
  // args-change cycle restart moved to the process update verb.
  it("keeps the database's definition over a changed block", async () => {
    const store = await openTestStore();
    reconcileProcesses(store, [cfg({ name: "w1", tool: "watcher", every: "1s", args: { path: "/a" } })]);
    store.processAdvance("w1", "mid-cycle", new Date());

    reconcileProcesses(store, [cfg({ name: "w1", tool: "other_tool", every: "5m", args: { path: "/b" } })]);
    const [p] = store.processGet("w1");
    expect(p.tool).toBe("watcher");
    expect(p.args).toBe(JSON.stringify({ path: "/a" }));
    expect(p.interval_secs).toBe(1);
    expect(p.cursor).toBe("mid-cycle");
  });

  // A block declared with enabled = false is staged, not started.
  it("declares a disabled block without starting it", async () => {
    const store = await openTestStore();
    reconcileProcesses(store, [cfg({ name: "w1", tool: "watcher", every: "1s", enabled: false })]);
    const [got, found] = store.processGet("w1");
    expect(found).toBe(true);
    expect(got.state).toBe(ProcessStopped);
  });

  // The journal rule: a standing run's ordinary calls are NOT events. Only its
  // transitions and its output are, or a ten-second watcher would write 8,640
  // rows a day and bury what `nine trace` exists to show.
  it("does not journal a silent heartbeat", async () => {
    const store = await openTestStore();
    const [r] = newStandingRunner(store, watcherFn);
    store.processUpsertDefinition(proc({ id: "w1", tool: "watcher", args: JSON.stringify({ quiet: true }), interval_secs: 3600 }));
    store.processSetState("w1", ProcessRunning);

    await r.runDue(undefined);
    expect(store.processGet("w1")[0].cycles ?? 0).toBe(1);

    expect(store.sessionEventsByAgent("w1")?.length ?? 0).toBe(0);

    // Recent activity still exists — it just lives in memory, not the journal.
    expect(r.log.recent("w1", 10).length).toBe(1);
  });

  // …but a cycle that produced output IS an event, and so are the state
  // changes.
  it("journals output and transitions", async () => {
    const store = await openTestStore();
    const [r] = newStandingRunner(store, watcherFn);
    declare(store, "w1", "watcher", 3600);

    await r.runDue(undefined);
    await r.stopProcess("w1", ByOperator);

    const seen = new Set((store.sessionEventsByAgent("w1") ?? []).map((e) => e.type));
    expect(seen.has(evStandingReported)).toBe(true);
    expect(seen.has(evStandingStopped)).toBe(true);
  });

  // A generated standing tool that keeps failing is switched off; an
  // operator's own declaration keeps retrying. The asymmetry is the point —
  // one has an author to answer to, the other does not.
  for (const tc of [
    { name: "generated is disabled", generated: true, wantState: ProcessStopped },
    { name: "config-declared keeps retrying", generated: false, wantState: ProcessFailing },
  ]) {
    it(tc.name, async () => {
      const store = await openTestStore();
      const [r] = newStandingRunner(store, brokenFn);
      store.processUpsertDefinition(proc({ id: "b1", tool: "broken", interval_secs: 1, generated: tc.generated }));
      store.processSetState("b1", ProcessRunning);

      for (let i = 0; i < StandingGeneratedDisableAfter + 2; i++) {
        const got = store.processGet("b1")[0];
        if (got.state === ProcessStopped) break;
        // Force it due so the backoff does not stall the test.
        store.processFail("b1", got.last_error ?? "", new Date(), got.state);
        await r.runDue(undefined);
      }

      expect(store.processGet("b1")[0].state).toBe(tc.wantState);
    }, 20_000);
  }

  // SetState("start") clears the failure history and schedules an immediate
  // call, so `start` after a fix means "try again now" rather than "wait out
  // the backoff you accrued while broken".
  it("clears the failure history on start", async () => {
    const store = await openTestStore();
    const [r] = newStandingRunner(store, watcherFn);
    declare(store, "w1", "watcher", 3600);
    store.processFail("w1", "boom", new Date(Date.now() + 3_600_000), ProcessFailing);

    await r.startProcess("w1", ByOperator);
    const got = store.processGet("w1")[0];
    expect(got.failures ?? 0).toBe(0);
    expect(got.last_error ?? "").toBe("");
    expect(got.next_at ?? "").toBe("");
  });

  // Removing a [[process]] block deletes the process it declared at the next
  // reconcile, and the human feed says so; a block still in the file, and a
  // process no block declared — a goal session, reflection, one Nine wrote —
  // are untouched.
  it("deletes a removed block's process", async () => {
    const store = await openTestStore();
    reconcileProcesses(store, [
      cfg({ name: "w1", tool: "watcher", every: "1s" }),
      cfg({ name: "w2", tool: "watcher", every: "1s" }),
    ]);
    store.processUpsertDefinition(proc({ id: "goal:g1", tool: "pursue", mode: ProcessLive }));

    reconcileProcesses(store, [cfg({ name: "w2", tool: "watcher", every: "1s" })]);

    expect(store.processGet("w1")[1]).toBe(false);
    for (const id of ["w2", "goal:g1"]) {
      expect(store.processGet(id)[1], id).toBe(true);
    }
    const all = store.userNotificationList(false) ?? [];
    expect(all.length).toBe(1);
    expect(all[0]!.message).toContain("Process w1 was removed from nine.toml");
  });

  // A process attached to a deleted owner's session is stopped, since the
  // session it ran in has no owner left to give it a role.
  it("stops what is attached to a removed owner", async () => {
    const store = await openTestStore();
    reconcileProcesses(store, [cfg({ name: "agent", tool: "watcher", every: "1s" })]);
    // Live processes share sessions; mark these as such directly, as the
    // reconcile of a live tool would.
    for (const p of [
      proc({ id: "agent", tool: "watcher", mode: ProcessLive, session_id: "agent", owner: true, declared: true }),
      proc({ id: "beside", tool: "watcher", mode: ProcessLive, session_id: "agent", owner: false }),
    ]) {
      store.processUpsertDefinition(p);
    }

    reconcileProcesses(store, []);

    const [got, found] = store.processGet("beside");
    expect(found).toBe(true);
    expect(got.state).toBe(ProcessStopped);
    const all = store.userNotificationList(false) ?? [];
    expect(all.length).toBe(1);
    expect(all[0]!.message).toContain("session agent is kept");
    expect(all[0]!.message).toContain("beside, attached");
  });
});
