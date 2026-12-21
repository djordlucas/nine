import { describe, expect, it } from "vitest";

import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import type { Store } from "../memory/db.js";
import type { Job } from "../memory/jobs.js";
import { newManager } from "../plugin/manager.js";
import { jobWaitPoll, jobsEnrichmentFn, newJobTools, type jobTools } from "./job_tools.js";
import { newJobWaiters } from "./job_waiters.js";
import "./index.js";

// Port of internal/runtime/job_tools_test.go.

// The Go test's Job{} leaves Backend unset (""), which is what routes
// cancel to the plugin backend branch.
const mkJob = (h: string, tool: string, plugin = "p"): Job => ({
  handle: h,
  backend: "",
  plugin,
  tool,
  backend_ref: "1",
  owner_id: "conv1",
  state: "running",
});

async function newJobTest(): Promise<[Store, jobTools]> {
  const store = await openTestStore();
  return [store, newJobTools(store, newManager(""), null, "conv1")];
}

describe("job tools", () => {
  it("renders every check state", async () => {
    const [store, jt] = await newJobTest();

    expect(jt.check(undefined, "job_missing")).toContain("no background job");

    store.jobCreate(mkJob("job_r", "scan"));
    store.jobUpdateLive("job_r", "running", "42%");
    expect(jt.check(undefined, "job_r")).toContain("still running");
    expect(jt.check(undefined, "job_r")).toContain("42%");

    store.jobFinish("job_r", "done", "the answer", "", "");
    expect(jt.check(undefined, "job_r")).toContain("finished");
    expect(jt.check(undefined, "job_r")).toContain("the answer");
  });

  it("wait returns on terminal and times out gracefully", async () => {
    const [store, jt] = await newJobTest();

    store.jobCreate(mkJob("job_w", "t"));

    // A short wait on a still-running job returns its progress, not an error.
    const out = await jt.wait(undefined, "job_w", 50);
    expect(out).toContain("still running");

    // Once terminal, wait returns the result immediately.
    store.jobFinish("job_w", "done", "done result", "", "");
    const out2 = await jt.wait(undefined, "job_w", 5000);
    expect(out2).toContain("done result");
  });

  it("lists and surfaces outstanding jobs", async () => {
    const [store, jt] = await newJobTest();

    expect(jt.list(undefined)).toContain("No outstanding");

    store.jobCreate(mkJob("job_a", "download"));
    const out = jt.list(undefined);
    expect(out).toContain("job_a");
    expect(out).toContain("download");

    // The context surfacing shows the same outstanding job, and nothing when
    // none.
    const surf = jobsEnrichmentFn(store, "conv1")(undefined, []);
    expect(surf).toContain("job_a");
    expect(jobsEnrichmentFn(store, "other")(undefined, [])).toBe("");
  });

  // With a waiter registry wired, job_wait wakes on the sweeper's signal
  // rather than a poll tick — so it returns well under the poll interval.
  it("wait wakes on the sweeper's signal", async () => {
    const store = await openTestStore();
    const waiters = newJobWaiters();
    const jt = newJobTools(store, newManager(""), waiters, "conv1");

    store.jobCreate(mkJob("job_s", "t"));

    void (async () => {
      await new Promise((r) => setTimeout(r, 50));
      store.jobFinish("job_s", "done", "the result", "", "");
      await waiters.signal("job_s");
    })();

    const start = Date.now();
    const out = await jt.wait(undefined, "job_s", 5000);
    const elapsed = Date.now() - start;
    expect(out).toContain("the result");
    expect(elapsed).toBeLessThan(jobWaitPoll);
  });

  it("waiter registry signals and cancels safely", async () => {
    const w = newJobWaiters();
    const [ch, unregister] = await w.register("h");

    // No signal yet: the channel does not resolve.
    const raced = await Promise.race([ch.recv().then(() => "signalled" as const), new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 100))]);
    expect(raced).toBe("timeout");
    await w.signal("h");
    await ch.recv();

    // A second waiter that is cancelled is simply removed; signalling is a
    // no-op.
    const [, unregister2] = await w.register("h");
    await unregister2();
    await w.signal("h"); // must not throw on the removed waiter
    await unregister(); // unregistering an already-signalled waiter is safe
  });

  it("covers every cancel branch", async () => {
    const [store, jt] = await newJobTest();

    expect(await jt.cancel(undefined, "nope")).toContain("no background job");

    store.jobCreate(mkJob("job_c", "t", "ghost"));
    // Plugin is not running in this bare manager → cannot cancel, but not an
    // error.
    const out = await jt.cancel(undefined, "job_c");
    expect(out).toContain("no longer running");

    store.jobFinish("job_c", "done", "", "", "");
    expect(await jt.cancel(undefined, "job_c")).toContain("already finished");
  });
});
