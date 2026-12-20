import { Channel } from "../util/channel.js";
import { Mutex } from "../util/mutex.js";
import { abortError, type Provider, type Request, type Response, type ThinkingAware, emptyResponse } from "./provider.js";
import { completeRetryingRateLimits, rateLimitWaitsMs, sleepCtx } from "./ratelimit.js";

interface QueueResult {
  resp: Response;
  err: Error | null;
}

interface QueueItem {
  signal: AbortSignal | undefined;
  req: Request;
  priority: number;
  resultCh: Channel<QueueResult>;
  index: number; // position in the heap; maintained by the heap functions
}

// itemHeap is a min-heap ordered by priority (lower value = higher priority).
// It replicates container/heap's up/down algorithms so ordering matches Go.

function heapSwap(h: QueueItem[], i: number, j: number): void {
  const a = h[i]!;
  const b = h[j]!;
  h[i] = b;
  h[j] = a;
  b.index = i;
  a.index = j;
}

function heapLess(h: QueueItem[], i: number, j: number): boolean {
  return h[i]!.priority < h[j]!.priority;
}

function heapUp(h: QueueItem[], j: number): void {
  for (;;) {
    // Go integer division truncates toward zero: (0-1)/2 == 0 there, -0.5 in JS.
    const i = Math.trunc((j - 1) / 2);
    if (i === j || !heapLess(h, j, i)) break;
    heapSwap(h, i, j);
    j = i;
  }
}

function heapDown(h: QueueItem[], i0: number, n: number): void {
  let i = i0;
  for (;;) {
    const j1 = 2 * i + 1;
    if (j1 >= n || j1 < 0) break;
    let j = j1;
    const j2 = j1 + 1;
    if (j2 < n && heapLess(h, j2, j1)) j = j2;
    if (!heapLess(h, j, i)) break;
    heapSwap(h, i, j);
    i = j;
  }
}

function heapPush(h: QueueItem[], item: QueueItem): void {
  item.index = h.length;
  h.push(item);
  heapUp(h, h.length - 1);
}

function heapPop(h: QueueItem[]): QueueItem {
  const n = h.length - 1;
  heapSwap(h, 0, n);
  heapDown(h, 0, n);
  const item = h.pop()!;
  item.index = -1;
  return item;
}

// abortRace settles with { kind: "abort" } when the signal aborts; it never
// settles for an undefined (background) signal.
function abortRace(signal: AbortSignal | undefined): Promise<{ kind: "abort" }> {
  if (signal === undefined) return new Promise(() => {});
  if (signal.aborted) return Promise.resolve({ kind: "abort" });
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve({ kind: "abort" }), { once: true });
  });
}

type SleepFn = (signal: AbortSignal | undefined, waitMs: number) => Promise<void>;

// Queue is a prioritized LLM request queue that limits concurrent provider
// calls to maxConcurrent. Higher-priority requests (lower integer) jump ahead
// of waiting lower-priority ones when a slot opens.
export class Queue {
  private provider: Provider;
  private maxConcurrent: number;
  private mu = new Mutex();
  private pending: QueueItem[] = [];
  private inflight = 0;
  // rateWaits and sleep are the waits before each retry of a rate-limited
  // request, and how they are waited; tests shorten them.
  private rateWaits: number[];
  private sleep: SleepFn;

  constructor(provider: Provider, maxConcurrent: number) {
    if (maxConcurrent < 1) maxConcurrent = 1;
    this.provider = provider;
    this.maxConcurrent = maxConcurrent;
    this.rateWaits = rateLimitWaitsMs;
    this.sleep = sleepCtx;
  }

  // submit enqueues a request at the given priority and blocks until the provider
  // returns or the signal aborts. Lower priority values run first.
  //
  // A request that has to wait for a slot gets req.onQueued when it is parked and
  // req.onDequeued when it starts; one that runs immediately gets neither. Both
  // fire on the queue's goroutines, so callers must treat them as concurrent.
  async submit(signal: AbortSignal | undefined, priority: number, req: Request): Promise<Response> {
    const item: QueueItem = {
      signal,
      req,
      priority,
      resultCh: new Channel<QueueResult>(1),
      index: -1,
    };

    const startNow = await this.mu.withLock(() => {
      if (this.inflight < this.maxConcurrent) {
        this.inflight++;
        return true;
      }
      heapPush(this.pending, item);
      return false;
    });

    if (startNow) {
      void this.run(item);
    } else {
      req.onQueued?.();
    }

    const outcome = await Promise.race([
      item.resultCh.recv().then((r) => ({ kind: "result" as const, r })),
      abortRace(signal),
    ]);
    if (outcome.kind === "abort") throw abortError(signal);
    const r = outcome.r;
    if (r.done) throw new Error("queue result channel closed without a result");
    if (r.value.err !== null) throw r.value.err;
    return r.value.resp;
  }

  // run executes item and then dispatches the next pending item if any.
  private async run(item: QueueItem): Promise<void> {
    let resp: Response;
    let err: Error | null = null;
    if (item.signal?.aborted) {
      resp = emptyResponse();
      err = abortError(item.signal);
    } else {
      try {
        resp = await completeRetryingRateLimits(item.signal, this.provider, item.req, this.rateWaits, this.sleep);
      } catch (e) {
        resp = emptyResponse();
        err = e as Error;
      }
    }

    // Non-blocking send: if the caller already left via abort the channel
    // is buffered(1) so this never blocks.
    void item.resultCh.send({ resp, err }).catch(() => {});

    const next = await this.mu.withLock(() => {
      this.inflight--;
      if (this.pending.length > 0) {
        const n = heapPop(this.pending);
        this.inflight++;
        return n;
      }
      return null;
    });
    if (next !== null) {
      // Submit leaves cancelled items in the heap, so skip the callback when
      // the caller has already gone: it would report a queue wait against
      // whatever turn is running now.
      if (next.req.onDequeued != null && !next.signal?.aborted) {
        next.req.onDequeued();
      }
      void this.run(next);
    }
  }

  // supportsThinking reports whether the underlying provider model supports
  // native extended thinking. Returns false if the provider does not implement ThinkingAware.
  // ThinkingAware implementations cache their probe, so this is cheap to call per turn.
  async supportsThinking(signal: AbortSignal | undefined): Promise<boolean> {
    const ta = this.provider as Partial<ThinkingAware>;
    if (typeof ta.supportsThinking === "function") {
      return await ta.supportsThinking.call(this.provider, signal);
    }
    return false;
  }

  // depth reports the queue's current load: pending is the number of requests
  // waiting for a slot, inflight the number executing now, and maxConcurrent the
  // slot limit. Surfaced in daemon status so operators can see LLM back-pressure.
  async depth(): Promise<{ pending: number; inflight: number; maxConcurrent: number }> {
    return await this.mu.withLock(() => ({
      pending: this.pending.length,
      inflight: this.inflight,
      maxConcurrent: this.maxConcurrent,
    }));
  }

  // thinkingUnsupported reports whether the provider is capability-aware AND its
  // model does not support native thinking — the exact trigger for the analysis-
  // pass fallback. Providers that don't implement ThinkingAware return false
  // (unknown ≠ unsupported), so they never get the fallback. This differs from
  // !supportsThinking, which is true for unknown providers too.
  async thinkingUnsupported(signal: AbortSignal | undefined): Promise<boolean> {
    const ta = this.provider as Partial<ThinkingAware>;
    if (typeof ta.supportsThinking !== "function") return false;
    return !(await ta.supportsThinking.call(this.provider, signal));
  }
}

// newQueue creates a Queue backed by provider, limiting concurrency.
export function newQueue(provider: Provider, maxConcurrent: number): Queue {
  return new Queue(provider, maxConcurrent);
}
