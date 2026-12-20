// Port of internal/agent/promotions.go.

import { Mutex } from "../util/mutex.js";

// Promotion reasons, as the tool_promoted journal event records them.
export const PromoteSearch = "search"; // returned by tool_search
export const PromoteCall = "call"; // called from the index and failed (call-to-load)

/**
 * DefaultPromotedBudget bounds a deferred loop's promoted schemas, in estimated
 * tokens, when [context] promoted_budget is unset.
 */
export const DefaultPromotedBudget = 1500;

/** PromotionEvent is one change to a loop's promoted set. */
export interface PromotionEvent {
  name: string;
  reason: string; // PromoteSearch or PromoteCall; empty for a demotion
  promoted: boolean; // false: demoted
}

/**
 * Promotions is the set of deferred tools a loop has loaded
 * (adr/deferred-tool-schemas.md §3.3). A promoted tool is advertised with its
 * schema from the loop's next LLM call on, for as long as the loop lives —
 * across turns, and across a process session's wakes. Fit demotes the least
 * recently called once the set outgrows its budget, between turns only, so a
 * tool the model just loaded cannot vanish before it calls it.
 *
 * tool_search promotes from inside a dispatch and the loop reads the set while
 * building a request. Both run on the loop's goroutine today; the mutex keeps
 * the set safe if a handler ever runs elsewhere.
 */
export class Promotions {
  private mu = new Mutex();
  private order: string[] = []; // promotion order: the order the builder advertises them
  private lastUsed: Map<string, number> = new Map(); // name → sequence number of its last promotion or call
  private seq = 0;
  private events: PromotionEvent[] = [];

  /** Promote adds names not already promoted, in order, and records why. */
  async promote(names: string[], reason: string): Promise<void> {
    await this.mu.withLock(() => {
      for (const n of names) {
        this.seq++;
        if (!this.lastUsed.has(n)) {
          this.order.push(n);
          this.events.push({ name: n, reason, promoted: true });
        }
        this.lastUsed.set(n, this.seq);
      }
    });
  }

  /** Called records a call, which keeps a promoted tool from being demoted first. */
  async called(name: string): Promise<void> {
    await this.mu.withLock(() => {
      if (this.lastUsed.has(name)) {
        this.seq++;
        this.lastUsed.set(name, this.seq);
      }
    });
  }

  /** Names returns the promoted tools in promotion order. */
  async names(): Promise<string[]> {
    return await this.mu.withLock(() => [...this.order]);
  }

  /**
   * Fit drops promoted tools the loop no longer has, then demotes the least
   * recently used until the rest cost no more than budget. cost returns a tool's
   * schema tokens, and ok false for a tool no longer in the catalog.
   */
  async fit(budget: number, cost: (name: string) => [tokens: number, ok: boolean]): Promise<void> {
    await this.mu.withLock(() => {
      let total = 0;
      const kept: string[] = [];
      for (const n of this.order) {
        const [c, ok] = cost(n);
        if (!ok) {
          this.lastUsed.delete(n);
          this.events.push({ name: n, reason: "", promoted: false });
          continue;
        }
        kept.push(n);
        total += c;
      }
      this.order = kept;
      while (total > budget && this.order.length > 0) {
        let lru = this.order[0]!;
        for (const n of this.order.slice(1)) {
          if (this.lastUsed.get(n)! < this.lastUsed.get(lru)!) {
            lru = n;
          }
        }
        const [c] = cost(lru);
        total -= c;
        this.order = this.order.filter((n) => n !== lru);
        this.lastUsed.delete(lru);
        this.events.push({ name: lru, reason: "", promoted: false });
      }
    });
  }

  /** Drain returns the changes since the last Drain, oldest first. */
  async drain(): Promise<PromotionEvent[]> {
    return await this.mu.withLock(() => {
      const ev = this.events;
      this.events = [];
      return ev;
    });
  }
}

/** NewPromotions returns an empty promoted set. */
export function newPromotions(): Promotions {
  return new Promotions();
}
