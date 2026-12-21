import { describe, expect, it } from "vitest";

import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import { EvGoalCreated } from "../memory/journal_state.js";
import type { Store } from "../memory/db.js";
import type { JournalEvent } from "../protocol/types.js";
import { dial, makeFactory, seqProvider, startDaemon } from "./harness.test.js";
import { followStart } from "./journal_follow.js";
import "./index.js";

// Port of internal/runtime/journal_follow_test.go.

describe("followStart", () => {
  it("picks the feed's starting seq", () => {
    const cases: Array<{ name: string; after: number; tail: number; oldest: number; latest: number; want: number; reset: boolean }> = [
      { name: "new, empty journal", after: 0, tail: 50, oldest: 0, latest: 0, want: 0, reset: false },
      { name: "new, from now", after: 0, tail: 0, oldest: 1, latest: 100, want: 100, reset: false },
      { name: "new, with a tail", after: 0, tail: 10, oldest: 1, latest: 100, want: 90, reset: false },
      { name: "new, tail past the oldest", after: 0, tail: 500, oldest: 60, latest: 100, want: 59, reset: false },
      { name: "new, tail capped", after: 0, tail: 5000, oldest: 1, latest: 20000, want: 19000, reset: false },
      { name: "resume", after: 80, tail: 0, oldest: 1, latest: 100, want: 80, reset: false },
      { name: "resume at the end", after: 100, tail: 0, oldest: 1, latest: 100, want: 100, reset: false },
      { name: "resume just before the oldest", after: 59, tail: 0, oldest: 60, latest: 100, want: 59, reset: false },
      { name: "resume into scrubbed events", after: 40, tail: 0, oldest: 60, latest: 100, want: 100, reset: true },
      { name: "resume after a full scrub", after: 40, tail: 0, oldest: 0, latest: 100, want: 100, reset: true },
      { name: "resume caught up after a full scrub", after: 100, tail: 0, oldest: 0, latest: 100, want: 100, reset: false },
      { name: "a seq never assigned", after: 500, tail: 0, oldest: 1, latest: 100, want: 100, reset: true },
      { name: "too far behind", after: 5, tail: 0, oldest: 1, latest: 20000, want: 20000, reset: true },
    ];
    for (const c of cases) {
      const [got, reset] = followStart(c.after, c.tail, c.oldest, c.latest);
      expect(got, c.name).toBe(c.want);
      expect(reset, c.name).toBe(c.reset);
    }
  });
});

// followHarness is a daemon over a real store whose journal writes ring the
// followers, as assembly wires it.
async function followHarness(): Promise<[Store, string]> {
  const store = await openTestStore();
  const [d, sock] = await startDaemon(makeFactory(seqProvider([])), null, null);
  d.configureMemory(store);
  store.onJournal(() => d.journalWritten());
  return [store, sock];
}

// nextBatch reads one journal batch, failing the test after a few seconds.
async function nextBatch(c: Awaited<ReturnType<typeof dial>>): Promise<JournalEvent[]> {
  return Promise.race([
    c.nextJournal(),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("no journal batch within 5s")), 5000)),
  ]);
}

describe("journal follow", () => {
  it("streams new events", async () => {
    const [store, sock] = await followHarness();
    store.goalCreate("g-old", "before", "", "");

    // A new follower starts from now: the goal created before is not sent.
    const f = await dial(sock);
    const [start, reset] = await f.followJournal(0, 0);
    expect(reset).toBe(false);
    expect(start).toBe(1);
    store.goalCreate("g-new", "after", "", "");
    const evs = await nextBatch(f);
    expect(evs.length).toBe(1);
    expect(evs[0]!.type).toBe(EvGoalCreated);
    expect(evs[0]!.agent_id).toBe("g-new");
    expect(evs[0]!.seq).toBe(2);

    // One with a tail gets the backlog first.
    const tailed = await dial(sock);
    const [tstart] = await tailed.followJournal(0, 10);
    expect(tstart).toBe(0);
    const tailEvs = await nextBatch(tailed);
    expect(tailEvs.length).toBe(2);

    // A returning one resumes after its seq.
    const back = await dial(sock);
    const [bstart, breset] = await back.followJournal(1, 0);
    expect(breset).toBe(false);
    expect(bstart).toBe(1);
    const backEvs = await nextBatch(back);
    expect(backEvs.length).toBe(1);
    expect(backEvs[0]!.seq).toBe(2);

    // One from another journal is told to reload.
    const other = await dial(sock);
    const [ostart, oreset] = await other.followJournal(99, 0);
    expect(oreset).toBe(true);
    expect(ostart).toBe(2);
  }, 15_000);

  it("lists human requests over the wire", async () => {
    const [store, sock] = await followHarness();
    store.humanRequestCreate("q1", "conv1", "Ship it?", ["yes", "no"], new Date(Date.now() + 3_600_000));
    const qs = await (await dial(sock)).listHumanRequests();
    expect(qs.length).toBe(1);
    expect(qs[0]!.id).toBe("q1");
    expect(qs[0]!.agent_id).toBe("conv1");
    expect(qs[0]!.options!.length).toBe(2);
  });
});
