import { log } from "../util/logger.js";
import type { SessionEvent } from "../memory/events.js";
import { newSubscription, type Store as subscribeStore, type Subscription } from "../subscribe/subscribe.js";
import { supervisorStallLimit } from "./agents.js";

// EventKind identifies the type of supervisor event.
export type EventKind = string;

export const EventAgentCompletes: EventKind = "agent_completes";
export const EventGoalStalls: EventKind = "goal_stalls";
export const EventGapReported: EventKind = "gap_reported";
export const EventPluginCrashed: EventKind = "plugin_crashed";

// supervisorEventType is the session_events type under which supervisor
// (control-plane) events are journaled. They carry the kind in span_id and the
// full detail in the payload, so they are durable, ordered, inspectable via
// `nine trace`, and consumable by the supervisor as a journal subscriber.
const supervisorEventType = "supervisor";

// supervisorSubscriberID is the durable cursor key for the supervisor's own
// consumption of its events.
const supervisorSubscriberID = "supervisor";

// Event is a notification posted to the supervisor. Internal struct, so fields
// are camelCase.
export interface Event {
  kind: EventKind;
  agentID: string;
  payload: string; // free-form detail (description, error message, etc.)
}

// SupervisorStore is the journal surface the supervisor needs: durable append
// for the producer side, plus the cursor-based read surface (subscribe.Store)
// for the consumer side. *memory.Store satisfies it.
export interface SupervisorStore extends subscribeStore {
  sessionEventsAppend(evs: SessionEvent[]): void;
}

// Supervisor receives control-plane events from agent runners and handles them.
// Events are durably journaled on Post (no longer dropped or lost on restart)
// and consumed via a cursor-backed subscription over that journal, so a reaction
// that was pending when the daemon stopped is picked up on the next boot.
export class Supervisor {
  store: SupervisorStore | null = null;
  sub: Subscription | null = null;
  // onPost, when set, runs after each journaled event — assembly wires it to
  // the daemon's journal bell so journal followers (e.g. a supervisor-worker
  // child, adr/agent-processes.md P4) wake on supervisor events too.
  onPost: (() => void) | null = null;
  // reactions are the supervisor's side effects on consumed events, wired in
  // Assemble. Zero value leaves every event log-only.
  reactions: Reactions = {};

  // Attach wires the journal the supervisor persists to and consumes from. Must be
  // called before Run. Idempotent-safe to call once at startup.
  attach(store: SupervisorStore): void {
    this.store = store;
    this.sub = newSubscription(store, this);
  }

  // SetOnPost registers a hook run after each journaled supervisor event.
  setOnPost(fn: () => void): void {
    this.onPost = fn;
  }

  // SetReactions wires the supervisor's reactions to consumed events.
  setReactions(r: Reactions): void {
    this.reactions = r;
  }

  // Post durably journals a control-plane event and wakes the consumer. Unlike the
  // former in-memory bus it does not drop under load — a supervisor event is
  // control-plane state, so it commits synchronously before returning. A nil store
  // (unattached, tests) makes it a no-op.
  post(e: Event): void {
    if (this.store === null) {
      return;
    }
    const payload = JSON.stringify(supervisorPayloadOf(e));
    const ev: SessionEvent = {
      agent_id: e.agentID,
      turn: 0,
      span_id: e.kind,
      type: supervisorEventType,
      payload, // raw JSON text, like Go's json.RawMessage
    };
    try {
      this.store.sessionEventsAppend([ev]);
    } catch (err) {
      log.warn("supervisor event persist failed", "kind", e.kind, "agent_id", e.agentID, "err", err);
      return;
    }
    if (this.sub !== null) {
      this.sub.notify();
    }
    if (this.onPost !== null) {
      this.onPost();
    }
  }

  // Run consumes journaled supervisor events until the signal aborts, resuming from
  // the durable cursor on start. Call in a goroutine (fire-and-forget). A no-op if
  // unattached.
  async run(signal: AbortSignal | undefined): Promise<void> {
    if (this.sub === null) {
      await new Promise<void>((resolve) => {
        if (signal?.aborted) {
          resolve();
          return;
        }
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return;
    }
    await this.sub.run(signal);
  }

  // --- subscribe.Handler: the supervisor consumes its own journaled events ---

  id(): string {
    return supervisorSubscriberID;
  }

  types(): string[] {
    return [supervisorEventType];
  }

  handle(_signal: AbortSignal | undefined, ev: SessionEvent): Error | null {
    let p: supervisorPayload;
    try {
      p = parsePayload(ev.payload) as supervisorPayload;
    } catch (err) {
      return err as Error;
    }
    this.handleEvent(ev.seq ?? 0, { kind: p.kind, agentID: p.agent_id ?? "", payload: p.payload ?? "" });
    return null;
  }

  handleEvent(seq: number, e: Event): void {
    log.info("supervisor event", "kind", e.kind, "agent_id", e.agentID, "payload", e.payload);

    // The journal seq is the dedup key: at-least-once redelivery of the same
    // event (R-SUP.1) must not post a second operator notification.
    const dedupKey = `supervisor-${seq}`;

    switch (e.kind) {
      case EventGoalStalls: {
        let msg = `goal ${e.agentID} stalled: ${supervisorStallLimit} turns without a tool call`;
        if (this.reactions.pauseGoal != null) {
          try {
            this.reactions.pauseGoal(e.agentID);
            msg += " — paused";
          } catch (err) {
            log.info("supervisor: goal not paused", "agent_id", e.agentID, "err", err);
          }
        }
        this.notify(dedupKey, e.agentID, msg);
        break;
      }
      case EventGapReported:
        this.notify(dedupKey, e.agentID, `agent ${e.agentID} reported a capability gap: ${e.payload}`);
        break;
      case EventAgentCompletes:
        // Liveness bookkeeping stays log-only (never the operator feed), but
        // the per-session reflection hook rides on it.
        if (this.reactions.onAgentCompletes != null) {
          this.reactions.onAgentCompletes(e.agentID);
        }
        break;
      case EventPluginCrashed:
        // A plugin subprocess exited unexpectedly. Logged above; recovery
        // (restart from the existing binary) is left to the plugin manager.
        break;
    }
  }

  private notify(dedupKey: string, agentID: string, text: string): void {
    if (this.reactions.notify != null) {
      this.reactions.notify(dedupKey, agentID, text);
    }
  }
}

// supervisorPayload is the JSON body of a journaled supervisor event. Wire
// type: property names are the json tag names.
export interface supervisorPayload {
  kind: EventKind;
  agent_id?: string;
  payload?: string;
}

function supervisorPayloadOf(e: Event): supervisorPayload {
  return { kind: e.kind, agent_id: e.agentID, payload: e.payload };
}

// parsePayload reads a stored journal payload back (the memory port returns the
// parsed value; a raw string is parsed here if it did not parse there).
function parsePayload(raw: unknown): unknown {
  if (typeof raw === "string") {
    return JSON.parse(raw);
  }
  return raw;
}

// Reactions are the supervisor's actions on the events it consumes
// (spec/contracts/supervisor.md R-SUP.3). Undefined fields leave that event
// log-only. Reactions must be idempotent (R-SUP.1 delivery is at-least-once):
// Notify's dedupKey is the journal seq of the event, so a redelivered event
// posts to the feed once.
export interface Reactions {
  // notify posts to the human-facing operator feed, attributed to agentID.
  notify?: (dedupKey: string, agentID: string, text: string) => void;
  // pauseGoal pauses the goal owning agentID (for a goal session the session
  // ID is the goal ID) and wakes the process runner so the pause applies now.
  // An error (agentID is not a goal) is logged; the event is still logged.
  pauseGoal?: (agentID: string) => void;
  // onAgentCompletes fires after a top-level session's turn. Reflection is
  // driven from here: per session, as a child agent (adr/wasm-agents.md).
  onAgentCompletes?: (agentID: string) => void;
}

// NewSupervisor creates a Supervisor. bufSize is retained for call-site
// compatibility and no longer used — durability is the journal's, not an
// in-memory buffer's. Call Attach to wire the journal before Run/Post do
// anything; without it the supervisor is inert (used by wiring-only tests).
export function newSupervisor(bufSize: number): Supervisor {
  void bufSize;
  return new Supervisor();
}
