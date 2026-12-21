import { describe, expect, it } from "vitest";

import { ProcessRunning, ProcessStopped, type Process } from "../memory/processes.js";
import type { ProcessConfig } from "../config/config.js";
import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import type { Store } from "../memory/db.js";
import type { ProcessToolCaller } from "./liveprog.js";
import { StandingRunner, pipeLabel, reconcileProcesses, type AgentWaker } from "./standing_tools.js";
import { AgentWorker, type wakeReq } from "./agent_worker.js";
import { Channel } from "../util/channel.js";
import "./index.js";

// Port of internal/runtime/condition_trigger_test.go.

// predicateFn is the tool the condition processes run: it speaks only when it
// has something to say.
const predicateFn = (args: string): [string, Error | null] => {
  const a = JSON.parse(args || "{}") as { found?: string };
  return [a.found ? "found: " + a.found : "", null];
};

// fakeCaller stands in for the wired ProcessToolCaller.
class fakeCaller implements ProcessToolCaller {
  constructor(public fn: (args: string) => [string, Error | null]) {}
  async callProcessTool(_signal: AbortSignal | undefined, _tool: string, args: unknown): Promise<string> {
    const [out, err] = this.fn(typeof args === "string" ? args : JSON.stringify(args ?? {}));
    if (err !== null) {
      throw err;
    }
    return out;
  }
}

// fakeWaker records what a condition trigger delivered, and can decline the way
// a busy or absent agent does.
class fakeWaker implements AgentWaker {
  woke: string[] = [];
  accept: boolean;

  constructor(accept: boolean) {
    this.accept = accept;
  }

  wakeAgent(agentID: string, text: string, _depth: number): boolean {
    if (!this.accept) {
      return false;
    }
    this.woke.push(agentID + ": " + text);
    return true;
  }

  seen(): string[] {
    return [...this.woke];
  }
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

const proc = (over: Partial<Process>): Process =>
  ({ id: "", tool: "", state: "", mode: "", owner: false, args: "{}", ...over } as Process);

function newRunner(store: Store, fn: (args: string) => [string, Error | null]): StandingRunner {
  const r = new StandingRunner(store, 1, 2);
  r.setToolCaller(new fakeCaller(fn));
  return r;
}

async function conditionSetup(args: string): Promise<[StandingRunner, Store, fakeWaker]> {
  const store = await openTestStore();
  const r = newRunner(store, predicateFn);
  const w = new fakeWaker(true);
  r.setWaker(w);

  store.processUpsertDefinition(
    proc({ id: "when-watcher-agent", tool: "predicate", args, interval_secs: 3600, report_to: "watcher-agent" }),
  );
  store.processSetState("when-watcher-agent", ProcessRunning);
  return [r, store, w];
}

// The whole point: the predicate runs with no model in the loop, and the agent's
// turn happens only when it finds something.
describe("condition trigger", () => {
  it("wakes only on a finding", async () => {
    const cases: Array<[string, () => Promise<[StandingRunner, Store, fakeWaker]>]> = [
      ["silent predicate wakes nothing", () => conditionSetup("{}")],
      ["a finding wakes the agent with it", () => conditionSetup('{"found":"a new CVE"}')],
    ];
    for (const [name, setup] of cases) {
      const [r, , w] = await setup();
      await r.runDue(undefined);
      if (name.includes("silent")) {
        expect(w.seen().length).toBe(0);
      } else {
        const got = w.seen();
        expect(got.length).toBe(1);
        // The finding arrives framed as its sender's report, so the agent can
        // tell a process's report from a person's instruction.
        expect(got[0]).toBe("watcher-agent: " + pipeLabel("when-watcher-agent", "found: a new CVE"));
      }
    }
  });

  // A finding that could not be delivered goes to the human feed rather than
  // vanishing. A silently-dropped condition is the failure an operator would
  // never discover.
  it("undeliverable finding falls back to the human feed", async () => {
    const [r, store, w] = await conditionSetup('{"found":"something"}');
    w.accept = false; // the agent is not running, or is mid-turn

    await r.runDue(undefined);

    expect(w.seen().length).toBe(0);
    const notes = store.userNotificationList(false) ?? [];
    expect(notes.length).toBe(1);
    expect(notes[0]!.message).toContain("not running");
  });

  // An ordinary standing tool still reports to the human feed — a condition
  // trigger is one with a delivery target, not a change to all of them.
  it("ordinary standing tool still reports to humans", async () => {
    const store = await openTestStore();
    const r = newRunner(store, predicateFn);
    const w = new fakeWaker(true);
    r.setWaker(w);

    store.processUpsertDefinition(proc({ id: "plain", tool: "predicate", args: '{"found":"x"}', interval_secs: 3600 }));
    store.processSetState("plain", ProcessRunning);
    await r.runDue(undefined);

    expect(w.seen().length).toBe(0);
    const notes = store.userNotificationList(false) ?? [];
    expect(notes.length).toBe(1);
  });

  // Reconciling twice replaces the run rather than accumulating one per boot.
  it("reconcile is idempotent", async () => {
    const store = await openTestStore();
    const blocks = [
      cfg({ name: "when-sec-watch", tool: "predicate", every: "10s", report_to: "sec-watch", args: { path: "/var/log/app.log" } }),
    ];
    reconcileProcesses(store, blocks);
    reconcileProcesses(store, blocks);

    const runs = store.processList() ?? [];
    expect(runs.length).toBe(1);
    const got = runs[0]!;
    expect(got.report_to).toBe("sec-watch");
    expect(got.interval_secs).toBe(10);
    expect(got.state).toBe(ProcessRunning);
  });

  // A condition trigger an operator stopped stays stopped across a reconcile,
  // like every other standing run: config owns the definition, the runtime owns
  // the run state.
  it("stopped condition trigger stays stopped", async () => {
    const store = await openTestStore();
    const blocks = [cfg({ name: "when-sec-watch", tool: "predicate", every: "10s", report_to: "sec-watch" })];
    reconcileProcesses(store, blocks);
    store.processSetState("when-sec-watch", ProcessStopped);

    reconcileProcesses(store, blocks);

    const [got] = store.processGet("when-sec-watch");
    expect(got.state).toBe(ProcessStopped);
  });
});

// Wake is lossy on purpose: a predicate firing again while the agent is still
// reading the first finding wants the agent to look, not two turns.
describe("AgentWorker wake", () => {
  it("is non-blocking and coalesces", async () => {
    // Go's &AgentWorker{wake: make(chan wakeReq, 1)} — a bare struct with only
    // the channel wake() touches.
    const w = Object.assign(Object.create(AgentWorker.prototype), {
      wakeCh: new Channel<wakeReq>(1),
      wakeOccupied: false,
      quit: new Channel<void>(0),
    }) as AgentWorker;

    expect(w.wake("first", 1)).toBe(true);
    expect(w.wake("second", 1)).toBe(false);

    const got = await w.wakeCh.recv();
    expect(got.value?.text).toBe("first");
  });
});
