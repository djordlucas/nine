import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Dispatcher, type HandlerFn } from "./dispatcher.js";
import { registerRunAgent, registerRunAgents } from "./register_subagents.js";
import type { SubAgentTask, SubAgentResult } from "./types.js";
import { newManager, type Manager, type Plugin } from "../plugin/manager.js";

// newWithHandler returns a Dispatcher with a custom handler injected for testing.
function newWithHandler(toolName: string, fn: HandlerFn): Dispatcher {
  const d = new Dispatcher();
  d.injectHandler(toolName, fn);
  return d;
}

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../dist/plugin/testplugin/main.js",
);

// The manager spawns binary paths directly (Go: a built binary), so tests use
// an executable wrapper named like the Go fixture binary.
function buildTestplugin(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nine-agent-"));
  const bin = path.join(dir, "testplugin");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, { mode: 0o755 });
  return bin;
}

const bins: string[] = [];
const started: Array<[Plugin, Manager]> = [];
afterEach(async () => {
  for (const [p, m] of started.splice(0)) {
    await m.stop(p).catch(() => {});
  }
  for (const b of bins.splice(0)) rmSync(path.dirname(b), { recursive: true, force: true });
});

describe("dispatch", () => {
  it("calls a valid tool", async () => {
    const d = newWithHandler("echo", (_signal, args) => "echoed: " + JSON.stringify(args));

    const res = await d.dispatch(undefined, "echo", { msg: "hello" });
    expect(res.output).toBe('echoed: {"msg":"hello"}');
    expect(res.truncated).toBe(false);
  });

  // When a tool call arrives with nil/empty args (after provider
  // sanitization), the dispatcher must pass {} to the handler.
  it("normalizes nil args to an empty object", async () => {
    let receivedArgs: unknown;
    const d = newWithHandler("test_tool", (_signal, args) => {
      receivedArgs = args;
      return "ok";
    });

    const res = await d.dispatch(undefined, "test_tool", undefined);
    expect(res.output).toBe("ok");
    expect(receivedArgs).toEqual({});
  });

  it("errors on an unknown tool", async () => {
    const d = new Dispatcher();
    const err = await d.dispatch(undefined, "no_such_tool", {}).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).not.toBeNull();
    expect((err as Error).message).toContain("no_such_tool");
  });

  it("truncates oversized output", async () => {
    // Output larger than maxOutputTokens (2048 tokens ≈ 8192 chars).
    const bigOutput = "a".repeat(10_000);
    const d = newWithHandler("big", () => bigOutput);

    const res = await d.dispatch(undefined, "big", {});
    expect(res.truncated).toBe(true);
    expect(res.output.length).toBeLessThan(bigOutput.length);
    expect(res.output).toContain("[output truncated]");
  });

  it("does not truncate output exactly at the limit", async () => {
    const atLimit = "a".repeat(2048 * 4);
    const d = newWithHandler("tool", () => atLimit);
    const res = await d.dispatch(undefined, "tool", {});
    expect(res.truncated).toBe(false);
  });

  it("fires the post-call hook", async () => {
    const d = newWithHandler("tool", () => "result");

    let gotName = "";
    let gotArgs: unknown;
    let gotOutput = "";
    d.addHook("tool", (name, args, output) => {
      gotName = name;
      gotArgs = args;
      gotOutput = output;
    });

    const args = { x: 1 };
    await d.dispatch(undefined, "tool", args);

    expect(gotName).toBe("tool");
    expect(gotArgs).toEqual(args);
    expect(gotOutput).toBe("result");
  });

  it("does not fire the hook when the tool errors", async () => {
    const d = newWithHandler("fail", () => {
      throw new Error("deadline exceeded");
    });

    let called = false;
    d.addHook("fail", () => {
      called = true;
    });
    await d.dispatch(undefined, "fail", {}).catch(() => {});
    expect(called).toBe(false);
  });

  it("registers a running plugin's tools", async () => {
    const bin = buildTestplugin();
    bins.push(bin);

    const mgr = newManager("");
    const p = await mgr.start(bin);
    started.push([p, mgr]);

    const d = new Dispatcher();
    d.registerPlugin(mgr, p);

    const res = await d.dispatch(undefined, "echo", { message: "hello" });
    // testplugin echoes args back as output.
    expect(res.output).toBe('{"message":"hello"}');
  });
});

// ---- run_agent / run_agents ----

describe("run_agent", () => {
  it("passes task and context to the handler", async () => {
    let gotTask = "";
    let gotExtraCtx = "";
    const d = new Dispatcher();
    registerRunAgent(d, (_signal, task, extraCtx) => {
      gotTask = task;
      gotExtraCtx = extraCtx;
      return "sub-agent result";
    });

    const res = await d.dispatch(undefined, "run_agent", { task: "do the thing", context: "some context" });
    expect(res.output).toBe("sub-agent result");
    expect(gotTask).toBe("do the thing");
    expect(gotExtraCtx).toBe("some context");
  });

  it("yields empty context when the field is absent", async () => {
    const d = new Dispatcher();
    let gotExtraCtx = "sentinel";
    registerRunAgent(d, (_signal, _task, extraCtx) => {
      gotExtraCtx = extraCtx;
      return "done";
    });

    await d.dispatch(undefined, "run_agent", { task: "simple task" });
    expect(gotExtraCtx).toBe("");
  });

  it("propagates the handler's error", async () => {
    const d = new Dispatcher();
    registerRunAgent(d, () => {
      throw new Error("sub-agent failed");
    });

    const err = await d.dispatch(undefined, "run_agent", { task: "failing task" }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).not.toBeNull();
    expect((err as Error).message).toContain("sub-agent failed");
  });

  it("refuses non-object args", async () => {
    const d = new Dispatcher();
    registerRunAgent(d, () => "should not reach");

    // The TS dispatcher carries args as parsed JSON; a bare string stands in
    // for the unparseable raw message Go feeds the same handler.
    const err = await d.dispatch(undefined, "run_agent", "a bare string").then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).not.toBeNull();
  });
});

describe("run_agents", () => {
  it("returns one result per task", async () => {
    const d = new Dispatcher();
    registerRunAgents(d, (_signal, tasks: SubAgentTask[]) =>
      tasks.map((tk) => ({ task: tk.task, result: "result for " + tk.task, err: null })),
    );

    const res = await d.dispatch(undefined, "run_agents", {
      tasks: [{ task: "task A" }, { task: "task B" }],
    });
    for (const want of ['"done"', "task A", "task B", "result for task A"]) {
      expect(res.output).toContain(want);
    }
  });

  it("renders a timeout without an error field", async () => {
    const d = new Dispatcher();
    registerRunAgents(d, (_signal, tasks: SubAgentTask[]): SubAgentResult[] => [
      {
        task: tasks[0]!.task,
        result: "",
        err: new Error("context deadline exceeded"),
      },
    ]);

    const res = await d.dispatch(undefined, "run_agents", {
      tasks: [{ task: "slow task" }],
      timeout_seconds: 1,
    });
    expect(res.output).toContain('"timed_out"');
    expect(res.output).not.toContain('"error"');
  });

  it("renders mixed done/failed/timed_out", async () => {
    const d = new Dispatcher();
    registerRunAgents(d, (_signal, tasks: SubAgentTask[]): SubAgentResult[] => [
      { task: tasks[0]!.task, result: "ok", err: null },
      { task: tasks[1]!.task, result: "", err: new Error("boom") },
      { task: tasks[2]!.task, result: "", err: new Error("context deadline exceeded") },
    ]);

    const res = await d.dispatch(undefined, "run_agents", {
      tasks: [{ task: "A" }, { task: "B" }, { task: "C" }],
    });
    for (const want of ['"done"', '"failed"', '"timed_out"', "boom"]) {
      expect(res.output).toContain(want);
    }
  });

  it("refuses non-object args", async () => {
    const d = new Dispatcher();
    registerRunAgents(d, () => []);

    const err = await d.dispatch(undefined, "run_agents", "a bare string").then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).not.toBeNull();
  });

  it("propagates the signal", async () => {
    const d = new Dispatcher();
    let gotSignal: AbortSignal | undefined;
    registerRunAgents(d, (signal) => {
      gotSignal = signal;
      return [];
    });

    const ac = new AbortController();
    await d.dispatch(ac.signal, "run_agents", { tasks: [] });
    expect(gotSignal).toBe(ac.signal);
  });
});

// The dispatch half of per-turn live grants (adr/agents-concept.md A7, Q32):
// refreshPlugins swaps the plugin-backed handlers to the manager's current
// roster, honoring the role allowlist, so a tool installed after the loop was
// built is callable from the next turn and a removed one is gone — between
// turns, never mid-turn.
describe("refreshPlugins", () => {
  it("swaps plugin tools across refreshes", async () => {
    const bin = buildTestplugin();
    bins.push(bin);

    const mgr = newManager("");
    const p = await mgr.start(bin);
    started.push([p, mgr]);

    const d = new Dispatcher();
    expect(d.has("echo")).toBe(false);

    // No allow filter: the running plugin's tools register.
    await d.refreshPlugins(mgr, null);
    expect(d.has("echo")).toBe(true);

    // The role allowlist still applies across a refresh (R-ROLE.4 boundary
    // 2): a plugin tool outside the role's set is never callable.
    await d.refreshPlugins(mgr, (name: string) => name !== "echo");
    expect(d.has("echo")).toBe(false);
    await d.refreshPlugins(mgr, (name: string) => name === "echo");
    expect(d.has("echo")).toBe(true);

    // A stopped plugin's tools disappear on the next refresh.
    await mgr.stop(p);
    await d.refreshPlugins(mgr, null);
    expect(d.has("echo")).toBe(false);
  });
});
