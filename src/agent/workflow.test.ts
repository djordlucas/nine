import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Dispatcher } from "./dispatcher.js";
import { registerWorkflowTools } from "./register_workflow.js";
import { open as openStore, type Store } from "../memory/db.js";
import "../memory/workflows.js";
import type { SubAgentSpawnFn } from "./types.js";

const stores: Store[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function newWorkflowStore(): Promise<Store> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nine-wf-"));
  dirs.push(dir);
  const store = await openStore(path.join(dir, "test.db"));
  stores.push(store);
  return store;
}

function wfDispatcher(store: Store, agentID: string, spawnFn: SubAgentSpawnFn): Dispatcher {
  const d = new Dispatcher();
  registerWorkflowTools(d, agentID, store, spawnFn);
  return d;
}

const okSpawn: SubAgentSpawnFn = async () => "ok";

// --- RegisterWorkflowTools ---

describe("workflow_create", () => {
  it("creates a workflow with pending steps", async () => {
    const store = await newWorkflowStore();
    const d = wfDispatcher(store, "agent-1", okSpawn);

    const res = await d.dispatch(undefined, "workflow_create", {
      name: "my plan",
      steps: ["step A", "step B"],
    });

    const out = JSON.parse(res.output) as {
      id: string;
      steps: Array<{ id: string; label: string; status: string }>;
    };
    expect(out.id).not.toBe("");
    expect(out.steps).toHaveLength(2);
    expect(out.steps[0]!.label).toBe("step A");
    expect(out.steps[1]!.label).toBe("step B");
    for (const s of out.steps) {
      expect(s.status).toBe("pending");
    }
  });

  it("injects the agent ID", async () => {
    const store = await newWorkflowStore();
    const d = wfDispatcher(store, "my-agent-id", okSpawn);

    await d.dispatch(undefined, "workflow_create", { name: "test", steps: ["step"] });

    const workflows = store.workflowList("my-agent-id");
    expect(workflows).toHaveLength(1);
    expect(workflows[0]!.agent_id).toBe("my-agent-id");
  });

  // Two Wires with different agentIDs bind their workflows to the correct
  // agent.
  it("isolates workflows per agent", async () => {
    const store = await newWorkflowStore();
    const d1 = wfDispatcher(store, "agent-alpha", okSpawn);
    const d2 = wfDispatcher(store, "agent-beta", okSpawn);

    for (const d of [d1, d2]) {
      await d.dispatch(undefined, "workflow_create", { name: "test", steps: ["s"] });
    }

    expect(store.workflowList("agent-alpha")).toHaveLength(1);
    expect(store.workflowList("agent-beta")).toHaveLength(1);
  });

  it("errors on non-object args", async () => {
    const store = await newWorkflowStore();
    const d = wfDispatcher(store, "a", okSpawn);
    await expect(d.dispatch(undefined, "workflow_create", "bad")).rejects.toThrow();
  });
});

describe("workflow_get", () => {
  it("returns the workflow", async () => {
    const store = await newWorkflowStore();
    const result = store.workflowCreate("agent-1", "test wf", ["solo"]);
    const d = wfDispatcher(store, "agent-1", okSpawn);

    const res = await d.dispatch(undefined, "workflow_get", { workflow_id: result.id });
    expect(res.output).toContain(result.id);
    expect(res.output).toContain("test wf");
  });

  it("errors on non-object args", async () => {
    const store = await newWorkflowStore();
    const d = wfDispatcher(store, "a", okSpawn);
    await expect(d.dispatch(undefined, "workflow_get", "bad")).rejects.toThrow();
  });
});

describe("workflow_update", () => {
  it("updates a step's status and result", async () => {
    const store = await newWorkflowStore();
    const result = store.workflowCreate("agent-1", "update test", ["step"]);
    const d = wfDispatcher(store, "agent-1", okSpawn);

    const res = await d.dispatch(undefined, "workflow_update", {
      workflow_id: result.id,
      step_id: result.steps[0]!.id,
      status: "done",
      result: "great",
    });
    expect(res.output).toContain('"ok"');

    const wf = store.workflowGet(result.id);
    expect(wf.steps[0]!.status).toBe("done");
    expect(wf.steps[0]!.result).toBe("great");
  });

  it("errors on non-object args", async () => {
    const store = await newWorkflowStore();
    const d = wfDispatcher(store, "a", okSpawn);
    await expect(d.dispatch(undefined, "workflow_update", "bad")).rejects.toThrow();
  });
});

describe("workflow_list", () => {
  it("lists only the wiring agent's workflows", async () => {
    const store = await newWorkflowStore();
    store.workflowCreate("agent-1", "alpha", ["s"]);
    store.workflowCreate("agent-2", "beta", ["s"]);

    const d = wfDispatcher(store, "agent-1", okSpawn);
    const res = await d.dispatch(undefined, "workflow_list", {});
    expect(res.output).toContain("alpha");
    expect(res.output).not.toContain("beta");
  });

  it("succeeds with no workflows", async () => {
    const store = await newWorkflowStore();
    const d = wfDispatcher(store, "agent-X", okSpawn);
    await expect(d.dispatch(undefined, "workflow_list", {})).resolves.toBeTruthy();
  });
});

describe("workflow_retry_step", () => {
  it("spawns a sub-agent and records the result", async () => {
    const store = await newWorkflowStore();
    const result = store.workflowCreate("agent-1", "retry test", ["run tests"]);
    const wfID = result.id;
    const stepID = result.steps[0]!.id;
    // Mark as failed first.
    store.workflowUpdate(wfID, stepID, "failed", "", "it broke");

    let spawnedTask = "";
    const spawnFn: SubAgentSpawnFn = async (_signal, task: string) => {
      spawnedTask = task;
      return "tests passed on retry";
    };

    const d = wfDispatcher(store, "agent-1", spawnFn);
    const res = await d.dispatch(undefined, "workflow_retry_step", {
      workflow_id: wfID,
      step_id: stepID,
    });
    expect(spawnedTask).toBe("run tests");
    expect(res.output).toContain("tests passed on retry");

    const wf = store.workflowGet(wfID);
    expect(wf.steps[0]!.status).toBe("done");
  });

  it("surfaces a spawn error", async () => {
    const store = await newWorkflowStore();
    const result = store.workflowCreate("agent-1", "error retry", ["failing step"]);
    store.workflowUpdate(result.id, result.steps[0]!.id, "failed", "", "it broke");

    const spawnFn: SubAgentSpawnFn = async () => {
      throw new Error("spawn failed");
    };
    const d = wfDispatcher(store, "agent-1", spawnFn);
    const err = await d
      .dispatch(undefined, "workflow_retry_step", {
        workflow_id: result.id,
        step_id: result.steps[0]!.id,
      })
      .then(() => null, (e: unknown) => e);
    expect(err).not.toBeNull();
    expect((err as Error).message).toContain("spawn failed");
  });

  it("errors on non-object args", async () => {
    const store = await newWorkflowStore();
    const d = wfDispatcher(store, "a", okSpawn);
    await expect(d.dispatch(undefined, "workflow_retry_step", "bad")).rejects.toThrow();
  });

  it("propagates the signal", async () => {
    const store = await newWorkflowStore();
    const result = store.workflowCreate("a", "ctx test", ["step"]);
    store.workflowUpdate(result.id, result.steps[0]!.id, "failed", "", "broke");

    let spawnSignal: AbortSignal | undefined;
    const d = wfDispatcher(store, "a", async (signal) => {
      spawnSignal = signal;
      return "ok";
    });

    const ac = new AbortController();
    await d.dispatch(ac.signal, "workflow_retry_step", {
      workflow_id: result.id,
      step_id: result.steps[0]!.id,
    });
    expect(spawnSignal).toBe(ac.signal);
  });
});

describe("workflow_run_step", () => {
  it("runs a pending step and auto-closes a single-step workflow", async () => {
    const store = await newWorkflowStore();
    const result = store.workflowCreate("agent-1", "run test", ["write the report"]);
    const wfID = result.id;
    const stepID = result.steps[0]!.id;

    let spawnedTask = "";
    const spawnFn: SubAgentSpawnFn = async (_signal, task: string) => {
      spawnedTask = task;
      return "report written";
    };

    const d = wfDispatcher(store, "agent-1", spawnFn);
    const res = await d.dispatch(undefined, "workflow_run_step", {
      workflow_id: wfID,
      step_id: stepID,
    });
    expect(spawnedTask).toBe("write the report");
    expect(res.output).toContain("report written");

    const wf = store.workflowGet(wfID);
    expect(wf.steps[0]!.status).toBe("done");
    expect(wf.status).toBe("done"); // single step, auto-closed
  });

  it("refuses a non-pending step", async () => {
    const store = await newWorkflowStore();
    const result = store.workflowCreate("agent-1", "not pending", ["already running"]);
    store.workflowUpdate(result.id, result.steps[0]!.id, "running", "", "");

    let spawned = false;
    const d = wfDispatcher(store, "agent-1", async () => {
      spawned = true;
      return "ok";
    });

    const err = await d
      .dispatch(undefined, "workflow_run_step", {
        workflow_id: result.id,
        step_id: result.steps[0]!.id,
      })
      .then(() => null, (e: unknown) => e);
    expect(err).not.toBeNull();
    expect((err as Error).message).toContain("running");
    expect(spawned).toBe(false);
  });

  it("records the spawn error as the step's failure reason", async () => {
    const store = await newWorkflowStore();
    const result = store.workflowCreate("agent-1", "error run", ["failing step"]);
    const d = wfDispatcher(store, "agent-1", async () => {
      throw new Error("spawn failed");
    });

    const err = await d
      .dispatch(undefined, "workflow_run_step", {
        workflow_id: result.id,
        step_id: result.steps[0]!.id,
      })
      .then(() => null, (e: unknown) => e);
    expect(err).not.toBeNull();

    const wf = store.workflowGet(result.id);
    expect(wf.steps[0]!.status).toBe("failed");
    expect(wf.steps[0]!.failure_reason).toBe("spawn failed");
  });

  it("errors on non-object args", async () => {
    const store = await newWorkflowStore();
    const d = wfDispatcher(store, "a", okSpawn);
    await expect(d.dispatch(undefined, "workflow_run_step", "bad")).rejects.toThrow();
  });
});
