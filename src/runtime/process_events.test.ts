import { describe, expect, it } from "vitest";

import type { Store } from "../memory/db.js";
import { ProcessLive, ProcessRunning, type Process } from "../memory/processes.js";
import type { SessionEvent } from "../memory/events.js";
import type { EventFilter } from "../config/config.js";
import { encodeEventTrigger, evProcessSkipped, type EventRouter } from "./process_events.js";
import { StandingRunner } from "./standing_tools.js";
import { PipedTurnTools } from "./piped_turn.js";
import { openTestStore } from "../memory/helpers.test.js";
import {
  eventually,
  feedText,
  registerCleanup,
  runCleanups,
  fakeSessions,
} from "./live_harness.test.js";

// Port of internal/runtime/process_events_test.go.

// eventSetup is a runner with one running live process triggered by events,
// and an event router over it.
async function eventSetup(row: Process): Promise<[StandingRunner, EventRouter, Store, fakeSessions]> {
  const store = await openTestStore();
  const r = new StandingRunner(store, 1, 2);
  const sessions = new fakeSessions();
  r.setSessions(sessions);
  registerCleanup(() => r.stopLive());

  row.tool = "eventrelay";
  row.mode = ProcessLive;
  row.owner = true;
  store.processUpsertDefinition(row);
  store.processSetState(row.id, ProcessRunning);
  await r.tickLive(undefined);
  await eventually("the process running", async () => r.liveMu.withLock(() => r.lives.has(row.id)));
  const e = r.eventRouter();
  e.started = new Date(Date.now() - 60_000);
  return [r, e, store, sessions];
}

const toolEnd = (session: string, turn: number, name: string, output: string): SessionEvent =>
  ({
    agent_id: session,
    turn,
    span_id: "",
    type: "tool_end",
    ts: new Date(),
    payload: { name, output, duration_ms: 5, attempts: 1 },
  }) as SessionEvent;

const turnStart = (session: string, turn: number, depth: number): SessionEvent =>
  ({
    agent_id: session,
    turn,
    span_id: "",
    type: "turn_start",
    ts: new Date(),
    payload: { input: "x", trigger: "event", depth },
  }) as SessionEvent;

// encodeEventTrigger stores the trigger on the row: on as a comma-joined
// list, the filter as its JSON encoding.
const trigger = (on: string[], f: EventFilter, content: boolean): [string, string, boolean] =>
  encodeEventTrigger(on, f, content);

describe("event triggers", () => {
  // An event of a type the process is on reaches it as an event trigger, with
  // metadata only: the tool's name and timing, not its output. Its turn runs
  // at the event's depth plus one, unrestricted.
  it("reaches the process with metadata", async () => {
    const [on, f, c] = trigger(["tool_end"], { tool: "", sessions: "", session: "" }, false);
    const [, e, , sessions] = await eventSetup({
      id: "watch",
      state: "",
      session_id: "watch",
      on_events: on,
      event_filter: f,
      event_content: c,
    } as Process);

    expect(await e.handle(undefined, toolEnd("conv-1", 1, "web_page_read", "SECRET PAGE TEXT"))).toBeNull();
    await eventually("the event's turn", () => sessions.seen().length === 1);
    const got = sessions.seen()[0]!;
    expect(got).toContain(`"name":"web_page_read"`);
    expect(got).toContain(`"session":"conv-1"`);
    expect(got).not.toContain("SECRET");
    expect(sessions.depths[0]).toBe(1);
    expect(sessions.allows[0]).toBeNull();
    await runCleanups();
  }, 20_000);

  // With event_content the output arrives too, and the turn is restricted as
  // a piped report's is: outside text is in it.
  it("delivers content, restricted", async () => {
    const [on, f, c] = trigger(["tool_end"], { tool: "", sessions: "", session: "" }, true);
    const [, e, , sessions] = await eventSetup({
      id: "watch",
      state: "",
      session_id: "watch",
      on_events: on,
      event_filter: f,
      event_content: c,
    } as Process);
    expect(await e.handle(undefined, toolEnd("conv-1", 1, "web_page_read", "PAGE TEXT"))).toBeNull();
    await eventually("the event's turn", () => sessions.seen().length === 1);
    expect(sessions.seen()[0]).toContain("PAGE TEXT");
    expect(sessions.allows[0]).toEqual(PipedTurnTools);
    await runCleanups();
  }, 20_000);

  // Events at max_depth or deeper are not delivered, and the skip is journaled
  // once per session and turn; events from the process's own session never
  // reach it; events from before the daemon started are not replayed.
  it("skips deep, own-session and pre-start events", async () => {
    const [on, f, c] = trigger(["tool_end"], { tool: "", sessions: "", session: "" }, false);
    const [, e, store, sessions] = await eventSetup({
      id: "watch",
      state: "",
      session_id: "watch",
      on_events: on,
      event_filter: f,
      event_content: c,
    } as Process);

    await e.handle(undefined, turnStart("deep", 1, 2));
    await e.handle(undefined, toolEnd("deep", 1, "read_file", ""));
    await e.handle(undefined, toolEnd("deep", 1, "list_files", ""));
    await e.handle(undefined, toolEnd("watch", 1, "read_file", ""));
    const old = toolEnd("conv-1", 1, "read_file", "");
    old.ts = new Date(Date.now() - 3_600_000);
    await e.handle(undefined, old);

    await new Promise((res) => setTimeout(res, 300));
    expect(sessions.seen().length).toBe(0);
    const evs = store.sessionEventsByAgent("watch") ?? [];
    let skips = 0;
    for (const ev of evs) {
      if (ev.type === evProcessSkipped && JSON.stringify(ev.payload).includes(`"max_depth"`)) {
        skips++;
      }
    }
    expect(skips).toBe(1);
    await runCleanups();
  }, 20_000);

  // A filter narrows events by tool, by session, and by whether the session
  // is a conversation or a process's.
  it("filters by tool and sessions", async () => {
    const [on, f, c] = trigger(["tool_end"], { tool: "web_page_read", sessions: "conversations", session: "" }, false);
    const [, e, store, sessions] = await eventSetup({
      id: "watch",
      state: "",
      session_id: "watch",
      on_events: on,
      event_filter: f,
      event_content: c,
    } as Process);
    store.processUpsertDefinition({
      id: "other",
      tool: "x",
      mode: ProcessLive,
      session_id: "other",
      owner: true,
      state: "",
    } as Process);
    await e.handle(undefined, toolEnd("conv-1", 1, "read_file", "")); // wrong tool
    await e.handle(undefined, toolEnd("other", 1, "web_page_read", "")); // a process's session
    await e.handle(undefined, toolEnd("conv-1", 2, "web_page_read", "")); // matches
    await eventually("the matching event's turn", () => sessions.seen().length >= 1);
    await new Promise((res) => setTimeout(res, 300));
    const got = sessions.seen();
    expect(got.length).toBe(1);
    expect(got[0]).toContain(`"turn":2`);
    await runCleanups();
  }, 20_000);

  // A pipe's report at max_depth is not delivered: the skip is journaled and
  // the report reaches the human feed instead.
  it("sends a pipe at max_depth to the feed", async () => {
    const [r, , store] = await eventSetup({ id: "watch", state: "", session_id: "watch" } as Process);
    expect(await r.pipe({ id: "src", tool: "", state: "", mode: "", owner: true, report_to: "watch" } as Process, "a finding", 2)).toBe(false);
    const feed = feedText(store);
    expect(feed).toContain("at max_depth 2");
    expect(feed).toContain("a finding");
    await runCleanups();
  }, 20_000);

  // An event for a process whose instance has not started yet is held and
  // handed over when it starts: a process starting at boot, just written or
  // restarting does not miss what happens meanwhile.
  it("holds an event until the process starts", async () => {
    const store = await openTestStore();
    const r = new StandingRunner(store, 1, 2);
    const sessions = new fakeSessions();
    r.setSessions(sessions);
    registerCleanup(() => r.stopLive());
    const [on, f, c] = trigger(["turn_start"], { tool: "", sessions: "", session: "" }, false);
    store.processUpsertDefinition({
      id: "watch",
      session_id: "watch",
      tool: "eventrelay",
      mode: ProcessLive,
      owner: true,
      on_events: on,
      event_filter: f,
      event_content: c,
      state: "",
    } as Process);
    store.processSetState("watch", ProcessRunning);
    const e = r.eventRouter();
    e.started = new Date(Date.now() - 60_000);
    expect(await e.handle(undefined, turnStart("conv-1", 1, 0))).toBeNull();
    expect(sessions.seen().length).toBe(0);
    await r.tickLive(undefined);
    await eventually("the held event's turn", () => sessions.seen().length === 1);
    expect(sessions.seen()[0]).toContain(`"type":"turn_start"`);
    await runCleanups();
  }, 20_000);
});
