import { log } from "../util/logger.js";
import { Daemon, type RoleParams } from "./daemon.js";
import { buildWorker } from "./handlers.js";
import { type AgentWorker, type TurnOptions } from "./agent_worker.js";
import { patchClassAssignMethods } from "../util/patch.js";

declare module "./daemon.js" {
  interface Daemon {
    processTurn(
      signal: AbortSignal | undefined,
      id: string,
      p: RoleParams,
      text: string,
      opt: TurnOptions,
    ): Promise<[reply: string, tokens: number]>;
    processWorker(id: string, p: RoleParams): Promise<AgentWorker>;
  }
}

// ProcessTurn runs one turn in process session id and returns the reply,
// creating the session with p — or resuming it from its checkpoint — when it is
// not running. trigger labels the turn in the journal ("idle" for a clock,
// "condition" for a pipe's report), so a process's turns read as the routine
// turns they replace (adr/process-sessions.md §14, phase 1).
//
// opt sets the trigger label, a tool restriction, and the turn's depth.
export async function processTurn(
  d: Daemon,
  signal: AbortSignal | undefined,
  id: string,
  p: RoleParams,
  text: string,
  opt: TurnOptions,
): Promise<[reply: string, tokens: number]> {
  const res = await (await processWorker(d, id, p)).turnCounted(signal, text, opt);
  if (res.err !== null) {
    throw res.err;
  }
  return [res.text, res.tokens];
}

// processWorker returns the running worker for id, starting one with p if
// there is none. The worker is built outside the lock, so a second caller
// racing the first keeps the worker that won and stops its own. (The Go mutex
// sections are Map operations, which are atomic in single-threaded JS, so the
// check-then-set below is the same race window.)
export async function processWorker(d: Daemon, id: string, p: RoleParams): Promise<AgentWorker> {
  const existing = d.sessions[id];
  if (existing !== undefined) {
    return existing;
  }

  let data: Uint8Array | null = null;
  if (d.ckpt !== null) {
    try {
      const [loaded, found] = d.ckpt.load(id);
      if (found) data = loaded;
    } catch {
      // a missing checkpoint starts the session fresh
    }
  }
  const w = await buildWorker(d, id, data, p);

  const raced = d.sessions[id];
  if (raced !== undefined) {
    void w.stop();
    return raced;
  }
  d.sessions[id] = w;
  log.info("process session started", "id", id, "role", p.role ?? "");
  return w;
}

// Wire the Go methods onto Daemon.prototype so daemon.ts/process_live.ts can
// call d.processTurn(...) / d.processWorker(...) and pass the daemon as a
// ProcessSessions (assembly.ts: runner.setSessions(daemon)).
patchClassAssignMethods(() => Daemon, { processTurn, processWorker });
