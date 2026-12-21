import { describe, expect, it } from "vitest";
import { Dispatcher } from "./dispatcher.js";
import { registerJobTools, JobToolNames, type JobTools } from "./register_jobs.js";
import { InterceptedDefs } from "./intercepted.js";

function fakeJobTools() {
  const f: {
    waitHandle: string;
    waitTimeoutMs: number;
    listCalled: boolean;
    cancelH: string;
    checkH: string;
    ops: JobTools;
  } = {
    waitHandle: "",
    waitTimeoutMs: 0,
    listCalled: false,
    cancelH: "",
    checkH: "",
    ops: null as never,
  };
  f.ops = {
    wait: (_signal, h: string, ms: number) => {
      f.waitHandle = h;
      f.waitTimeoutMs = ms;
      return "waited " + h;
    },
    check: (_signal, h: string) => {
      f.checkH = h;
      return "checked " + h;
    },
    list: () => {
      f.listCalled = true;
      return "listed";
    },
    cancel: (_signal, h: string) => {
      f.cancelH = h;
      return "cancelled " + h;
    },
  };
  return f;
}

const defaultJobWaitMs = 60_000;
const maxJobWaitMs = 600_000;

async function dispatchJob(d: Dispatcher, tool: string, args: unknown): Promise<string> {
  const res = await d.dispatch(undefined, tool, args);
  return res.output;
}

describe("job tools", () => {
  it("dispatch to the backing ops", async () => {
    const d = new Dispatcher();
    const f = fakeJobTools();
    registerJobTools(d, f.ops);

    // job_wait: default timeout when none is given.
    expect(await dispatchJob(d, "job_wait", { handle: "job_1" })).toBe("waited job_1");
    expect(f.waitHandle).toBe("job_1");
    expect(f.waitTimeoutMs).toBe(defaultJobWaitMs);

    // job_wait: explicit timeout, clamped to the max.
    await dispatchJob(d, "job_wait", { handle: "j", timeout_seconds: 99999 });
    expect(f.waitTimeoutMs).toBe(maxJobWaitMs);

    expect(await dispatchJob(d, "job_check", { handle: "job_2" })).toBe("checked job_2");
    expect(f.checkH).toBe("job_2");
    expect(await dispatchJob(d, "job_list", {})).toBe("listed");
    expect(f.listCalled).toBe(true);
    expect(await dispatchJob(d, "job_cancel", { handle: "job_3" })).toBe("cancelled job_3");
    expect(f.cancelH).toBe("job_3");
  });

  it("require a handle", async () => {
    const d = new Dispatcher();
    registerJobTools(d, fakeJobTools().ops);
    for (const tool of ["job_wait", "job_check", "job_cancel"]) {
      await expect(d.dispatch(undefined, tool, {}), tool).rejects.toThrow();
    }
  });

  it("are part of the intercepted tool set", () => {
    for (const name of JobToolNames) {
      expect(InterceptedDefs.some((def) => def.name === name), name).toBe(true);
    }
  });
});
