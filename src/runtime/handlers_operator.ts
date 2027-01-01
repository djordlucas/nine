// Ported from internal/runtime/handlers_operator.go.
//
// This file holds the operator verbs added so the HTTP API can reach what the
// CLI reaches by opening the store directly (spec/contracts/api.md API-A-1
// forbids the API process that shortcut): the skill catalog, goal create and
// delete, a session's transcript and journal, and a live watch of a session.
//
// Go methods on *Daemon are ported as exported functions taking the daemon as
// their first argument — the shape daemon.ts's dispatch calls them in:
// handleSkillGet(d, enc, name), await watch(d, signal, conn, enc, id), etc.
//
// Store calls that Go reports as errors throw here (better-sqlite3 is
// synchronous and throws), so each call site the Go code guards with
// `if err != nil` is wrapped in try/catch and answered with NewErrorMsg.

import type { Socket } from "node:net";

import { parseCadence } from "../cron/cadence.js";
import { EvGoalUpdated } from "../memory/journal_state.js";
import { goalProcessID } from "./goal_session.js";
import type { SessionEvent } from "../memory/events.js";
import type { Goal } from "../memory/goals.js";
import { SkillSourceAgent, skillSourceImmutable, type Skill } from "../memory/skills.js";
import { newID } from "../memory/workflows.js";
import * as protocol from "../protocol/index.js";
import { log } from "../util/logger.js";
import type { AgentWorker } from "./agent_worker.js";
import { Daemon, type MsgEncoder } from "./daemon.js";
import { attach } from "./handlers.js";
import { patchClass } from "../util/patch.js";

// sessionKnown and watch are also attached to the Daemon class (augmentation +
// prototype assignment) for method-style call sites; daemon.ts dispatch calls
// the standalone functions below.
declare module "./daemon.js" {
  interface Daemon {
    handleSkillGet(enc: MsgEncoder, name: string): void;
    handleListSkills(enc: MsgEncoder): void;
    handleGoalCreate(signal: AbortSignal | undefined, enc: MsgEncoder, r: protocol.GoalCreateReq): Promise<void>;
    handleGoalDelete(signal: AbortSignal | undefined, enc: MsgEncoder, id: string): Promise<void>;
    handleGoalSetStatus(enc: MsgEncoder, r: protocol.GoalSetStatusReq): void;
    handleGoalUpdate(signal: AbortSignal | undefined, enc: MsgEncoder, r: protocol.GoalUpdateReq): Promise<void>;
    sessionKnown(id: string, events: number): Promise<boolean>;
    handleSessionHistory(enc: MsgEncoder, agentID: string): Promise<void>;
    handleSessionEvents(enc: MsgEncoder, agentID: string, turn: number): Promise<void>;
    watch(signal: AbortSignal | undefined, conn: Socket, enc: MsgEncoder, agentID: string): Promise<void>;
    handleSkillCreate(enc: MsgEncoder, r: protocol.SkillCreateReq): void;
    handleSkillUpdate(enc: MsgEncoder, id: string, payload: Record<string, unknown>): void;
    handleSkillDelete(enc: MsgEncoder, id: string): void;
    handleMemorySet(enc: MsgEncoder, key: string, value: string): void;
    handleMemoryDelete(enc: MsgEncoder, key: string): void;
  }
}

// errMsg renders a thrown value the way Go's err.Error() / %v does.
export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// replyErr encodes err as an error message, the way the Go handlers do with
// enc.Encode(protocol.NewErrorMsg(err.Error())).
function replyErr(enc: MsgEncoder, err: unknown): void {
  enc.encode(protocol.newErrorMsg(errMsg(err)));
}

// operatorGoalOrigin is the goals.parent_type of a top-level goal an operator
// created over the wire. It sits beside "conversation" (created by an agent's
// goal_create) and "config" (seeded from [[agent]]), so the reconciler, which
// touches only "config" goals, leaves these alone.
const operatorGoalOrigin = "operator";

// ConfigGoalOrigin is the goals.parent_type marking a goal seeded from a
// [[agent]] config block rather than a conversation. The boot reconciler touches
// only these (adr/predefined-agents-design.md §3.3), and deleting one over the
// wire is refused, since the next boot would re-seed it.
export const ConfigGoalOrigin = "config";

// watchBuffer bounds the events queued for one watcher. A watcher that falls
// this far behind loses events rather than stalling the session's turn.
const watchBuffer = 1024;

// dropQueue is a Go buffered channel with select-default send semantics
// (trySend drops when the buffer is full), for the watch feed where Go writes
// `select { case events <- m: default: }`.
class dropQueue<T> {
  private fifo: T[] = [];
  private waiters: Array<(v: IteratorResult<T>) => void> = [];
  private closed = false;

  constructor(private readonly capacity: number) {}

  trySend(v: T): boolean {
    if (this.closed) return false;
    const w = this.waiters.shift();
    if (w !== undefined) {
      w({ value: v, done: false });
      return true;
    }
    if (this.fifo.length < this.capacity) {
      this.fifo.push(v);
      return true;
    }
    return false;
  }

  recv(): Promise<IteratorResult<T>> {
    if (this.fifo.length > 0) {
      return Promise.resolve({ value: this.fifo.shift() as T, done: false });
    }
    if (this.closed) return Promise.resolve({ value: undefined as T, done: true });
    return new Promise((resolve) => this.waiters.push(resolve));
  }
}

// handleSkillGet returns one skill with its body, for an operator reading it.
export function handleSkillGet(d: Daemon, enc: MsgEncoder, name: string): void {
  const store = d.store;
  if (store == null) {
    enc.encode(protocol.newErrorMsg("skills not available"));
    return;
  }
  let sk: Skill, found: boolean;
  try {
    [sk, found] = store.skillGet(name);
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  if (!found) {
    enc.encode(protocol.newErrorMsg(`skill ${name} not found`));
    return;
  }
  const tags = sk.tags ?? [];
  const data = JSON.stringify({
    name: sk.name,
    description: sk.description,
    tags,
    source: sk.source,
    content: sk.content ?? "", // Go: Content is a plain string, "" when unset
  } satisfies protocol.SkillDetail);
  enc.encode(protocol.newTextMsg(protocol.TypeSkillGet, data));
}

export function handleListSkills(d: Daemon, enc: MsgEncoder): void {
  const store = d.store;
  if (store == null) {
    enc.encode(protocol.newTextMsg(protocol.TypeListSkills, `{"skills":[]}`));
    return;
  }
  let rows: Skill[];
  try {
    rows = store.skillList();
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  const out = rows.map(
    (sk): protocol.SkillInfo => ({
      name: sk.name,
      description: sk.description,
      tags: sk.tags ?? [],
      source: sk.source,
    }),
  );
  enc.encode(protocol.newTextMsg(protocol.TypeListSkills, JSON.stringify({ skills: out })));
}

// handleGoalCreate creates a goal on the operator's behalf.
//
// The agent tool goal_create is gated behind a role's Delegates flag because it
// decides which *agents* may start background work. An operator is not an
// agent: they reach the daemon through its socket, as `nine` and the
// authenticated HTTP API do, with the same standing as a [[agent]] block in
// nine.toml. So this verb is not role-gated — it runs the same steps the tool
// runs, recording the goal and, for a top-level goal, spawning its pursue
// session.
export async function handleGoalCreate(
  d: Daemon,
  signal: AbortSignal | undefined,
  enc: MsgEncoder,
  r: protocol.GoalCreateReq,
): Promise<void> {
  const store = d.store;
  if (store == null) {
    enc.encode(protocol.newErrorMsg("goals not available"));
    return;
  }
  let parentType = operatorGoalOrigin;
  if (r.role !== "" && !d.knownRole(r.role)) {
    enc.encode(protocol.newErrorMsg(`unknown role ${JSON.stringify(r.role)} (roles_list shows the registry)`));
    return;
  }
  if (r.schedule !== "") {
    if (r.parentID !== "") {
      enc.encode(
        protocol.newErrorMsg("only a top-level goal recurs; a sub-goal is worked on in its parent's runs"),
      );
      return;
    }
    try {
      parseCadence(r.schedule);
    } catch (err) {
      replyErr(enc, err);
      return;
    }
  }
  if (r.parentID !== "") {
    let parent: Goal | null;
    try {
      parent = store.goalGet(r.parentID);
    } catch (err) {
      replyErr(enc, err);
      return;
    }
    if (parent == null) {
      enc.encode(protocol.newErrorMsg(`parent goal ${r.parentID} not found`));
      return;
    }
    parentType = "goal";
  }

  const id = newID();
  try {
    store.goalCreate(id, r.description, r.parentID, parentType);
  } catch (err) {
    replyErr(enc, err);
    return;
  }

  let pursue = "none";
  if (r.parentID === "") {
    let spawned: boolean;
    try {
      spawned = await d.spawnGoalSession(signal, id, r.schedule, r.role);
    } catch (err) {
      // A top-level goal is a promise that something pursues it. Leaving
      // the row behind would make an unattended goal look like a slot-cap
      // outcome, so undo it and report the failure instead.
      try {
        store.goalDelete(id);
      } catch (derr) {
        log.warn("goal create: rollback failed", "id", id, "err", errMsg(derr));
      }
      enc.encode(protocol.newErrorMsg("start pursue session: " + errMsg(err)));
      return;
    }
    pursue = spawned ? "spawned" : "limit_reached";
  }

  let g: Goal | null;
  try {
    g = store.goalGet(id);
  } catch (err) {
    enc.encode(protocol.newErrorMsg(`read back goal ${id}: ${errMsg(err)}`));
    return;
  }
  if (g == null) {
    enc.encode(protocol.newErrorMsg(`read back goal ${id}: <nil>`));
    return;
  }
  const data = JSON.stringify({ goal: g, pursue_session: pursue } satisfies protocol.GoalCreateResult);
  log.info("goal created by operator", "id", id, "parent_id", r.parentID, "pursue_session", pursue);
  enc.encode(protocol.newTextMsg(protocol.TypeGoalCreate, data));
}

// handleGoalDelete deletes a goal and its sub-goals and stops the goal's pursue
// session. The session is stopped, not erased: its transcript and journal stay
// readable, and the retention reaper takes them once the session is abandoned.
export async function handleGoalDelete(
  d: Daemon,
  signal: AbortSignal | undefined,
  enc: MsgEncoder,
  id: string,
): Promise<void> {
  const store = d.store;
  if (store == null) {
    enc.encode(protocol.newErrorMsg("goals not available"));
    return;
  }
  let g: Goal | null;
  try {
    g = store.goalGet(id);
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  if (g == null) {
    enc.encode(protocol.newErrorMsg(`goal ${id} not found`));
    return;
  }
  if (g.parent_type === ConfigGoalOrigin) {
    const msg =
      `goal ${id} is declared by an [[agent]] block in nine.toml ` +
      "and would be re-created at the next boot; remove the block instead";
    enc.encode(protocol.newErrorMsg(protocol.ConflictPrefix + msg));
    return;
  }

  // Stop the session before removing the rows, so a turn in flight cannot
  // update a goal that is being deleted under it. Only a top-level goal has a
  // session; a sub-goal's id names none and this is a no-op for it.
  let running = false;
  await d.mu.withLock(() => {
    running = d.sessions[id] !== undefined;
  });
  // A goal session is its processes as much as its worker: the worker only
  // exists once the pursue process has taken a turn.
  if (!running && d.procs != null) {
    try {
      const procs = d.procs.processesOfSession(id) ?? [];
      if (procs.length > 0) running = true;
    } catch {
      // Go: `if procs, err := ...; err == nil && len(procs) > 0` — the error
      // is swallowed.
    }
  }
  try {
    await d.teardownStandingSession(signal, id);
  } catch (err) {
    replyErr(enc, err);
    return;
  }

  let deleted: string[] | null;
  try {
    deleted = store.goalDelete(id);
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  const deletedOut = deleted ?? [];
  log.info("goal deleted by operator", "id", id, "deleted", deletedOut, "session_stopped", running);
  const data = JSON.stringify({
    deleted: deletedOut,
    session_stopped: running,
  } satisfies protocol.GoalDeleteResult);
  enc.encode(protocol.newTextMsg(protocol.TypeGoalDelete, data));
}

// handleGoalSetStatus sets a goal's status on the operator's behalf. The
// status is the goal's only switch: the process runner stops a process bound
// to a goal that is no longer active and starts it again once the goal is
// (docs/processes.md), so pausing or resuming a goal here is how the operator
// stops or restarts the processes it drives.
export function handleGoalSetStatus(d: Daemon, enc: MsgEncoder, r: protocol.GoalSetStatusReq): void {
  const store = d.store;
  if (store == null) {
    enc.encode(protocol.newErrorMsg("goals not available"));
    return;
  }
  if (!protocol.GoalStatuses.includes(r.status)) {
    enc.encode(
      protocol.newErrorMsg(`status ${JSON.stringify(r.status)} is not one of ${protocol.GoalStatuses.join(", ")}`),
    );
    return;
  }
  let g: Goal | null;
  try {
    g = store.goalGet(r.id);
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  if (g == null) {
    enc.encode(protocol.newErrorMsg(`goal ${r.id} not found`));
    return;
  }
  try {
    store.goalUpdateStatus(r.id, r.status);
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  // Apply it to the goal's processes now rather than at the runner's tick.
  if (d.procWake != null) {
    d.procWake();
  }
  try {
    g = store.goalGet(r.id);
  } catch (err) {
    enc.encode(protocol.newErrorMsg(`read back goal ${r.id}: ${errMsg(err)}`));
    return;
  }
  if (g == null) {
    enc.encode(protocol.newErrorMsg(`read back goal ${r.id}: <nil>`));
    return;
  }
  log.info("goal status set by operator", "id", r.id, "status", r.status);
  enc.encode(protocol.newTextMsg(protocol.TypeGoalSetStatus, JSON.stringify(g)));
}

// handleGoalUpdate edits a goal on the operator's behalf: its description, and
// — for a top-level goal with a pursue process — the role that process runs
// under and the goal's recurring schedule. Empty fields are left unchanged.
export async function handleGoalUpdate(
  d: Daemon,
  signal: AbortSignal | undefined,
  enc: MsgEncoder,
  r: protocol.GoalUpdateReq,
): Promise<void> {
  const store = d.store;
  if (store == null) {
    enc.encode(protocol.newErrorMsg("goals not available"));
    return;
  }
  if (r.description === "" && r.schedule === "" && r.role === "") {
    enc.encode(protocol.newErrorMsg("goal update requires one of description, schedule, role"));
    return;
  }
  let g: Goal | null;
  try {
    g = store.goalGet(r.id);
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  if (g == null) {
    enc.encode(protocol.newErrorMsg(`goal ${r.id} not found`));
    return;
  }
  if (r.role !== "" && !d.knownRole(r.role)) {
    enc.encode(protocol.newErrorMsg(`unknown role ${JSON.stringify(r.role)} (roles_list shows the registry)`));
    return;
  }
  if (r.schedule !== "") {
    try {
      parseCadence(r.schedule);
    } catch (err) {
      replyErr(enc, err);
      return;
    }
  }
  if (r.description !== "") {
    try {
      store.goalUpdateDescription(r.id, r.description);
    } catch (err) {
      replyErr(enc, err);
      return;
    }
  }
  // The role and schedule live on the goal's pursue process (goal:<id>).
  if (r.role !== "" || r.schedule !== "") {
    if (d.procs == null) {
      enc.encode(protocol.newErrorMsg("processes are not enabled here"));
      return;
    }
    const procID = goalProcessID(r.id);
    const [p, ok] = d.procs.processGet(procID);
    if (!ok) {
      enc.encode(protocol.newErrorMsg(`goal ${r.id} has no pursue process; only its description changed`));
      return;
    }
    if (r.role !== "") p.role = r.role;
    if (r.schedule !== "") {
      const { everyMs, schedule } = parseCadence(r.schedule);
      p.schedule = schedule;
      p.interval_secs = schedule === "" ? Math.floor(everyMs / 1000) : 0;
      p.args = JSON.stringify({ schedule: r.schedule.trim() });
    }
    try {
      d.procs.processUpsertDefinition(p);
    } catch (err) {
      replyErr(enc, err);
      return;
    }
    const wake = (d as unknown as { procWake?: (() => void) | null }).procWake;
    if (wake != null) wake();
    void signal;
  }
  try {
    store.journalState(r.id, EvGoalUpdated, { id: r.id, description: r.description, schedule: r.schedule, role: r.role });
  } catch {
    // journaling is best-effort here, as elsewhere
  }
  try {
    g = store.goalGet(r.id);
  } catch (err) {
    enc.encode(protocol.newErrorMsg(`read back goal ${r.id}: ${errMsg(err)}`));
    return;
  }
  enc.encode(protocol.newTextMsg(protocol.TypeGoalUpdate, JSON.stringify(g)));
}

// sessionKnown reports whether id names a session the daemon can say something
// about: a live worker, a stored conversation, or a journal. The last covers
// sub-agents, which journal under their own id without a conversation row.
export async function sessionKnown(d: Daemon, id: string, events: number): Promise<boolean> {
  if (events > 0) {
    return true;
  }
  let live = false;
  await d.mu.withLock(() => {
    live = d.sessions[id] !== undefined;
  });
  if (live) {
    return true;
  }
  const store = d.store;
  if (store == null) return false;
  try {
    const [, found] = store.sessionGet(id);
    return found;
  } catch {
    // Go: `_, found, err := d.store.SessionGet(id); return err == nil && found`
    return false;
  }
}

// handleSessionHistory returns a session's whole transcript — every turn, not
// the reattach cap — as the same ordered messages an attach carries.
export async function handleSessionHistory(d: Daemon, enc: MsgEncoder, agentID: string): Promise<void> {
  const store = d.store;
  if (store == null) {
    enc.encode(protocol.newErrorMsg("session history not available"));
    return;
  }
  const id = d.resolveID(agentID);
  // journalHistoryTurns is private on Daemon (daemon.ts); reach it through a
  // structural type, as the Go handler calls the method directly.
  const turns = (d as unknown as { journalHistoryTurns(agentID: string, maxTurns: number): protocol.Msg[] | null })
    .journalHistoryTurns(id, 0);
  const history = turns ?? [];
  if (!(await sessionKnown(d, id, history.length))) {
    enc.encode(protocol.newErrorMsg(`session ${agentID} not found`));
    return;
  }
  enc.encode(protocol.newTextMsg(protocol.TypeSessionHistory, JSON.stringify(history)));
}

// handleSessionEvents returns a session's journal: every turn (turn 0), one
// turn (N), or the latest (-1). An existing session with no such turn yields an
// empty list rather than an error.
export async function handleSessionEvents(
  d: Daemon,
  enc: MsgEncoder,
  agentID: string,
  turn: number,
): Promise<void> {
  const store = d.store;
  if (store == null) {
    enc.encode(protocol.newErrorMsg("session journal not available"));
    return;
  }
  const id = d.resolveID(agentID);
  let events: SessionEvent[] | null;
  try {
    events = store.sessionEventsByAgent(id);
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  const evs = events ?? [];
  if (!(await sessionKnown(d, id, evs.length))) {
    enc.encode(protocol.newErrorMsg(`session ${agentID} not found`));
    return;
  }
  if (turn < 0 && evs.length > 0) {
    turn = evs[evs.length - 1]?.turn ?? 0;
  }
  const out: protocol.JournalEvent[] = [];
  for (const e of evs) {
    if (turn > 0 && (e.turn ?? 0) !== turn) {
      continue;
    }
    out.push({
      seq: e.seq ?? 0,
      agent_id: e.agent_id,
      turn: e.turn ?? 0,
      span_id: e.span_id,
      parent_span_id: e.parent_span_id,
      type: e.type,
      ts: e.ts ? e.ts.toISOString() : "",
      payload: e.payload,
    });
  }
  enc.encode(protocol.newTextMsg(protocol.TypeSessionEvents, JSON.stringify(out)));
}

// watch streams agentID's progress events and turn outcomes to conn until the
// client hangs up, the session stops, or the daemon shuts down. It owns conn for
// that whole time and closes it on return: nothing else is read from a watched
// connection, so the read below exists only to notice the client leaving.
//
// A session that exists but is not loaded is revived from its checkpoint, the
// same as a turn addressed to it would be — a watcher waiting for a session's
// next idle wake should not need to send a turn first.
export async function watch(
  d: Daemon,
  signal: AbortSignal | undefined,
  conn: Socket,
  enc: MsgEncoder,
  agentID: string,
): Promise<void> {
  // Go: defer conn.Close() — the watch owns the connection until it ends.
  try {
    const id = d.resolveID(agentID);
    // attach is handlers.js's: it reports "not found" as an Error value, as
    // daemon.ts's dispatch reads it. await is a no-op if it is synchronous.
    const aerr = await attach(d, id);
    if (aerr != null) {
      enc.encode(protocol.newErrorMsg(aerr.message));
      return;
    }
    let w: AgentWorker | undefined;
    await d.mu.withLock(() => {
      w = d.sessions[id];
    });
    if (w == null) {
      enc.encode(protocol.newErrorMsg(`conversation ${agentID} not found`));
      return;
    }

    // One merged feed stands in for the Go select over four channels: each
    // source has a single forwarder that recv()s once, so no stale waiters are
    // left behind to steal a later event.
    type watchEvent =
      | { kind: "msg"; m: protocol.Msg }
      | { kind: "stopped" }
      | { kind: "gone" }
      | { kind: "ctx" };
    const feed = new dropQueue<watchEvent>(watchBuffer);
    const remove = w.addWatcher((m: protocol.Msg) => {
      feed.trySend({ kind: "msg", m }); // drop when full, like Go's select-default
    });

    if (!enc.encode({ type: protocol.TypeWatch, agent_id: id })) {
      return;
    }

    // io.Copy(io.Discard, conn) in a goroutine: notices the client leaving.
    void (async () => {
      try {
        for await (const _chunk of conn) {
          // discard
        }
      } catch {
        // ignore — the read exists only to notice EOF/error
      }
      feed.trySend({ kind: "gone" });
    })();
    // The session's worker exiting closes w.stopped.
    void (async () => {
      await w.stopped.recv();
      feed.trySend({ kind: "stopped" });
    })();
    if (signal != null) {
      if (signal.aborted) feed.trySend({ kind: "ctx" });
      else signal.addEventListener("abort", () => feed.trySend({ kind: "ctx" }), { once: true });
    }

    for (;;) {
      const ev = await feed.recv();
      if (ev.done) return;
      const v = ev.value;
      if (v.kind === "msg") {
        if (!enc.encode(v.m)) {
          return;
        }
      } else if (v.kind === "stopped") {
        enc.encode(protocol.newAgentErrorMsg(id, "session stopped")); //nolint:errcheck
        return;
      } else {
        return; // gone (client hung up) or ctx (daemon shutdown)
      }
    }
  } finally {
    conn.end(); // Go: defer conn.Close()
  }
}

// --- operator skill/memory writes (adr/agents-concept.md A8, Q23) ---
//
// The REST write endpoints reach the same store rows the model's
// skill_write/skill_modify tools write — one store, two front doors. The
// same rules apply: a built-in or user skill is owned by its source file and
// is refused; writes land as agent-source rows.

function skillDetailJSON(sk: Skill): string {
  const tags = sk.tags ?? [];
  return JSON.stringify({
    name: sk.name,
    description: sk.description,
    tags,
    source: sk.source,
    content: sk.content ?? "", // Go: Content is a plain string, "" when unset
  } satisfies protocol.SkillDetail);
}

// handleSkillCreate writes a new skill for the operator (the Builder UI's
// create). An existing immutable-source skill of the same name is refused.
export function handleSkillCreate(d: Daemon, enc: MsgEncoder, r: protocol.SkillCreateReq): void {
  const store = d.store;
  if (store == null) {
    enc.encode(protocol.newErrorMsg("skills not available"));
    return;
  }
  const name = r.name.trim();
  if (name === "") {
    enc.encode(protocol.newErrorMsg("skill_create: name is required"));
    return;
  }
  let existing: Skill | null = null;
  let found = false;
  try {
    [existing, found] = store.skillGet(name);
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  if (found && skillSourceImmutable(existing.source)) {
    enc.encode(
      protocol.newErrorMsg(
        `skill ${JSON.stringify(name)} is a ${existing.source} skill and cannot be overwritten; it is owned by its source file`,
      ),
    );
    return;
  }
  const sk: Skill = {
    name,
    description: r.description,
    tags: r.tags,
    content: r.content,
    source: SkillSourceAgent,
  };
  try {
    store.skillUpsert(sk);
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  enc.encode(protocol.newTextMsg(protocol.TypeSkillCreate, skillDetailJSON(sk)));
}

// handleSkillUpdate patches one skill, merging like skill_modify: only the
// fields present change. Immutable-source skills are refused.
export function handleSkillUpdate(d: Daemon, enc: MsgEncoder, id: string, payload: Record<string, unknown>): void {
  const store = d.store;
  if (store == null) {
    enc.encode(protocol.newErrorMsg("skills not available"));
    return;
  }
  let existing: Skill, found: boolean;
  try {
    [existing, found] = store.skillGet(id);
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  if (!found) {
    enc.encode(protocol.newErrorMsg(`skill ${JSON.stringify(id)} not found`));
    return;
  }
  if (skillSourceImmutable(existing.source)) {
    enc.encode(
      protocol.newErrorMsg(
        `skill ${JSON.stringify(id)} is a ${existing.source} skill and cannot be modified; it is owned by its source file`,
      ),
    );
    return;
  }
  for (const [k, v] of Object.entries(payload)) {
    switch (k) {
      case "description":
        // Go: _ = json.Unmarshal(v, &existing.Description) — a failed parse
        // (non-string, non-null) leaves the field unchanged.
        if (typeof v === "string") existing.description = v;
        break;
      case "tags": {
        // Go: var tags []string; if json.Unmarshal(v, &tags) == nil { existing.Tags = tags }
        // — null unmarshals to the nil slice successfully, so it is assigned.
        if (v === null) {
          existing.tags = null;
        } else if (Array.isArray(v) && v.every((x) => typeof x === "string" || x === null)) {
          existing.tags = v.map((x) => (typeof x === "string" ? x : ""));
        }
        break;
      }
      case "content":
        if (typeof v === "string") existing.content = v;
        break;
    }
  }
  existing.source = SkillSourceAgent;
  try {
    store.skillUpsert(existing);
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  enc.encode(protocol.newTextMsg(protocol.TypeSkillUpdate, skillDetailJSON(existing)));
}

// handleSkillDelete removes one skill; immutable-source skills are refused.
export function handleSkillDelete(d: Daemon, enc: MsgEncoder, id: string): void {
  const store = d.store;
  if (store == null) {
    enc.encode(protocol.newErrorMsg("skills not available"));
    return;
  }
  let existing: Skill, found: boolean;
  try {
    [existing, found] = store.skillGet(id);
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  if (!found) {
    enc.encode(protocol.newErrorMsg(`skill ${JSON.stringify(id)} not found`));
    return;
  }
  if (skillSourceImmutable(existing.source)) {
    enc.encode(
      protocol.newErrorMsg(
        `skill ${JSON.stringify(id)} is a ${existing.source} skill and cannot be deleted; it is owned by its source file`,
      ),
    );
    return;
  }
  try {
    store.skillDelete(id);
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  enc.encode(protocol.newTextMsg(protocol.TypeSkillDelete, "deleted " + id));
}

// kvWriter is the store's key-value write, which the operator memory writes
// need and queryBackend leaves out.
interface kvWriter {
  set(key: string, value: string): void;
  delete(key: string): void;
}

// kvOf narrows the store to its key-value write surface, the way Go's
// `d.store.(kvWriter)` type assertion does.
function kvOf(store: unknown): kvWriter | null {
  if (store == null) return null;
  const kv = store as kvWriter;
  if (typeof kv.set !== "function" || typeof kv.delete !== "function") return null;
  return kv;
}

// handleMemorySet sets one key of the key-value memory for the operator.
export function handleMemorySet(d: Daemon, enc: MsgEncoder, key: string, value: string): void {
  const kv = kvOf(d.store);
  if (kv == null) {
    enc.encode(protocol.newErrorMsg("memory not available"));
    return;
  }
  key = key.trim();
  if (key === "") {
    enc.encode(protocol.newErrorMsg("memory_set: key is required"));
    return;
  }
  try {
    kv.set(key, value);
  } catch (err) {
    enc.encode(protocol.newErrorMsg(`set memory: ${errMsg(err)}`));
    return;
  }
  enc.encode(protocol.newTextMsg(protocol.TypeMemorySet, "ok"));
}

// handleMemoryDelete deletes one key of the key-value memory for the operator.
export function handleMemoryDelete(d: Daemon, enc: MsgEncoder, key: string): void {
  const kv = kvOf(d.store);
  if (kv == null) {
    enc.encode(protocol.newErrorMsg("memory not available"));
    return;
  }
  key = key.trim();
  if (key === "") {
    enc.encode(protocol.newErrorMsg("memory_delete: key is required"));
    return;
  }
  try {
    kv.delete(key);
  } catch (err) {
    enc.encode(protocol.newErrorMsg(`delete memory: ${errMsg(err)}`));
    return;
  }
  enc.encode(protocol.newTextMsg(protocol.TypeMemoryDelete, "deleted " + key));
}

// Method-style attachments on Daemon: each prototype method delegates to the
// standalone function above with the daemon as first argument.
patchClass(() => Daemon, "sessionKnown", function (this: Daemon, id: string, events: number): Promise<boolean> {
  return sessionKnown(this, id, events);
});
patchClass(() => Daemon, "watch", function (this: Daemon,
  signal: AbortSignal | undefined,
  conn: Socket,
  enc: MsgEncoder,
  agentID: string,
): Promise<void> {
  return watch(this, signal, conn, enc, agentID);
});
patchClass(() => Daemon, "handleSkillGet", function (this: Daemon, enc: MsgEncoder, name: string): void {
  handleSkillGet(this, enc, name);
});
patchClass(() => Daemon, "handleListSkills", function (this: Daemon, enc: MsgEncoder): void {
  handleListSkills(this, enc);
});
patchClass(() => Daemon, "handleGoalCreate", function (this: Daemon,
  signal: AbortSignal | undefined,
  enc: MsgEncoder,
  r: protocol.GoalCreateReq,
): Promise<void> {
  return handleGoalCreate(this, signal, enc, r);
});
patchClass(() => Daemon, "handleGoalDelete", function (this: Daemon,
  signal: AbortSignal | undefined,
  enc: MsgEncoder,
  id: string,
): Promise<void> {
  return handleGoalDelete(this, signal, enc, id);
});
patchClass(() => Daemon, "handleGoalSetStatus", function (this: Daemon, enc: MsgEncoder, r: protocol.GoalSetStatusReq): void {
  handleGoalSetStatus(this, enc, r);
});
patchClass(() => Daemon, "handleGoalUpdate", function (this: Daemon, signal: AbortSignal | undefined, enc: MsgEncoder, r: protocol.GoalUpdateReq): Promise<void> {
  return handleGoalUpdate(this, signal, enc, r);
});
patchClass(() => Daemon, "handleSessionHistory", function (this: Daemon, enc: MsgEncoder, agentID: string): Promise<void> {
  return handleSessionHistory(this, enc, agentID);
});
patchClass(() => Daemon, "handleSessionEvents", function (this: Daemon,
  enc: MsgEncoder,
  agentID: string,
  turn: number,
): Promise<void> {
  return handleSessionEvents(this, enc, agentID, turn);
});
patchClass(() => Daemon, "handleSkillCreate", function (this: Daemon, enc: MsgEncoder, r: protocol.SkillCreateReq): void {
  handleSkillCreate(this, enc, r);
});
patchClass(() => Daemon, "handleSkillUpdate", function (this: Daemon,
  enc: MsgEncoder,
  id: string,
  payload: Record<string, unknown>,
): void {
  handleSkillUpdate(this, enc, id, payload);
});
patchClass(() => Daemon, "handleSkillDelete", function (this: Daemon, enc: MsgEncoder, id: string): void {
  handleSkillDelete(this, enc, id);
});
patchClass(() => Daemon, "handleMemorySet", function (this: Daemon, enc: MsgEncoder, key: string, value: string): void {
  handleMemorySet(this, enc, key, value);
});
patchClass(() => Daemon, "handleMemoryDelete", function (this: Daemon, enc: MsgEncoder, key: string): void {
  handleMemoryDelete(this, enc, key);
});
