import { describe, expect, it } from "vitest";

import { ProcessLive, ProcessRunning, ProcessSlice, ProcessStopped, type Process } from "../memory/processes.js";
import type { Store } from "../memory/db.js";
import type { ProcessConfig } from "../config/config.js";
import { DefaultBudgetTokensPerDay } from "../config/config.js";
import { livePrograms } from "./liveprog.js";
import { StandingRunner } from "./standing_tools.js";
import { reconcileProcesses } from "./standing_tools.js";
import { PipedTurnTools } from "./piped_turn.js";
import {
  eventually,
  feedText,
  liveSetup,
  processRow,
  registerCleanup,
  runCleanups,
  tickUntil,
  type fakeSessions,
} from "./live_harness.test.js";

// Port of internal/runtime/process_live_test.go.

// A clock tick reaches the program through next(), one cadence after the start
// — and its turn runs in the process's session labelled "idle", and its
// report, with no live receiver, reaches the human feed.
describe("live process", () => {
  it("turns a clock tick into a session turn", async () => {
    const [r, store, sessions] = await liveSetup({
      id: "digest",
      state: "",
      session_id: "digest-session",
      interval_secs: 1,
      report_to: "nobody",
    } as Process);
    await r.tickLive(undefined);
    await new Promise((res) => setTimeout(res, 300));
    await r.tickLive(undefined);
    expect(sessions.seen().length).toBe(0);

    await tickUntil(r, "the tick's turn", () => sessions.seen().length >= 1);
    expect(sessions.seen()[0]).toBe("digest-session|idle|tick");
    await eventually("the report on the human feed", () => feedText(store).includes("reply:tick"));
    await runCleanups();
  }, 20_000);

  // A report piped to a session a live process owns is a message trigger for
  // that process, taken only while it waits in next() — and its turn is
  // labelled "condition", as a condition trigger's woken turn is.
  it("delivers a pipe to the live process owning the session", async () => {
    const [r, , sessions] = await liveSetup({ id: "agent", state: "", session_id: "agent-session" } as Process);
    await r.tickLive(undefined);
    await eventually("the process waiting in next()", async () =>
      r.liveMu.withLock(() => {
        const lp = r.lives.get("agent");
        if (lp === undefined) return false;
        return lp.mu.withLock(() => lp.waiting);
      }),
    );

    const [handled, delivered] = await r.deliver("agent-session", "found: a stray key", "when:agent", true, 1);
    expect(handled).toBe(true);
    expect(delivered).toBe(true);
    await eventually("the woken turn", () => sessions.seen().length === 1);
    expect(sessions.seen()[0]).toBe("agent-session|condition|found: a stray key");

    const [h2] = await r.deliver("someone-else", "x", "y", true, 1);
    expect(h2).toBe(false);
    await runCleanups();
  }, 20_000);

  // Stopping a process in the store stops its running instance on the next
  // pass.
  it("stops a stopped process's instance", async () => {
    const [r, store] = await liveSetup({ id: "agent", state: "", session_id: "agent-session" } as Process);
    await r.tickLive(undefined);
    await eventually("the process running", async () => r.liveMu.withLock(() => r.lives.has("agent")));

    store.processSetState("agent", ProcessStopped);
    await r.tickLive(undefined);
    await eventually("the process stopping", async () => r.liveMu.withLock(() => !r.lives.has("agent")));
    await runCleanups();
  }, 20_000);

  // A process whose turn fails ends with an error, is recorded as failing with
  // a backoff, and is restarted once the backoff has passed.
  it("restarts a failed process after its backoff", async () => {
    const [r, store, sessions] = await liveSetup({
      id: "digest",
      state: "",
      session_id: "digest-session",
      interval_secs: 1,
      report_to: "nobody",
    } as Process);
    sessions.fail = new Error("provider down");
    await tickUntil(r, "the failure recorded", () => processRow(store, "digest").failures === 1);

    sessions.fail = null;
    store.processSetNextAt("digest", new Date(Date.now() - 1000));
    await tickUntil(r, "the restarted process's turn", () => {
      const seen = sessions.seen();
      return seen.indexOf("digest-session|idle|tick") >= 0 && seen.length > 1;
    });
    await runCleanups();
  }, 20_000);

  // Goal binding: a process whose goal is paused is stopped by its goal, and
  // runs again when the goal is reactivated.
  it("stops and restarts with its goal", async () => {
    const [r, store] = await liveSetup({
      id: "goal:g1",
      state: "",
      session_id: "g1",
      goal_id: "g1",
      interval_secs: 3600,
    } as Process);
    store.goalCreate("g1", "keep notes tidy", "", "operator");
    const running = async () => r.liveMu.withLock(() => r.lives.has("goal:g1"));
    await tickUntil(r, "the process running", () => running());

    store.goalUpdateStatus("g1", "paused");
    await tickUntil(r, "the process stopped", () => running().then((v) => !v));
    const p = processRow(store, "goal:g1");
    expect(p.state).toBe(ProcessStopped);
    expect(p.stopped_by).toBe("goal");

    store.goalUpdateStatus("g1", "active");
    await tickUntil(r, "the process running again", async () => true).catch(async () => {
      await eventually("the process running again", running);
    });

    // Both transitions reach the journal, so a live view and a standing_*
    // trigger see a goal's pause as they see the operator's stop.
    const evs = store.sessionEventsByAgent("goal:g1") ?? [];
    const byGoal: string[] = [];
    for (const e of evs) {
      if ((e.type === "standing_stopped" || e.type === "standing_started") && JSON.stringify(e.payload).includes(`"by":"goal"`)) {
        byGoal.push(e.type);
      }
    }
    expect(byGoal).toEqual(["standing_stopped", "standing_started"]);
    await runCleanups();
  }, 30_000);

  // ReconcileProcesses maps blocks to processes: a live tool makes a live
  // process owning its own session; an attached one runs in its owner's
  // session, bound to the owner's goal; a pipe names the receiving session;
  // any other tool makes a slice process. Goal blocks are left to the goal
  // reconciliation.
  it("reconciles process blocks", async () => {
    const { openTestStore } = await import("../memory/helpers.test.js");
    const store = await openTestStore();
    // The config parser always fills every field; the Go tests rely on the
    // zero value for the ones a block omits, so the objects here do too.
    const cfg = (over: Partial<ProcessConfig>): ProcessConfig => ({
      name: "", tool: "", every: "", schedule: "", args: null, goal: "", role: "",
      delegates: false, session: "", report_to: "", on: null,
      budget: { turns_per_day: 0, tokens_per_day: 0 },
      ...over,
    } as ProcessConfig);
    reconcileProcesses(store, [
      cfg({ name: "sec-watch", tool: "pursue", goal: "watch the repo" }),
      cfg({ name: "digest", tool: "relay", every: "1h", role: "writer" }),
      cfg({ name: "sec-watch-relay", tool: "relay", every: "30m", session: "sec-watch" }),
      cfg({ name: "scan", tool: "scanner", every: "10s", report_to: "sec-watch" }),
    ]);

    const [, found] = store.processGet("sec-watch");
    expect(found).toBe(false);
    const [live] = store.processGet("digest");
    expect(live.mode).toBe(ProcessLive);
    expect(live.session_id).toBe("digest");
    expect(live.owner).toBe(true);
    expect(live.role).toBe("writer");
    expect(live.interval_secs).toBe(3600);
    const [attached] = store.processGet("sec-watch-relay");
    expect(attached.mode).toBe(ProcessLive);
    expect(attached.session_id).toBe("sec-watch");
    expect(attached.owner).toBe(false);
    expect(attached.goal_id).toBe("sec-watch");
    const [slice] = store.processGet("scan");
    expect(slice.mode).toBe(ProcessSlice);
    expect(slice.report_to).toBe("sec-watch");
    expect(slice.state).toBe(ProcessRunning);
  });

  // A live process that fails on every trigger reaches failing, and the feed
  // is told once; when its turns work again it recovers, and the feed is told
  // that too. A restart alone is not a recovery.
  it("reaches failing and recovers", async () => {
    const [r, store, sessions] = await liveSetup({
      id: "digest",
      state: "",
      session_id: "digest-session",
      interval_secs: 1,
      report_to: "nobody",
    } as Process);
    sessions.fail = new Error("model unreachable");

    await tickUntil(r, "the process failing", () => processRow(store, "digest").state === "failing");
    expect(processRow(store, "digest").failures).toBeGreaterThanOrEqual(3);
    const feed1 = feedText(store);
    expect(feed1.split("has failed").length - 1).toBe(1);

    sessions.fail = null;
    await tickUntil(r, "the recovery", () => processRow(store, "digest").state === ProcessRunning);
    expect(processRow(store, "digest").failures).toBe(0);
    expect(feedText(store)).toContain("Process digest recovered");
    await runCleanups();
  }, 30_000);

  // A pipe's report runs its turn restricted to PipedTurnTools; a message a
  // person sent with process_send does not, since it carries their request.
  it("restricts a piped turn and not a sent one", async () => {
    const [r, , sessions] = await liveSetup({
      id: "agent",
      state: "",
      session_id: "agent-session",
      report_to: "nobody",
    } as Process);
    await r.tickLive(undefined);
    const waiting = async () =>
      r.liveMu.withLock(async () => {
        const lp = r.lives.get("agent");
        if (lp === undefined) return false;
        return lp.mu.withLock(() => lp.waiting);
      });
    await eventually("the process waiting in next()", waiting);
    const [, ok] = await r.deliver("agent-session", "a finding", "watcher", true, 1);
    expect(ok).toBe(true);
    await eventually("the piped turn", () => sessions.seen().length === 1);

    await eventually("the process waiting again", waiting);
    await r.sendProcess("agent", "do this", "conversation c1");
    await eventually("the sent turn", () => sessions.seen().length === 2);

    expect(sessions.allows[0]).toEqual(PipedTurnTools);
    expect(sessions.allows[1]).toBeNull();
    await runCleanups();
  }, 30_000);

  // The allowlist keeps out what an injected instruction could do harm with.
  it("keeps harm out of PipedTurnTools", () => {
    for (const name of [
      "delete_file", "move_file", "shell", "http_get", "http_post",
      "web_page_read", "run_agent", "run_agents", "workflow_create", "tool_write", "tool_delete",
      "js_eval", "skill_write", "skill_modify", "goal_create", "memory_delete", "process_start",
      "process_send", "capability_request",
    ]) {
      expect(PipedTurnTools, name).not.toContain(name);
    }
  });

  // A live process with no report_to reports to the human feed, as a slice
  // process's result does; it does not fail.
  it("reports to the feed without a pipe", async () => {
    const [r, store] = await liveSetup({
      id: "digest",
      state: "",
      session_id: "digest-session",
      interval_secs: 1,
    } as Process);
    await tickUntil(r, "the report on the feed", () => feedText(store).includes("[digest] reply:tick"));
    expect(processRow(store, "digest").failures ?? 0).toBe(0);
    await runCleanups();
  }, 20_000);

  // A program that returns before it ever calls next() — a generator, a
  // function never called — fails, with what a process program looks like,
  // rather than ending as if it had finished.
  it("fails a program that never waits", async () => {
    const { openTestStore } = await import("../memory/helpers.test.js");
    const store = await openTestStore();
    const r = new StandingRunner(store, 1, 2);
    r.setSessions(new (await import("./live_harness.test.js")).fakeSessions());
    registerCleanup(() => r.stopLive());
    expect(livePrograms["gen"]).toBeDefined();
    store.processUpsertDefinition({
      id: "gen",
      tool: "gen",
      mode: ProcessLive,
      session_id: "gen",
      owner: true,
      state: "",
    } as Process);
    store.processSetState("gen", ProcessRunning);
    await r.tickLive(undefined);
    await eventually("the failure recorded", () => (store.processGet("gen")[0].failures ?? 0) > 0);
    expect(store.processGet("gen")[0].last_error ?? "").toContain("without calling next()");
    await runCleanups();
  }, 20_000);
});

void ({} as unknown as { store: Store; s: fakeSessions });
