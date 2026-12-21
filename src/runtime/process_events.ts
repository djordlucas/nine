// Port of internal/runtime/process_events.go.

import type { Store } from "../memory/db.js";
import { type Process, ProcessRunning, ProcessFailing } from "../memory/processes.js";
import type { SessionEvent } from "../memory/events.js";
import { type EventFilter, EventTypes, DefaultMaxDepth } from "../config/index.js";
import { StandingRunner } from "./standing_tools.js";
import { liveTriggerQueue } from "./process_live.js";
import { journalTransition } from "./standing_observe.js";
import type { Trigger } from "./liveprog.js";
import { patchClass } from "../util/patch.js";

// Journal event type of a delivery skipped for its depth or its source.
export const evProcessSkipped = "process_skipped";

// evSQLWrite journals a process's writes to the database: kinds and tables.
export const evSQLWrite = "sql_write";

// rfc3339 renders d as Go's time.RFC3339 (UTC, second precision, no fraction):
// Date#toISOString is always UTC but millisecond-precision. A NaN date is Go's
// zero time, which toISOString cannot render.
export function rfc3339(d: Date): string {
  if (Number.isNaN(d.getTime())) return "0001-01-01T00:00:00Z";
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

declare module "./standing_tools.js" {
  interface StandingRunner {
    setMaxDepth(n: number): void;
    maxDepthOrDefault(): number;
    deliverEvent(id: string, t: Trigger): Promise<boolean>;
    eventRouter(): EventRouter;
  }
}

// setMaxDepth sets [processes] max_depth; <= 0 is the default.
patchClass(() => StandingRunner, "setMaxDepth", function (this: StandingRunner, n: number): void {
  if (this != null) {
    this.maxDepth = n;
  }
});

patchClass(() => StandingRunner, "maxDepthOrDefault", function (this: StandingRunner,): number {
  if (this.maxDepth > 0) return this.maxDepth;
  return DefaultMaxDepth;
});

// encodeEventTrigger stores a process's event trigger on its row.
export function encodeEventTrigger(on: string[] | null, f: EventFilter, content: boolean): [string, string, boolean] {
  if (on == null || on.length === 0) return ["", "", false];
  let filter = "";
  // Go compares f != (config.EventFilter{}); EventFilter's json fields are all
  // omitempty, so marshal only the set fields, in struct order (tool, sessions,
  // session).
  if (f.tool !== "" || f.sessions !== "" || f.session !== "") {
    const fObj: Record<string, string> = {};
    if (f.tool !== "") fObj.tool = f.tool;
    if (f.sessions !== "") fObj.sessions = f.sessions;
    if (f.session !== "") fObj.session = f.session;
    filter = JSON.stringify(fObj);
  }
  return [on.join(","), filter, content];
}

// decodeEventTrigger reads a process's event trigger back from its row.
export function decodeEventTrigger(on: string, filter: string): [string[], EventFilter] {
  let types: string[] = [];
  if (on !== "") {
    types = on.split(",");
  }
  let f: EventFilter = { tool: "", sessions: "", session: "" };
  if (filter !== "") {
    try {
      f = { ...f, ...(JSON.parse(filter) as Partial<EventFilter>) };
    } catch {
      // written by encodeEventTrigger
    }
  }
  return [types, f];
}

// contentKeys are the payload fields that carry content — what a tool was
// given and returned, what a turn was asked and answered, a sub-agent's task,
// a report's text. An event delivers them only to a process with
// event_content; every other field is metadata.
export const contentKeys = ["input", "output", "result", "task", "text"];

// EventRouter delivers journal events to the live processes they trigger
// (adr/process-sessions.md §7). It is a journal subscriber: it reads events in
// order from a durable cursor, off the turn path.
//
// Lineage: a turn's depth is journaled on its turn_start, and every event of
// that turn has it; a conversation's is 0. No process is triggered by an event
// at [processes] max_depth or more, and the skip is journaled. A process is
// never triggered by an event from its own session.
export class EventRouter {
  r: StandingRunner;
  started: Date;
  // depths is each session's turn depths, from their turn_start events.
  depths: Map<string, Map<number, number>>;
  // skipped dedupes depth-skip journal entries per process, session and turn,
  // so a deep turn's many events journal one skip each.
  skipped: Map<string, boolean>;

  constructor(r: StandingRunner) {
    this.r = r;
    this.started = new Date();
    this.depths = new Map();
    this.skipped = new Map();
  }

  // id is the subscriber's durable cursor key.
  id(): string {
    return "process-events";
  }

  // types are the event types a process may be triggered by.
  types(): string[] {
    return EventTypes;
  }

  // handle routes one event. Events from before the daemon started are not
  // delivered: a process reacts to what happens while it runs, and replaying the
  // journal's history at boot would trigger it on all of it.
  async handle(_signal: AbortSignal | undefined, ev: SessionEvent): Promise<Error | null> {
    if (ev.ts == null || ev.ts.getTime() < this.started.getTime()) return null;
    if (ev.type === "turn_start") {
      let depth = 0; // a missing depth is 0
      const p = ev.payload;
      if (p != null && typeof p === "object" && typeof (p as { depth?: unknown }).depth === "number") {
        depth = (p as { depth: number }).depth;
      }
      let m = this.depths.get(ev.agent_id);
      if (m == null) {
        m = new Map();
        this.depths.set(ev.agent_id, m);
      }
      m.set(ev.turn ?? 0, depth);
    }
    let depth = this.depths.get(ev.agent_id)?.get(ev.turn ?? 0) ?? 0;
    if (ev.type.startsWith("process_") || ev.type.startsWith("standing_")) {
      // A process's own transitions are journaled outside any turn; they are a
      // process's events, one deep.
      depth = Math.max(depth, 1);
    }

    // The processes that should be running, from the store rather than from
    // the instances already up: one that is starting — at boot, just written,
    // after a restart — receives the event when it starts (holdEvent).
    const r = this.r;
    let rows: Process[] | null;
    try {
      rows = r.store.processesLive();
    } catch (err) {
      return err instanceof Error ? err : new Error(String(err));
    }
    for (const row of rows ?? []) {
      if (row.on_events == null || row.on_events === "") continue;
      if (row.state !== ProcessRunning && row.state !== ProcessFailing) continue;
      const [on, filter] = decodeEventTrigger(row.on_events, row.event_filter ?? "");
      if (!on.includes(ev.type) || ev.agent_id === row.session_id || ev.agent_id === row.id) continue;
      if (!this.matches(filter, ev)) continue;
      const max = r.maxDepthOrDefault();
      if (depth >= max) {
        const key = `${row.id}|${ev.agent_id}|${ev.turn ?? 0}`;
        if (!this.skipped.get(key)) {
          this.skipped.set(key, true);
          journalTransition(r.store, row.id, evProcessSkipped, {
            event: ev.type,
            session: ev.agent_id,
            turn: ev.turn,
            depth,
            max_depth: max,
            reason: "max_depth",
          });
        }
        continue;
      }
      const t: Trigger = {
        kind: "event",
        at: ev.ts,
        from: ev.agent_id,
        depth,
        event: eventPayload(ev, row.event_content ?? false),
        // Content is text from elsewhere; a turn it starts is restricted as a
        // piped report's is.
        piped: row.event_content ?? false,
      };
      if (!(await r.deliverEvent(row.id, t))) {
        journalTransition(r.store, row.id, evProcessSkipped, {
          event: ev.type,
          session: ev.agent_id,
          turn: ev.turn,
          reason: "busy",
        });
      }
    }
    return null;
  }

  // matches applies a process's event filter.
  matches(f: EventFilter, ev: SessionEvent): boolean {
    if (f.session !== "" && ev.agent_id !== f.session) return false;
    if (f.tool !== "") {
      let name = "";
      const p = ev.payload;
      if (p != null && typeof p === "object" && typeof (p as { name?: unknown }).name === "string") {
        name = (p as { name: string }).name;
      }
      if (name !== f.tool) return false;
    }
    switch (f.sessions) {
      case "conversations":
        return !this.isProcessSession(ev.agent_id);
      case "processes":
        return this.isProcessSession(ev.agent_id);
    }
    return true;
  }

  // isProcessSession reports whether a session is one a process drives, or a
  // process's own transitions.
  isProcessSession(id: string): boolean {
    try {
      const [_p, ok] = this.r.store.processGet(id);
      if (ok) return true;
      const procs = this.r.store.processesOfSession(id);
      return procs != null && procs.length > 0;
    } catch {
      return false;
    }
  }
}

// eventRouter is the subscriber EventRouter() returns.
patchClass(() => StandingRunner, "eventRouter", function (this: StandingRunner,): EventRouter {
  return new EventRouter(this);
});

// deliverEvent gives a running process an event trigger, or holds it for one
// whose instance has not started yet; startLive hands held events over. It
// reports false when the process has no room, up to liveTriggerQueue either way.
patchClass(() => StandingRunner, "deliverEvent", async function (this: StandingRunner, id: string, t: Trigger): Promise<boolean> {
  return this.liveMu.withLock(() => {
    const lp = this.lives.get(id);
    if (lp != null) {
      return lp.offerEvent(t);
    }
    if (this.heldEvents == null) {
      this.heldEvents = new Map();
    }
    const held = this.heldEvents.get(id) ?? [];
    if (held.length >= liveTriggerQueue) {
      return false;
    }
    held.push(t);
    this.heldEvents.set(id, held);
    return true;
  });
});

// eventPayload is what a process receives for ev: its type, session, turn and
// time, and its payload, without the content fields unless content is set.
export function eventPayload(ev: SessionEvent, content: boolean): unknown {
  let data: Record<string, unknown> | null = null;
  const p = ev.payload;
  const asObj = (v: unknown): Record<string, unknown> | null =>
    v != null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  if (typeof p === "string") {
    try {
      data = asObj(JSON.parse(p));
    } catch {
      data = null; // Go leaves the map nil when unmarshal fails
    }
  } else {
    data = asObj(p);
  }
  if (data != null && !content) {
    for (const k of contentKeys) {
      delete data[k];
    }
  }
  // Go returns json.RawMessage: the trigger's event crosses to the program as
  // JSON text, not a live object.
  return JSON.stringify({
    type: ev.type,
    session: ev.agent_id,
    turn: ev.turn,
    at: rfc3339(ev.ts ?? new Date(NaN)), // Go: ev.TS.UTC().Format(time.RFC3339)
    data,
  });
}
