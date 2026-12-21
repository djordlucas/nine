import { describe, expect, it } from "vitest";

import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import type { Job } from "../memory/jobs.js";
import { newManager } from "../plugin/manager.js";
import { jobSweeper, markOrphanedJobsLost, newJobStarter } from "./jobs.js";

// Port of internal/runtime/jobs_hardening_test.go.

const mkJob = (h: string, backendRef: string): Job => ({
  handle: h,
  backend: "",
  plugin: "p",
  tool: "t",
  backend_ref: backendRef,
  owner_id: "conv1",
  state: "running",
});

// The per-conversation cap is enforced on admission: an over-cap start writes
// no row and tells the model, rather than accumulating jobs.
describe("jobStarter admission cap", () => {
  it("declines an over-cap start without writing a row", async () => {
    const store = await openTestStore();
    store.jobCreate(mkJob("a", "1"));
    store.jobCreate(mkJob("b", "2"));

    const js = newJobStarter(store, newManager(""), "conv1", 2);
    const out = await js.startJob(undefined, "p", "t", "3", "started");
    expect(out).toContain("maximum");
    // No new row was written.
    expect(store.jobCountOutstanding("conv1")).toBe(2);

    // Under the cap, a start records a row and returns a handle observation.
    store.jobFinish("a", "done", "", "", "");
    const out2 = await js.startJob(undefined, "p", "t", "4", "started");
    expect(out2).toContain("job_");
  });
});

// At boot every still-running row is marked lost and its owner notified.
describe("markOrphanedJobsLost", () => {
  it("marks running rows lost and notifies the owner", async () => {
    const store = await openTestStore();
    store.jobCreate({ ...mkJob("orphan", "1"), plugin: "p", tool: "scan" });

    expect(markOrphanedJobsLost(store)).toBe(1);
    const [got] = store.jobGet("orphan");
    expect(got.state).toBe("lost");
    const ns = store.notificationListPending("conv1") ?? [];
    expect(ns.length).toBe(1);
    expect(ns[0]!.message).toContain("orphan");
  });
});

// The sweeper fails a job past its lifetime bound and notifies the owner.
describe("jobSweeper", () => {
  it("expires a job past its age bound", async () => {
    const store = await openTestStore();
    store.jobCreate({ ...mkJob("old", "1"), plugin: "ghost" });

    // Let it age past a 1-second bound.
    await new Promise((r) => setTimeout(r, 1100));

    const sw = new jobSweeper(store, newManager(""), null, 1, 1);
    await sw.expireOverAge(undefined);

    const [got] = store.jobGet("old");
    expect(got.state).toBe("failed");
    expect(got.error).not.toBe("");
    const ns = store.notificationListPending("conv1") ?? [];
    expect(ns.length).toBe(1);
    expect(ns[0]!.message).toContain("time limit");
  });
});
