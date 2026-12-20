import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { log } from "../util/logger.js";
import { ProcessFailing, ProcessRunning } from "../memory/processes.js";
import type { Store } from "../memory/db.js";
import { newID } from "../memory/workflows.js";
import type { RoleParams } from "./daemon.js";
import type { TurnOptions } from "./agent_worker.js";
import { clipDetail } from "./standing_observe.js";

// Genesis (adr/process-sessions.md §10, phase 7). On the first boot of a
// store, an operator's genesis document is turned into the instance's first
// processes: a `genesis` session, under the genesis role, is given the document
// and then further turns until it says it is done and a process it wrote is
// running, within a bound. tool_write's refusals come back inside the turn, so
// a refused write is retried there. A genesis that succeeds is marked and never
// runs again; one that does not is reported and runs again at the next boot.

// GenesisSession is the genesis session's id.
export const GenesisSession = "genesis";
// GenesisRole is the role it runs under.
export const GenesisRole = "genesis";
// genesisSentinel marks a store genesis has been done in; its value is
// the document's hash.
const genesisSentinel = "genesis/_done";
// genesisDone is what the session says when it has finished.
const genesisDone = "GENESIS DONE";
// DefaultGenesisTurns bounds the session when [bootstrap] genesis_turns is
// unset.
export const DefaultGenesisTurns = 8;

// GenesisOptions is what genesis needs to know about the instance. Internal
// struct, so fields are camelCase; durations are milliseconds.
export interface GenesisOptions {
  // turns bounds the session; <= 0 is DefaultGenesisTurns.
  turns?: number;
  // processRoles are the roles a written process may run under.
  processRoles?: string[];
  // database says nine:sql and sql_query are available.
  database?: boolean;
  // verifyMs bounds how long genesis watches what it wrote run before it
  // accepts GENESIS DONE; 0 derives it from the processes' cadence.
  verifyMs?: number;
  // pollMs is how often it looks; 0 is 2s.
  pollMs?: number;
}

// GenesisTurns runs genesis's turns; the daemon implements it.
export interface GenesisTurns {
  processTurn(signal: AbortSignal | undefined, id: string, p: RoleParams, text: string, opt: TurnOptions): Promise<[reply: string, tokens: number]>;
}

// rfc3339 renders a Date the way Go's time.Format(time.RFC3339) does in UTC
// (no fractional seconds).
function rfc3339(d: Date): string {
  return d.toISOString().replace(/\.\d+Z$/, "Z");
}

// abortReason is ctx.Err(): the signal's reason when it carries one, else the
// context-canceled equivalent.
function abortReason(signal: AbortSignal | undefined): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  return new Error("context canceled");
}

// RunGenesis runs genesis for the document at path, unless it is empty or
// genesis was done in this store. It reports whether genesis ran and
// succeeded; a failure is also reported to the human feed.
export async function runGenesis(
  signal: AbortSignal | undefined,
  turns: GenesisTurns | null,
  store: Store | null,
  path: string,
  opt: GenesisOptions,
): Promise<boolean> {
  if (turns === null || store === null || path.trim() === "") {
    return false;
  }
  let done: boolean;
  try {
    [, done] = store.get(genesisSentinel);
  } catch (err) {
    throw new Error(`check ${genesisSentinel}: ${(err as Error).message}`, { cause: err });
  }
  if (done) {
    return false;
  }
  let data: Buffer;
  try {
    data = await fs.readFile(path); // operator-configured path
  } catch (err) {
    throw new Error(`read the genesis document ${path}: ${(err as Error).message}`, { cause: err });
  }
  const doc = data.toString("utf8").trim();
  if (doc === "") {
    throw new Error(`the genesis document ${path} is empty`);
  }
  let max = opt.turns ?? 0;
  if (max <= 0) {
    max = DefaultGenesisTurns;
  }

  log.info("genesis started", "document", path, "turns", max);
  let text = genesisPrompt(doc, opt);
  for (let turn = 1; turn <= max; turn++) {
    let reply: string;
    try {
      [reply] = await turns.processTurn(signal, GenesisSession, { role: GenesisRole } as RoleParams, text, { trigger: "genesis" });
    } catch (err) {
      if (signal?.aborted) {
        throw abortReason(signal);
      }
      // A failed turn — a provider error, a cut reply — costs a turn, not
      // the genesis.
      log.warn("genesis turn failed", "turn", turn, "err", err);
      text =
        `Your last turn failed: ${(err as Error).message}. Continue the genesis from where you are; ` +
        `tool_read with no name shows what you have written. Say ${genesisDone} when you have finished.`;
      continue;
    }
    if (signal?.aborted) {
      throw abortReason(signal);
    }
    const running = await genesisProcesses(store);
    if (reply.includes(genesisDone) && running.length > 0) {
      // Written is not working: watch what it wrote run, and hand back
      // what fails, as nine-will fed every error back for another try.
      const failing = await verifyGenesis(signal, store, running, opt);
      if (failing.length > 0) {
        text =
          "Not done yet: these processes fail when they run:\n" + failing.join("\n") +
          "\nRead each with tool_read, fix the program, and write it again under the same name. " +
          `Then say ${genesisDone}.`;
        continue;
      }
    }
    if (reply.includes(genesisDone) && running.length > 0) {
      const sum = createHash("sha256").update(data).digest("hex");
      store.set(genesisSentinel, sum);
      log.info("genesis done", "turns", turn, "processes", running);
      notify(store, `Genesis done in ${turn} turns: ${running.join(", ")} now running (from ${path}).`);
      return true;
    }
    if (reply.includes(genesisDone)) {
      text =
        `You said ${genesisDone}, but no process you wrote is running. tool_read with no name ` +
        `shows what you wrote, with each one's state and last error. Fix it, then say ${genesisDone}.`;
    } else {
      text =
        "Continue the genesis: write what the document still needs, one tool_write per tool or " +
        `process. tool_read with no name shows what you have written. Say ${genesisDone} when you have finished.`;
    }
  }
  const msg =
    `Genesis from ${path} did not finish in ${max} turns; it runs again at the next boot. ` +
    "See the genesis session's history for why.";
  notify(store, msg);
  throw new Error(msg);
}

// verifyGenesis watches the processes genesis wrote until each has run once,
// one fails, or the window ends, and returns each failing one with its error.
// A process not yet triggered when the window ends — an hourly one — is
// accepted: nothing it did has failed.
async function verifyGenesis(
  signal: AbortSignal | undefined,
  store: Store,
  ids: string[],
  opt: GenesisOptions,
): Promise<string[]> {
  let windowMs = opt.verifyMs ?? 0;
  let pollMs = opt.pollMs ?? 0;
  if (pollMs <= 0) {
    pollMs = 2000;
  }
  if (windowMs <= 0) {
    windowMs = 3 * 60 * 1000;
    for (const id of ids) {
      const [p, ok] = store.processGet(id);
      if (ok && (p.interval_secs ?? 0) > 0) {
        windowMs = Math.min(windowMs, Math.max(2 * p.interval_secs! * 1000, 30_000));
      }
    }
  }
  const deadline = Date.now() + windowMs;
  for (;;) {
    const failing: string[] = [];
    let proven = 0;
    for (const id of ids) {
      const [p, ok] = store.processGet(id);
      if (!ok) {
        continue;
      }
      if ((p.failures ?? 0) > 0) {
        failing.push(`- ${id}: ${clipDetail(p.last_error ?? "", 600)}`);
        continue;
      }
      try {
        const [t, tok] = store.generatedToolGet(p.tool);
        if (tok && !t.probation) {
          proven++;
        }
      } catch {
        // a read failure neither proves nor fails the tool, as in Go (err == nil guard)
      }
    }
    if (failing.length > 0 || proven === ids.length || Date.now() >= deadline) {
      return failing;
    }
    // select { <-ctx.Done() ; <-time.After(poll) }
    const abortP = new Promise<"abort">( (resolve) => {
      if (signal?.aborted) {
        resolve("abort");
        return;
      }
      signal?.addEventListener("abort", () => resolve("abort"), { once: true });
    });
    const timerP = new Promise<"poll">( (resolve) => {
      setTimeout(() => resolve("poll"), pollMs);
    });
    const which = await Promise.race([abortP, timerP]);
    if (which === "abort") {
      throw abortReason(signal);
    }
  }
}

// genesisProcesses lists the running processes Nine wrote.
async function genesisProcesses(store: Store): Promise<string[]> {
  const procs = store.processList() ?? [];
  const out: string[] = [];
  for (const p of procs) {
    if (p.generated && (p.state === ProcessRunning || p.state === ProcessFailing)) {
      out.push(p.id);
    }
  }
  out.sort();
  return out;
}

// genesisPrompt is the first turn: the document, and what this instance
// allows.
function genesisPrompt(doc: string, opt: GenesisOptions): string {
  let b = "";
  b += "This is your genesis. The document below describes the instance you are to become: what it " +
    "does, for whom, and how. Turn it into running processes now.\n\n";
  b += "How:\n";
  b += "- Each process is one tool_write with a process block. Start from a program in the process-patterns " +
    "skill (skill_read) and change only what differs. The simplest, complete:\n\n" + genesisExample + "\n";
  b += "- Write them one at a time. A refusal, or a process that fails when it runs, tells you what to fix: " +
    "fix that one thing and write the whole program again under the same name.\n";
  b += `- Processes run under one of these roles: ${(opt.processRoles ?? []).join(", ")}.\n`;
  if (opt.database) {
    b += "- For records that outlast a run, declare {\"sql\":true} and keep them in the database through " +
      "nine:sql; each process creates its own tables with CREATE TABLE IF NOT EXISTS.\n";
  }
  b += "- Write only what the document asks for. Keep each program small and complete.\n";
  b += `- When every process the document needs is written and running, say ${genesisDone}.\n\n`;
  b += "The document:\n\n";
  b += doc;
  return b;
}

// genesisExample is the process-patterns skill's first pattern, given inline
// so the first write needs no lookup.
const genesisExample = `import { next } from "nine:process";
import { appendFile } from "nine:fs";

export default () => {
  for (;;) {
    const t = next();
    appendFile("/work/heartbeat.log", t.at + "\\n");
  }
};

with tool_write {"name":"heartbeat","capabilities":{"fs":["write"]},"process":{"every":"10s"},"source":"<the program>"}`;

// notify puts a message in the human feed.
function notify(store: Store, msg: string): void {
  try {
    store.userNotificationCreate(newID(), "", msg);
  } catch (err) {
    log.warn("genesis: notify", "err", err);
  }
}
