import { describe, expect, it } from "vitest";

import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import type { Store } from "../memory/db.js";
import { ProcessLive, ProcessRunning, type Process } from "../memory/processes.js";
import { livePrograms, type ProcessHandler, type Trigger } from "./liveprog.js";
import type { ProcessSessions } from "./process_live.js";
import type { TurnOptions } from "./agent_worker.js";
import type { RoleParams } from "./daemon.js";
import { StandingRunner } from "./standing_tools.js";
import { PipedTurnTools } from "./piped_turn.js";
import "./index.js";

// Port of internal/runtime's live-process test helpers: the shared harness of
// process_live_test.go, process_budget_test.go, process_control_test.go and
// process_events_test.go (liveSetup, fakeSessions, tickUntil, feedText), plus
// the relay/eventrelay/gen programs liveprog_test.go registers.

// fakeSessions records the turns live processes ask for and answers each with
// "reply:<text>".
export class fakeSessions implements ProcessSessions {
  turns: string[] = []; // "<session>|<trigger>|<text>"
  allows: Array<string[] | null> = [];
  depths: number[] = [];
  fresh: boolean[] = [];
  roles: string[] = [];
  fail: Error | null = null;
  // tokens is what each turn reports spending.
  tokens = 0;
  // tools are the tools each turn calls, told to the turn's OnTool.
  tools: string[] = [];

  async processTurn(
    _signal: AbortSignal | undefined,
    id: string,
    p: RoleParams,
    text: string,
    opt: TurnOptions,
  ): Promise<[reply: string, tokens: number]> {
    this.turns.push(`${id}|${opt.trigger ?? ""}|${text}`);
    this.allows.push(opt.allow ?? null);
    this.depths.push(opt.depth ?? 0);
    this.fresh.push(opt.fresh === true);
    this.roles.push(p.role ?? "");
    if (opt.onTool) {
      for (const name of this.tools) {
        opt.onTool(name);
      }
    }
    if (this.fail !== null) {
      throw this.fail;
    }
    return ["reply:" + text, this.tokens];
  }

  seen(): string[] {
    return [...this.turns];
  }
}

// The test programs, as Go's liveprog_test.go init registers them: "relay"
// turns every trigger into a model turn and reports the reply; "eventrelay"
// turns events into turns; "gen" returns without ever waiting, which must
// record a failure.
livePrograms["relay"] = async (signal: AbortSignal | undefined, h: ProcessHandler): Promise<void> => {
  for (;;) {
    const t: Trigger = await h.next(signal);
    const text = t.kind === "clock" ? "tick" : t.text ?? "";
    const reply = await h.turn(signal, text);
    await h.report(signal, reply);
  }
};
livePrograms["eventrelay"] = async (signal: AbortSignal | undefined, h: ProcessHandler): Promise<void> => {
  for (;;) {
    const t = await h.next(signal);
    if (t.kind === "event") {
      await h.turn(signal, t.event === undefined ? "" : String(t.event));
    }
  }
};
livePrograms["gen"] = async (): Promise<void> => {
  // returns without ever calling next: not a process program
};

export async function liveSetup(row: Process): Promise<[StandingRunner, Store, fakeSessions]> {
  const store = await openTestStore();
  const r = new StandingRunner(store, 1, 2);
  const sessions = new fakeSessions();
  r.setSessions(sessions);
  cleanups.push(() => r.stopLive());

  row.tool = "relay";
  row.mode = ProcessLive;
  row.owner = true;
  store.processUpsertDefinition(row);
  store.processSetState(row.id, ProcessRunning);
  return [r, store, sessions];
}

const cleanups: Array<() => Promise<void> | void> = [];
export function registerCleanup(fn: () => Promise<void> | void): void {
  cleanups.push(fn);
}
export async function runCleanups(): Promise<void> {
  for (const fn of cleanups.splice(0)) await fn();
}

export async function eventually(what: string, ok: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (await ok()) return;
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

export function feedText(store: Store): string {
  const all = store.userNotificationList(false) ?? [];
  return all.map((n) => n.message + "\n").join("");
}

// tickUntil runs runner passes until ok holds, as RunStandingTools would.
export async function tickUntil(r: StandingRunner, what: string, ok: () => boolean | Promise<boolean>): Promise<void> {
  await eventually(what, async () => {
    await r.tickLive(undefined);
    return await ok();
  });
}

export function processRow(store: Store, id: string): Process {
  const [p, ok] = store.processGet(id);
  if (!ok) {
    throw new Error(`processGet(${id}): not found`);
  }
  return p;
}

export { PipedTurnTools };

// The file is a helper library the other live-process suites import; this
// keeps vitest from reporting it as a test file with no suite.
describe("live process test harness", () => {
  it("registers the scripted programs", () => {
    expect(livePrograms["relay"]).toBeDefined();
    expect(livePrograms["eventrelay"]).toBeDefined();
    expect(livePrograms["gen"]).toBeDefined();
    expect(PipedTurnTools.length).toBeGreaterThan(0);
  });
});
