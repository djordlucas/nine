import { newID } from "../memory/workflows.js";
import { patchClass } from "../util/patch.js";
import { patchClassAssign } from "../util/patch.js";
import type { Store } from "../memory/db.js";
import type { SessionEvent } from "../memory/events.js";
import { log } from "../util/logger.js";
import { Mutex } from "../util/mutex.js";
import { AgentBuilder } from "./builder.js";
import { SelfReflectionAgentID } from "./bootstrap.js";
import { ReflectionRole, type Role } from "./roles.js";
import { digestMaxEvents, digestPageSize } from "./reflect_digest.js";

// Per-agent self-reflection (adr/wasm-agents.md, wasm-only spawn): instead of
// one global reflect process reading the whole journal, each top-level session
// gets its own reflection, spawned as a child agent (a wasm worker) after its
// turns, throttled to the configured cadence. The child reflects on that
// session's own journal slice only.

// reflectionMark is the per-session throttle state: when reflection last ran
// for the session and the journal seq it already digested.
export interface reflectionMark {
  at: Date;
  seq: number;
}

// reflectionMarks lives on the AgentBuilder (daemon-wide, in memory — a daemon
// restart simply reflects once per session on its next turn).
export class reflectionMarks {
  mu: Mutex = new Mutex();
  // last is lazily initialized like the Go nil map.
  last: Map<string, reflectionMark> | null = null;
}

// The reflection methods hang on AgentBuilder by prototype assignment;
// builder.ts does not declare them (assembly calls spawnReflection through a
// structural view), so they are reached the same way here.

interface builderReflExt {
  spawnReflection(signal: AbortSignal | undefined, parentID: string, intervalMs: number): Promise<void>;
  sessionDigest(agentID: string, after: number): [digest: string, last: number, err: Error | null];
}

// spawnReflection runs one reflection for parentID as a child agent, if the
// cadence allows. intervalMs <= 0 means reflection is off. It never recurses:
// reflection children run through the wasm worker path, which does not post
// agent_completes, and the legacy global session id is skipped explicitly.
patchClass(() => AgentBuilder, "spawnReflection", async function (this: AgentBuilder, signal: AbortSignal | undefined, parentID: string, intervalMs: number): Promise<void> {
  if (intervalMs <= 0 || parentID === "" || parentID === SelfReflectionAgentID) {
    return;
  }
  const f = this as AgentBuilder & builderReflExt;
  let m: reflectionMark;
  let skip = false;
  await f.refl.mu.withLock(() => {
    if (f.refl.last === null) {
      f.refl.last = new Map<string, reflectionMark>();
    }
    m = f.refl.last.get(parentID) ?? { at: new Date(0), seq: 0 }; // Go zero reflectionMark
    // Go: !m.at.IsZero() && time.Since(m.at) < interval
    if (m.at.getTime() !== 0 && Date.now() - m.at.getTime() < intervalMs) {
      skip = true;
    }
  });
  if (skip) {
    return;
  }
  const [digest, last, err] = f.sessionDigest(parentID, m!.seq);
  if (err !== null) {
    log.warn("reflection: read session journal", "session", parentID, "err", err);
    return;
  }
  await f.refl.mu.withLock(() => {
    if (digest === "") {
      // Nothing new: advance the journal cursor but don't start the
      // cadence clock — the baseline turn must not count as a reflection.
      f.refl.last!.set(parentID, { at: m!.at, seq: last });
      return;
    }
    f.refl.last!.set(parentID, { at: new Date(), seq: last });
  });
  if (digest === "") {
    return;
  }

  const leaf: Role = f.roles.resolveLeaf(ReflectionRole);
  const subID = "reflect-" + parentID;
  const taskID = newID();
  const task = `Reflect on your own recent activity and update your self-model notes. Recent activity:\n${digest}`;
  const [res, ok] = await f.runSubAgentWasm(signal, parentID, task, subID, taskID, leaf, task);
  if (!ok) {
    log.warn("reflection: no worker spawner", "session", parentID);
    return;
  }
  if (res.err !== null) {
    log.warn("reflection child failed", "session", parentID, "err", res.err);
    return;
  }
  log.info("reflection child done", "session", parentID, "sub_id", subID, "result_len", res.result.length);
});

// sessionDigest summarizes one session's own journal events after seq — the
// per-agent counterpart of the old global activityDigest (reflect_digest.go).
// Returns "" when the session has no new events.
patchClass(() => AgentBuilder, "sessionDigest", function (this: AgentBuilder, agentID: string, after: number): [string, number, Error | null] {
  const f = this;
  if (f.agentMemory === null) {
    return ["", after, new Error("no store wired")];
  }
  const store: Store | null = f.agentMemory(agentID);
  if (store === null) {
    return ["", after, new Error("no store wired")];
  }
  if (after === 0) {
    let seq: number;
    try {
      seq = store.lastEventSeq(agentID);
    } catch (err) {
      return ["", after, err as Error];
    }
    after = seq; // first reflection: establish the baseline, digest nothing yet
    return ["", after, null];
  }
  let last = after;
  let turns = 0;
  let toolCalls = 0;
  let errs = 0;
  let read = 0;
  let digested = false;
  while (read < digestMaxEvents) {
    let evs: SessionEvent[] | null;
    try {
      evs = store.sessionEventsAfter(last, digestPageSize);
    } catch (err) {
      return ["", after, err as Error];
    }
    if (evs === null) {
      evs = [];
    }
    if (evs.length === 0) {
      break;
    }
    for (const e of evs) {
      last = e.seq ?? last;
      if (e.agent_id !== agentID) {
        continue;
      }
      digested = true;
      switch (e.type) {
        case "turn_end":
          turns++;
          break;
        case "tool_end":
          toolCalls++;
          break;
        case "error":
        case "turn_failed":
          errs++;
          break;
      }
    }
    read += evs.length;
  }
  if (!digested) {
    return ["", last, null];
  }
  const d = `session ${agentID} since seq ${after}: ${turns} turns, ${toolCalls} tool calls, ${errs} errors`;
  return [d, last, null];
});
