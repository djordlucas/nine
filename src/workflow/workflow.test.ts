import { describe, expect, it } from "vitest";
import { newService, type Repository, type Step, type Workflow } from "./workflow.js";

interface notif {
  conversationID: string;
  message: string;
}

// fakeRepo is an in-memory Repository for testing Service without a database.
class fakeRepo implements Repository {
  workflows = new Map<string, Workflow>();
  notifs: notif[] = [];
  loadErr: Error | null = null;
  saveErr: Error | null = null;
  insertErr: Error | null = null;

  insert(id: string, name: string, agentID: string, steps: Step[], createdAt: string): void {
    if (this.insertErr !== null) throw this.insertErr;
    this.workflows.set(id, {
      id,
      name,
      status: "active",
      agent_id: agentID,
      steps: [...steps],
      created_at: createdAt,
      updated_at: createdAt,
    });
  }

  load(id: string): Workflow {
    if (this.loadErr !== null) throw this.loadErr;
    const w = this.workflows.get(id);
    if (w === undefined) throw new Error(`workflow ${id} not found`);
    return { ...w, steps: [...w.steps] };
  }

  save(id: string, steps: Step[], status: string): void {
    if (this.saveErr !== null) throw this.saveErr;
    const w = this.workflows.get(id);
    if (w === undefined) throw new Error(`workflow ${id} not found`);
    w.steps = [...steps];
    w.status = status;
  }

  listActive(agentID: string): Workflow[] {
    const out: Workflow[] = [];
    for (const w of this.workflows.values()) {
      if (w.status !== "active") continue;
      if (agentID !== "" && w.agent_id !== agentID) continue;
      out.push({ ...w });
    }
    return out;
  }

  listRecent(agentID: string, limit: number): Workflow[] {
    const out: Workflow[] = [];
    for (const w of this.workflows.values()) {
      if (w.status === "active") continue;
      if (agentID !== "" && w.agent_id !== agentID) continue;
      out.push({ ...w });
      if (out.length >= limit) break;
    }
    return out;
  }

  notify(conversationID: string, message: string): void {
    this.notifs.push({ conversationID, message });
  }
}

describe("Service.create", () => {
  it("persists a workflow with pending steps", () => {
    const repo = new fakeRepo();
    const svc = newService(repo);

    const res = svc.create("agent-1", "deploy", ["build", "test", "ship"]);
    expect(res.id).not.toBe("");
    expect(res.steps).toHaveLength(3);
    for (const [i, label] of ["build", "test", "ship"].entries()) {
      expect(res.steps[i]?.label).toBe(label);
      expect(res.steps[i]?.status).toBe("pending");
    }

    const w = repo.workflows.get(res.id);
    expect(w).toBeDefined();
    expect(w?.agent_id).toBe("agent-1");
    expect(w?.status).toBe("active");
  });

  it("requires a name", () => {
    const svc = newService(new fakeRepo());
    expect(() => svc.create("agent-1", "", ["a"])).toThrow();
  });
});

describe("Service.get", () => {
  it("returns the workflow by ID", () => {
    const svc = newService(new fakeRepo());
    const res = svc.create("agent-1", "deploy", ["build"]);
    const w = svc.get(res.id);
    expect(w.name).toBe("deploy");
  });

  it("throws for a missing workflow", () => {
    const svc = newService(new fakeRepo());
    expect(() => svc.get("missing")).toThrow();
  });
});

describe("Service.update", () => {
  it("advances a step", () => {
    const repo = new fakeRepo();
    const svc = newService(repo);
    const res = svc.create("agent-1", "deploy", ["build", "test"]);

    const upd = svc.update(res.id, "s0", "running", "", "");
    expect(upd.ok).toBe(true);
    expect(upd.workflow_status).toBe("active");
    expect(svc.get(res.id).steps[0]?.status).toBe("running");
  });

  it("auto-closes the workflow when every step is done", () => {
    const repo = new fakeRepo();
    const svc = newService(repo);
    const res = svc.create("agent-1", "deploy", ["build"]);

    svc.update(res.id, "s0", "running", "", "");
    const upd = svc.update(res.id, "s0", "done", "build ok", "");
    expect(upd.workflow_status).toBe("done");
    expect(svc.get(res.id).status).toBe("done");
  });

  it("auto-closes failed when any step fails", () => {
    const repo = new fakeRepo();
    const svc = newService(repo);
    const res = svc.create("agent-1", "deploy", ["build", "test"]);

    svc.update(res.id, "s0", "done", "", "");
    const upd = svc.update(res.id, "s1", "failed", "", "boom");
    expect(upd.workflow_status).toBe("failed");
  });

  it("refuses an unknown step", () => {
    const svc = newService(new fakeRepo());
    const res = svc.create("agent-1", "deploy", ["build"]);
    expect(() => svc.update(res.id, "no-such-step", "done", "", "")).toThrow();
  });

  it("discards the update on a cancelled workflow", () => {
    const repo = new fakeRepo();
    const svc = newService(repo);
    const res = svc.create("agent-1", "deploy", ["build"]);
    svc.cancel(res.id);

    const upd = svc.update(res.id, "s0", "done", "", "");
    expect(upd.discarded).toBe(true);
    expect(upd.workflow_status).toBe("cancelled");
  });

  it("notifies on a terminal step", () => {
    const repo = new fakeRepo();
    const svc = newService(repo);
    const res = svc.create("agent-1", "deploy", ["build"]);
    svc.update(res.id, "s0", "done", "all good", "");

    expect(repo.notifs).toHaveLength(1);
    expect(repo.notifs[0]?.conversationID).toBe("agent-1");
  });

  it("does not notify for a non-terminal status", () => {
    const repo = new fakeRepo();
    const svc = newService(repo);
    const res = svc.create("agent-1", "deploy", ["build"]);
    svc.update(res.id, "s0", "running", "", "");
    expect(repo.notifs).toHaveLength(0);
  });

  it("blocks starting a step whose dependency is pending", () => {
    const repo = new fakeRepo();
    const svc = newService(repo);
    const res = svc.create("agent-1", "deploy", ["build", "test"]);
    const w = svc.get(res.id);
    w.steps[1]!.depends_on = ["s0"];
    repo.save(res.id, w.steps, w.status);

    expect(() => svc.update(res.id, "s1", "running", "", "")).toThrow();
  });

  it("skips a step whose dependency failed", () => {
    const repo = new fakeRepo();
    const svc = newService(repo);
    const res = svc.create("agent-1", "deploy", ["build", "test"]);
    const w = svc.get(res.id);
    w.steps[1]!.depends_on = ["s0"];
    repo.save(res.id, w.steps, w.status);

    svc.update(res.id, "s0", "failed", "", "broke");
    svc.update(res.id, "s1", "running", "", "");

    const got = svc.get(res.id);
    expect(got.steps[1]?.status).toBe("skipped");
    expect(got.steps[1]?.failure_reason).not.toBe("");
  });

  it("allows starting when the dependency is done", () => {
    const repo = new fakeRepo();
    const svc = newService(repo);
    const res = svc.create("agent-1", "deploy", ["build", "test"]);
    const w = svc.get(res.id);
    w.steps[1]!.depends_on = ["s0"];
    repo.save(res.id, w.steps, w.status);

    svc.update(res.id, "s0", "done", "", "");
    svc.update(res.id, "s1", "running", "", "");

    expect(svc.get(res.id).steps[1]?.status).toBe("running");
  });
});

describe("Service.list", () => {
  it("returns active and recent workflows for the agent", () => {
    const svc = newService(new fakeRepo());
    const active = svc.create("agent-1", "active-one", ["a"]);
    const done = svc.create("agent-1", "done-one", ["a"]);
    svc.update(done.id, "s0", "done", "", "");

    const all = svc.list("agent-1");
    expect(all).toHaveLength(2);
    const ids = all.map((w) => w.id);
    expect(ids).toContain(active.id);
    expect(ids).toContain(done.id);
  });

  it("returns an empty array, never null", () => {
    const svc = newService(new fakeRepo());
    const all = svc.list("agent-1");
    expect(all).toEqual([]);
  });
});

describe("Service.scrub", () => {
  it("fails running steps as interrupted", () => {
    const repo = new fakeRepo();
    const svc = newService(repo);
    const res = svc.create("agent-1", "deploy", ["build", "test"]);
    svc.update(res.id, "s0", "running", "", "");

    expect(svc.scrub()).toBe(1);
    const w = svc.get(res.id);
    expect(w.steps[0]?.status).toBe("failed");
    expect(w.steps[0]?.failure_reason).toBe("interrupted");
  });

  it("returns 0 when nothing is running", () => {
    const svc = newService(new fakeRepo());
    svc.create("agent-1", "deploy", ["build"]);
    expect(svc.scrub()).toBe(0);
  });
});

describe("Service.fail", () => {
  it("fails a workflow by ID, marking every step cancelled", () => {
    const repo = new fakeRepo();
    const svc = newService(repo);
    const res = svc.create("agent-1", "deploy", ["build", "test"]);

    expect(svc.fail(res.id, false)).toBe(1);
    const w = svc.get(res.id);
    expect(w.status).toBe("failed");
    for (const st of w.steps) {
      expect(st.status).toBe("failed");
      expect(st.failure_reason).toBe("cancelled");
    }
  });

  it("fails every workflow when all is set", () => {
    const repo = new fakeRepo();
    const svc = newService(repo);
    const a = svc.create("agent-1", "a", ["x"]);
    const b = svc.create("agent-1", "b", ["x"]);

    expect(svc.fail("", true)).toBe(2);
    expect(svc.get(a.id).status).toBe("failed");
    expect(svc.get(b.id).status).toBe("failed");
  });

  it("requires an ID or all", () => {
    const svc = newService(new fakeRepo());
    expect(() => svc.fail("", false)).toThrow();
  });
});

describe("Service.cancel", () => {
  it("fails the running step, skips the pending ones", () => {
    const repo = new fakeRepo();
    const svc = newService(repo);
    const res = svc.create("agent-1", "deploy", ["build", "test", "ship"]);
    svc.update(res.id, "s0", "running", "", "");

    expect(svc.cancel(res.id)).toBe(3);
    const w = svc.get(res.id);
    expect(w.status).toBe("cancelled");
    expect(w.steps[0]?.status).toBe("failed");
    expect(w.steps[0]?.failure_reason).toBe("stopped");
    expect(w.steps[1]?.status).toBe("skipped");
    expect(w.steps[2]?.status).toBe("skipped");
  });

  it("requires an ID", () => {
    const svc = newService(new fakeRepo());
    expect(() => svc.cancel("")).toThrow();
  });
});

describe("Service.resetStep", () => {
  it("resets a failed step and reactivates the workflow", () => {
    const repo = new fakeRepo();
    const svc = newService(repo);
    const res = svc.create("agent-1", "deploy", ["build"]);
    svc.update(res.id, "s0", "failed", "", "boom");
    expect(svc.get(res.id).status).toBe("failed");

    svc.resetStep(res.id, "s0");
    const w = svc.get(res.id);
    expect(w.status).toBe("active");
    const st = w.steps[0]!;
    expect(st.status).toBe("pending");
    expect(st.result).toBe("");
    expect(st.failure_reason).toBe("");
  });

  it("refuses an unknown step", () => {
    const repo = new fakeRepo();
    const svc = newService(repo);
    const res = svc.create("agent-1", "deploy", ["build"]);
    expect(() => svc.resetStep(res.id, "no-such-step")).toThrow();
  });
});

describe("error propagation", () => {
  it("get propagates a repository error", () => {
    const repo = new fakeRepo();
    repo.loadErr = new Error("db unavailable");
    const svc = newService(repo);
    expect(() => svc.get("anything")).toThrow("db unavailable");
  });
});
