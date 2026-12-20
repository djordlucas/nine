import { log } from "../util/logger.js";
import { Mutex } from "../util/mutex.js";
import type { SessionEvent } from "../memory/events.js";

// EventSink persists session execution events to the durable journal
// (adr/event-log.md). For observability-tier events (the v1 taxonomy: turn
// boundaries, LLM request/response, tool calls, context updates, sub-agent
// lifecycle) Append is non-blocking and best-effort — it must never stall a
// turn — so a full buffer drops the event rather than blocking. Close drains
// any buffered events and stops the writer.
export interface EventSink {
  append(ev: SessionEvent): void;
  close(): Promise<void>;
}

// sessionEventStore is the store subset the SQL sink needs. It keeps the sink
// testable with a fake and avoids depending on the full *memory.Store.
export interface sessionEventStore {
  sessionEventsAppend(evs: SessionEvent[]): void;
}

// NoopSink is an EventSink that discards every event. Used when no journal is
// configured (e.g. sub-agents and tests that don't assert on the journal).
export class NoopSink implements EventSink {
  append(_ev: SessionEvent): void {}
  async close(): Promise<void> {}
}

const sinkQueueCap = 1024; // buffered events before Append starts dropping
const sinkMaxBatch = 64; // max events flushed in one INSERT
const sinkFlushTickMs = 100; // max latency before a partial batch flushes

// tryQueue is a bounded channel with a synchronous trySend (Go's
// `select { case ch <- ev: default: drop }`): when the buffer is full the value
// is dropped, never parked for later delivery.
class tryQueue<T> {
  private fifo: T[] = [];
  private waiters: Array<(v: IteratorResult<T>) => void> = [];
  private closed = false;

  constructor(private cap: number) {}

  trySend(v: T): boolean {
    if (this.closed) return false;
    const w = this.waiters.shift();
    if (w !== undefined) {
      w({ value: v, done: false });
      return true;
    }
    if (this.fifo.length < this.cap) {
      this.fifo.push(v);
      return true;
    }
    return false;
  }

  recv(): Promise<IteratorResult<T>> {
    if (this.fifo.length > 0) {
      return Promise.resolve({ value: this.fifo.shift()!, done: false });
    }
    if (this.closed) return Promise.resolve({ value: undefined as T, done: true });
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined as T, done: true });
  }
}

// sqlEventSink is an async, batched, best-effort EventSink backed by a
// sessionEventStore. A single writer coroutine coalesces events into batched
// inserts so persistence never blocks the worker goroutine (adr/event-log.md
// §7.4).
export class sqlEventSink implements EventSink {
  store: sessionEventStore;
  ch: tryQueue<SessionEvent>;
  done: Promise<void>;
  private doneResolve!: () => void;
  dropped = 0;
  onFlush: (() => void) | null; // called after each successful batch write; wakes subscribers

  // mu orders Append against Close: an event appended after Close is dropped
  // rather than sent on the closed channel. A process session's turn can still
  // be finishing when the sink closes (adr/process-sessions.md).
  mu = new Mutex();
  closed = false;

  constructor(store: sessionEventStore, onFlush: (() => void) | null) {
    this.store = store;
    this.ch = new tryQueue<SessionEvent>(sinkQueueCap);
    this.onFlush = onFlush;
    this.done = new Promise<void>((r) => (this.doneResolve = r));
    void this.run();
  }

  // Append enqueues ev for durable write. Non-blocking: if the buffer is full the
  // event is dropped and counted (observability tier — a monitoring gap, never a
  // turn stall).
  append(ev: SessionEvent): void {
    // sync.Mutex.RLock/RUnlock → a synchronous closed check under the lock is not
    // expressible with the async Mutex; the closed flag is only ever flipped by
    // close() before ch.close(), and JS is single-threaded, so a plain read here
    // is race-free in practice (close() sets closed before closing the queue).
    if (this.closed) {
      this.dropped++;
      return;
    }
    if (!this.ch.trySend(ev)) {
      this.dropped++;
    }
  }

  private async run(): Promise<void> {
    try {
      let batch: SessionEvent[] = [];
      const flush = () => {
        if (batch.length === 0) {
          return;
        }
        try {
          this.store.sessionEventsAppend(batch);
          if (this.onFlush !== null) {
            this.onFlush();
          }
        } catch (err) {
          log.warn("session event append failed", "n", batch.length, "err", err);
        }
        batch = [];
      };

      const timer = setInterval(flush, sinkFlushTickMs);
      try {
        for (;;) {
          const r = await this.ch.recv();
          if (r.done) {
            flush();
            return;
          }
          batch.push(r.value);
          if (batch.length >= sinkMaxBatch) {
            flush();
          }
        }
      } finally {
        clearInterval(timer);
      }
    } finally {
      this.doneResolve();
    }
  }

  // Close stops accepting events, drains and flushes what is buffered, and waits
  // for the writer to exit. After Close, Append must not be called.
  async close(): Promise<void> {
    await this.mu.withLock(() => {
      if (this.closed) {
        return;
      }
      this.closed = true;
      this.ch.close();
    });
    await this.done;
    if (this.dropped > 0) {
      log.warn("session event sink dropped events under load", "dropped", this.dropped);
    }
  }
}

// NewSQLEventSink starts an async batched sink writing to store. onFlush (may be
// null) is called after each batch is written, so journal subscribers can wake
// and drain — the in-process wake for the subscription primitive
// (adr/reactive-events.md §3). It is set at construction, before the writer
// coroutine starts, so it needs no synchronization.
export function newSQLEventSink(store: sessionEventStore, onFlush: (() => void) | null): EventSink {
  return new sqlEventSink(store, onFlush);
}
