import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import { JobBackendPlugin, type Job } from "./jobs.js";
import "./jobs.js";

function job(handle: string, over: Partial<Job> = {}): Job {
  return {
    handle,
    backend: JobBackendPlugin,
    plugin: "p",
    tool: "t",
    backend_ref: "1",
    owner_id: "me",
    state: "running",
    ...over,
  };
}

// Port of internal/memory/jobs_test.go.
describe("plugin job lifecycle", () => {
  it("creates, updates live, finishes", async () => {
    const store = await openTestStore();
    store.jobCreate(job("job_abc", {
      plugin: "scanner",
      tool: "scan",
      backend_ref: "j1",
      owner_id: "conv1",
      ack: "started scan",
    }));

    const [got, ok] = store.jobGet("job_abc");
    expect(ok).toBe(true);
    expect(got.plugin).toBe("scanner");
    expect(got.backend_ref).toBe("j1");
    expect(got.ack).toBe("started scan");

    // Running list includes it; a live update refreshes state and progress.
    store.jobUpdateLive("job_abc", "running", "42%");
    const running = store.jobsRunning()!;
    expect(running).toHaveLength(1);
    expect(running[0]!.progress).toBe("42%");

    // Finishing drops it from the running list.
    store.jobFinish("job_abc", "done", "the result", "", "");
    expect(store.jobsRunning() ?? []).toHaveLength(0);
    const [fin] = store.jobGet("job_abc");
    expect(fin.state).toBe("done");
    expect(fin.output).toBe("the result");
    expect(fin.finished_at ?? "").not.toBe("");
  });

  it("guards finish as terminal against late polls", async () => {
    const store = await openTestStore();
    store.jobCreate(job("j"));
    store.jobFinish("j", "done", "first", "", "");

    // A late poll must not overwrite a terminal row.
    store.jobUpdateLive("j", "running", "late");
    store.jobFinish("j", "failed", "second", "", "boom");
    const [got] = store.jobGet("j");
    expect(got.state).toBe("done");
    expect(got.output).toBe("first");
    expect(got.progress).not.toBe("late");
  });

  it("counts outstanding and marks lost on restart", async () => {
    const store = await openTestStore();
    store.jobCreate(job("r1", { backend_ref: "1" }));
    store.jobCreate(job("r2", { backend_ref: "2" }));
    store.jobCreate(job("d1", { backend_ref: "3" }));
    store.jobFinish("d1", "done", "", "", "");

    expect(store.jobCountOutstanding("me")).toBe(2);

    const lost = store.jobsMarkLost("daemon restarted")!;
    expect(lost).toHaveLength(2);
    for (const j of lost) {
      expect(j.state).toBe("lost");
      expect(j.error ?? "").not.toBe("");
    }
    // The done job is untouched; nothing is outstanding anymore.
    expect(store.jobCountOutstanding("me")).toBe(0);
    expect(store.jobGet("d1")[0].state).toBe("done");
  });

  it("surfaces jobs due for poll with backoff", async () => {
    const store = await openTestStore();
    store.jobCreate(job("j"));

    // Just created (updated_at = now): not yet due under a 1s base cadence.
    expect(store.jobsDueForPoll(1, 30, 60) ?? []).toHaveLength(0);

    await new Promise((r) => setTimeout(r, 1100));

    // Aged past the base cadence: now due.
    expect(store.jobsDueForPoll(1, 30, 60)).toHaveLength(1);
    // A poll refreshes updated_at, so it is not due again right away.
    store.jobUpdateLive("j", "running", "");
    expect(store.jobsDueForPoll(1, 30, 60) ?? []).toHaveLength(0);
  });

  it("expires only when enabled and aged", async () => {
    const store = await openTestStore();
    store.jobCreate(job("j"));
    // maxSeconds <= 0 disables expiry; a fresh job is well within any positive age.
    expect(store.jobsExpire(0, "x") ?? []).toHaveLength(0);
    expect(store.jobsExpire(3600, "x") ?? []).toHaveLength(0);
  });

  it("summarizes outstanding jobs per owner", async () => {
    const store = await openTestStore();
    store.jobCreate(job("a", { tool: "scan" }));
    store.jobCreate(job("b", { backend_ref: "2" }));
    store.jobCreate(job("c", { backend_ref: "3", owner_id: "other" }));
    store.jobFinish("b", "done", "", "", "");

    const out = store.jobsOutstandingSummary("me")!;
    expect(out).toHaveLength(1);
    expect(out[0]!.handle).toBe("a");
    expect(out[0]!.tool).toBe("scan");
    expect(out[0]!.age_seconds).toBeGreaterThanOrEqual(0);
  });
});
