/**
 * Go-style channel over promises, for porting goroutine/channel code.
 * Capacity 0 = unbuffered (rendezvous). recv() resolves with { done: true }
 * once closed and drained. send() on a closed channel throws, like Go's panic.
 */
export class Channel<T> {
  private fifo: T[] = [];
  private recvWaiters: Array<(v: IteratorResult<T>) => void> = [];
  private sendWaiters: Array<{ value: T; resolve: () => void; reject: (e: Error) => void }> = [];
  private closed = false;

  constructor(private capacity = 0) {}

  send(value: T): Promise<void> {
    if (this.closed) return Promise.reject(new Error("send on closed channel"));
    const rw = this.recvWaiters.shift();
    if (rw) {
      rw({ value, done: false });
      return Promise.resolve();
    }
    if (this.fifo.length < this.capacity) {
      this.fifo.push(value);
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      this.sendWaiters.push({ value, resolve, reject });
    });
  }

  recv(): Promise<IteratorResult<T>> {
    if (this.fifo.length > 0) {
      const value = this.fifo.shift()!;
      // a freed slot lets the oldest blocked sender in
      const sw = this.sendWaiters.shift();
      if (sw) {
        this.fifo.push(sw.value);
        sw.resolve();
      }
      return Promise.resolve({ value, done: false });
    }
    if (this.closed) return Promise.resolve({ value: undefined as T, done: true });
    return new Promise((resolve) => this.recvWaiters.push(resolve));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const rws = this.recvWaiters.splice(0);
    for (const rw of rws) rw({ value: undefined as T, done: true });
    const sws = this.sendWaiters.splice(0);
    for (const sw of sws) sw.reject(new Error("send on closed channel"));
  }

  // recvRace receives from the channel, or resolves null when signal aborts
  // (Go: select { case v := <-ch: ...; case <-ctx.Done(): }). Unlike racing
  // recv() against an abort promise, the losing receive leaves no waiter
  // behind to swallow a later send. A closed channel behaves like recv().
  recvRace(signal: AbortSignal | undefined): Promise<IteratorResult<T> | null> {
    if (signal?.aborted) return Promise.resolve(null);
    if (this.fifo.length > 0) {
      const value = this.fifo.shift()!;
      const sw = this.sendWaiters.shift();
      if (sw) {
        this.fifo.push(sw.value);
        sw.resolve();
      }
      return Promise.resolve({ value, done: false });
    }
    if (this.closed) return Promise.resolve({ value: undefined as T, done: true });
    return new Promise((resolve) => {
      let settled = false;
      let waiter: ((r: IteratorResult<T>) => void) | null = null;
      const finish = (r: IteratorResult<T> | null): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        if (waiter != null) {
          const i = this.recvWaiters.indexOf(waiter);
          if (i >= 0) this.recvWaiters.splice(i, 1);
        }
        resolve(r);
      };
      const onAbort = () => finish(null);
      waiter = (r) => finish(r);
      this.recvWaiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }
}

/** Async iteration over a channel until it closes. */
export async function* iterate<T>(ch: Channel<T>): AsyncGenerator<T> {
  for (;;) {
    const r = await ch.recv();
    if (r.done) return;
    yield r.value;
  }
}
