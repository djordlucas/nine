import { Channel } from "../util/channel.js";
import { Mutex } from "../util/mutex.js";
import { log } from "./log.js";

// JobWaiters lets job_wait block on a channel the sweeper closes when a job
// finishes, so N waiters on a job cost the sweeper one signal rather than N poll
// loops (docs/plugin-capabilities.md §5). It is created once at the daemon level
// and shared between the sweeper (which signals) and every worker's job tools
// (which wait). A nil *JobWaiters is never used directly; the job tools fall back
// to polling when none is wired (the eval harness).
export class JobWaiters {
  mu = new Mutex();
  waiters: Map<string, Channel<void>[]> = new Map();

  // register returns a channel closed when the handle is next signalled, plus a
  // function that unregisters it (call on the waiter's exit so a timed-out or
  // cancelled wait does not leak).
  async register(handle: string): Promise<[ch: Channel<void>, unregister: () => Promise<void>]> {
    log.debug("JobWaiters.register", "handle", handle);
    const ch = new Channel<void>();
    await this.mu.withLock(() => {
      const list = this.waiters.get(handle) ?? [];
      list.push(ch);
      this.waiters.set(handle, list);
    });
    log.debug("JobWaiters.register added waiter", "handle", handle, "count", this.waiters.get(handle)?.length ?? 0);
    return [ch, () => this.remove(handle, ch)];
  }

  // signal wakes and clears every waiter on handle. The sweeper calls it once a job
  // reaches a terminal state.
  async signal(handle: string): Promise<void> {
    const chs = await this.mu.withLock(() => {
      log.debug("JobWaiters.signal", "handle", handle, "waiter_count", this.waiters.get(handle)?.length ?? 0);
      const list = this.waiters.get(handle) ?? [];
      this.waiters.delete(handle);
      return list;
    });
    for (const ch of chs) {
      ch.close();
    }
    log.debug("JobWaiters.signal closed channels", "handle", handle, "count", chs.length);
  }

  async remove(handle: string, ch: Channel<void>): Promise<void> {
    log.debug("JobWaiters.remove", "handle", handle);
    await this.mu.withLock(() => {
      let chs = this.waiters.get(handle) ?? [];
      const i = chs.indexOf(ch);
      if (i >= 0) {
        chs = [...chs.slice(0, i), ...chs.slice(i + 1)];
        log.debug("JobWaiters.remove removed waiter", "handle", handle);
      }
      if (chs.length === 0) {
        this.waiters.delete(handle);
        log.debug("JobWaiters.remove deleted empty handle", "handle", handle);
      } else {
        this.waiters.set(handle, chs);
      }
    });
  }
}

// NewJobWaiters returns an empty waiter registry.
export function newJobWaiters(): JobWaiters {
  log.debug("creating JobWaiters");
  return new JobWaiters();
}
