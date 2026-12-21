import { describe, expect, it } from "vitest";
import { PriorityBackground, PriorityConversation, PrioritySupervisor, type Provider, type Request, type Response } from "./provider.js";
import { newQueue } from "./queue.js";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe("Queue concurrency", () => {
  it("never exceeds max_concurrent=1", async () => {
    let inflight = 0;
    let maxSeen = 0;
    const prov: Provider = {
      async complete(): Promise<Response> {
        const n = ++inflight;
        if (n > maxSeen) maxSeen = n;
        await sleep(10);
        inflight--;
        return { text: "ok" } as unknown as Response;
      },
    };

    const q = newQueue(prov, 1);
    await Promise.all(
      Array.from({ length: 5 }, () => q.submit(undefined, PriorityBackground, {} as Request).catch(() => {})),
    );
    expect(maxSeen).toBe(1);
  });

  it("fills up to max_concurrent=3 but never exceeds it", async () => {
    let inflight = 0;
    let maxSeen = 0;
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    const prov: Provider = {
      async complete(): Promise<Response> {
        const n = ++inflight;
        if (n > maxSeen) maxSeen = n;
        await released;
        inflight--;
        return { text: "ok" } as unknown as Response;
      },
    };

    const q = newQueue(prov, 3);
    const all = Promise.all(
      Array.from({ length: 5 }, () => q.submit(undefined, PriorityBackground, {} as Request).catch(() => {})),
    );
    await sleep(50); // let the first 3 fill their slots
    release();
    await all;

    expect(maxSeen).toBeGreaterThanOrEqual(3);
    expect(maxSeen).toBeLessThanOrEqual(3);
  });
});

describe("Queue priority", () => {
  it("runs the highest-priority pending request when a slot opens", async () => {
    const order: number[] = [];
    let callN = 0;
    let firstUnblock!: () => void;
    const firstStarted = new Promise<void>((r) => {
      // resolved inside the provider on the first call
      void r;
    });
    let signalFirst!: () => void;
    const started = new Promise<void>((r) => (signalFirst = r));
    const unblock = new Promise<void>((r) => (firstUnblock = r));

    const prov: Provider = {
      async complete(_signal: AbortSignal | undefined, req: Request): Promise<Response> {
        const isFirst = callN === 0;
        callN++;
        if (isFirst) signalFirst();
        else await unblock.then(() => {});
        if (isFirst) await unblock; // the first request holds the slot until released
        order.push(req.maxTokens ?? 0);
        return { text: "ok" } as unknown as Response;
      },
    };
    void firstStarted;

    const q = newQueue(prov, 1);
    const jobs: Promise<unknown>[] = [];

    // Request 0 fills the slot.
    jobs.push(q.submit(undefined, PriorityBackground, { maxTokens: 0 } as Request).catch(() => {}));
    await started; // slot occupied, heap empty

    // Enqueue 4 low-priority and 1 high-priority request.
    for (let i = 1; i <= 4; i++) {
      jobs.push(q.submit(undefined, PriorityBackground, { maxTokens: i } as Request).catch(() => {}));
    }
    jobs.push(q.submit(undefined, PrioritySupervisor, { maxTokens: 99 } as Request).catch(() => {}));

    // Allow the parked requests to enter the heap.
    await sleep(30);

    // Release request 0: the highest-priority pending request runs next.
    firstUnblock();
    await Promise.all(jobs);

    expect(order).toHaveLength(6);
    expect(order[0]).toBe(0);
    expect(order[1]).toBe(99);
  });
});

describe("Queue cancellation", () => {
  it("returns promptly for an already-aborted signal", async () => {
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    const prov: Provider = {
      async complete(): Promise<Response> {
        await released;
        return { text: "ok" } as unknown as Response;
      },
    };

    const q = newQueue(prov, 1);
    void q.submit(undefined, PriorityBackground, {} as Request).catch(() => {});
    await sleep(10);

    const ctl = new AbortController();
    ctl.abort();
    const start = Date.now();
    const err = await q.submit(ctl.signal, PriorityBackground, {} as Request).catch((e: unknown) => e);
    expect(Date.now() - start).toBeLessThan(500);
    expect(err).toBeInstanceOf(Error);
    release();
  });
});

// fakeThinkingAwareProvider implements the thinking-aware shape.
function thinkingAware(supports: boolean): Provider {
  const p: Provider & { supportsThinking?: (signal: AbortSignal | undefined) => Promise<boolean> } = {
    async complete(): Promise<Response> {
      return {} as Response;
    },
  };
  p.supportsThinking = async () => supports;
  return p;
}

describe("Queue thinking capability", () => {
  it("reports supportsThinking from an aware provider, false otherwise", async () => {
    const q = newQueue(thinkingAware(true), 1);
    expect(await q.supportsThinking(undefined)).toBe(true);

    const q2 = newQueue(thinkingAware(false), 1);
    expect(await q2.supportsThinking(undefined)).toBe(false);

    const plain: Provider = { async complete(): Promise<Response> {
      return {} as Response;
    } };
    const q3 = newQueue(plain, 1);
    expect(await q3.supportsThinking(undefined)).toBe(false);
  });

  it("distinguishes known-unsupported from unknown", async () => {
    const q = newQueue(thinkingAware(true), 1);
    expect(await q.thinkingUnsupported(undefined)).toBe(false);

    const q2 = newQueue(thinkingAware(false), 1);
    expect(await q2.thinkingUnsupported(undefined)).toBe(true);

    const plain: Provider = { async complete(): Promise<Response> {
      return {} as Response;
    } };
    const q3 = newQueue(plain, 1);
    // Not thinking-aware → unknown, NOT unsupported (must not trigger the fallback).
    expect(await q3.thinkingUnsupported(undefined)).toBe(false);
  });
});

describe("Queue wait callbacks", () => {
  it("fires OnQueued/OnDequeued only for parked requests", async () => {
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let signalStarted!: () => void;
    const started = new Promise<void>((r) => (signalStarted = r));

    const prov: Provider = {
      async complete(): Promise<Response> {
        signalStarted();
        await released;
        return { text: "ok" } as unknown as Response;
      },
    };
    const q = newQueue(prov, 1);

    // First request takes the only slot: it never waits, so it sees neither callback.
    let firstQueued = 0;
    let firstDequeued = 0;
    const jobs: Promise<unknown>[] = [
      q.submit(undefined, PriorityConversation, {
        onQueued: () => firstQueued++,
        onDequeued: () => firstDequeued++,
      } as Request).catch(() => {}),
    ];
    await started; // the slot is taken

    // Second request has to park, so it sees OnQueued now and OnDequeued once
    // the first finishes.
    let queued!: () => void;
    const queuedP = new Promise<void>((r) => (queued = r));
    let dequeued!: () => void;
    const dequeuedP = new Promise<void>((r) => (dequeued = r));
    jobs.push(
      q.submit(undefined, PriorityConversation, {
        onQueued: () => queued(),
        onDequeued: () => dequeued(),
      } as Request).catch(() => {}),
    );

    await Promise.race([queuedP, sleep(1000).then(() => { throw new Error("OnQueued never fired"); })]);
    // OnDequeued must not fire while the slot is still busy.
    await sleep(20);
    // (If it had fired, dequeuedP would already be settled — checked after release.)
    release();
    await Promise.race([dequeuedP, sleep(1000).then(() => { throw new Error("OnDequeued never fired"); })]);
    await Promise.all(jobs);

    expect(firstQueued).toBe(0);
    expect(firstDequeued).toBe(0);
  });

  it("does not fire OnDequeued for a cancelled parked request", async () => {
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let signalStarted!: () => void;
    const started = new Promise<void>((r) => (signalStarted = r));

    const prov: Provider = {
      async complete(): Promise<Response> {
        signalStarted();
        await released;
        return { text: "ok" } as unknown as Response;
      },
    };
    const q = newQueue(prov, 1);

    const jobs: Promise<unknown>[] = [
      q.submit(undefined, PriorityConversation, {} as Request).catch(() => {}),
    ];
    await started;

    const ctl = new AbortController();
    let dequeued = 0;
    jobs.push(
      q.submit(ctl.signal, PriorityConversation, {
        onDequeued: () => dequeued++,
      } as Request).catch(() => {}),
    );
    await sleep(20); // let it park
    ctl.abort();

    release();
    await Promise.all(jobs);
    await sleep(20); // give a stray callback time to land
    expect(dequeued).toBe(0);
  });
});

describe("Queue depth", () => {
  it("reports pending and inflight against the configured limit", async () => {
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let started = 0;
    const prov: Provider = {
      async complete(): Promise<Response> {
        started++;
        await released;
        return { text: "ok" } as unknown as Response;
      },
    };

    const q = newQueue(prov, 2);

    // Before any work: empty and reporting the configured slot limit.
    expect(await q.depth()).toEqual({ pending: 0, inflight: 0, maxConcurrent: 2 });

    const total = 5;
    const jobs: Promise<unknown>[] = [];
    for (let i = 0; i < total; i++) {
      jobs.push(q.submit(undefined, PriorityBackground, {} as Request).catch(() => {}));
    }

    // Wait until both slots are filled and the rest have parked.
    const deadline = Date.now() + 2_000;
    for (;;) {
      const { pending, inflight } = await q.depth();
      if (inflight === 2 && pending === total - 2) break;
      if (Date.now() > deadline) {
        throw new Error(`queue never reached steady state: last depth = (${pending},${inflight})`);
      }
      await sleep(2);
    }
    expect(started).toBe(2); // only inflight requests run

    release();
    await Promise.all(jobs);

    // Drained.
    expect(await q.depth()).toMatchObject({ pending: 0, inflight: 0 });
  });
});

