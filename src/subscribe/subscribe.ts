/**
 * Port of internal/subscribe/subscribe.go.
 *
 * Package subscribe drives programmatic subscribers over the durable session
 * event journal (adr/reactive-events.md). A Subscription reads events forward
 * from a subscriber's persisted cursor, delivers each to its Handler, and
 * advances the cursor — so a subscriber resumes where it left off after a daemon
 * restart (catch-up) and never loses the window. Delivery is at-least-once:
 * handlers must be idempotent, because a crash between handling an event and
 * persisting the cursor can redeliver it.
 *
 * Subscribers run on their own goroutine, off the turn path — a slow or failing
 * handler can never stall a user turn (the out-of-band guarantee, §1a). In the
 * port that goroutine is the async `run` method, started fire-and-forget with
 * `void sub.run(signal)`.
 *
 * Port note: Go's context.Context maps to `AbortSignal | undefined` (undefined
 * plays the role of context.Background(), which never cancels). Go's buffered
 * wake channel maps to a Channel<void> of capacity 1.
 */
import { Channel } from "../util/channel.js";
import { log } from "../util/logger.js";
import type { SessionEvent } from "../memory/events.js";

// Handler consumes journal events. Handle must be idempotent (see package doc).
export interface Handler {
	// id is the stable subscriber identity used as the durable cursor key.
	id(): string;
	// types is the set of event types to receive; an empty slice receives all.
	types(): string[];
	// handle processes one event. A returned error is logged and skipped — a
	// poison event must not wedge the cursor — so recovery is the handler's job.
	handle(signal: AbortSignal | undefined, ev: SessionEvent): Promise<Error | null> | Error | null;
}

// Store is the journal subset a Subscription needs. The methods may be sync or
// async (await handles both); errors throw, matching the sqldb-backed memory
// Store.
export interface Store {
	sessionEventsAfter(afterSeq: number, limit: number): Promise<SessionEvent[]> | SessionEvent[];
	eventCursorGet(subscriberID: string): Promise<number> | number;
	eventCursorSet(subscriberID: string, seq: number): Promise<void> | void;
}

const batchSize = 256; // events read per drain
const pollIntervalMs = 2000; // fallback wake when Notify isn't wired (2 * time.Second)

// Subscription drives a single Handler over the journal from its durable cursor.
export class Subscription {
	private readonly store: Store;
	private readonly h: Handler;
	private readonly types: Map<string, boolean> | null; // null = accept all
	private readonly wake: Channel<void>;

	constructor(store: Store, h: Handler) {
		let types: Map<string, boolean> | null = null;
		const t = h.types();
		if (t.length > 0) {
			types = new Map<string, boolean>();
			for (const ty of t) {
				types.set(ty, true);
			}
		}
		this.store = store;
		this.h = h;
		this.types = types;
		this.wake = new Channel<void>(1);
	}

	// notify wakes the subscription to drain immediately. Non-blocking: it is an
	// in-process low-latency hint (the durable cursor is the source of truth, so a
	// missed notify only delays delivery to the next poll). Safe from any goroutine.
	notify(): void {
		trySend(this.wake);
	}

	// run consumes events until the signal aborts. On start it resumes from the
	// handler's persisted cursor, then drains on each wake or poll tick.
	async run(signal: AbortSignal | undefined): Promise<void> {
		let cursor = 0;
		try {
			cursor = await this.store.eventCursorGet(this.h.id());
		} catch (err) {
			// Go logs and keeps the zero cursor (EventCursorGet returns 0 with the error).
			log.warn("subscriber cursor load failed", "subscriber", this.h.id(), "err", err);
		}

		// Fallback wake when Notify isn't wired: a tick every pollInterval, merged
		// into the wake channel — a wake and a tick both just mean "drain now", so
		// selecting over the two is selecting over one merged channel.
		const interval = setInterval(() => trySend(this.wake), pollIntervalMs);
		// Resolves when the signal aborts; for undefined (context.Background()) Go's
		// ctx.Done() is a nil channel that blocks forever, so this never resolves.
		const done: Promise<void> = signal
			? signal.aborted
				? Promise.resolve()
				: new Promise<void>((resolve) => {
						signal.addEventListener("abort", () => resolve(), { once: true });
					})
			: new Promise<void>(() => {});

		try {
			for (;;) {
				cursor = await this.drain(signal, cursor);
				// Go: select { case <-ctx.Done(): return; case <-s.wake: case <-ticker.C: }
				// Exactly one wake recv is outstanding at a time (single consumer), so a
				// race loser never swallows a notify meant for the next iteration.
				const which = await Promise.race([
					done.then(() => "done" as const),
					this.wake.recv().then((r) => (r.done ? ("done" as const) : ("wake" as const))),
				]);
				if (which === "done" || signal?.aborted) return;
			}
		} finally {
			clearInterval(interval);
		}
	}

	// drain delivers every event past cursor to the handler, advancing and
	// persisting the cursor as it goes, until the journal is exhausted. It returns
	// the new cursor.
	private async drain(signal: AbortSignal | undefined, cursor: number): Promise<number> {
		for (;;) {
			if (signal?.aborted) {
				return cursor;
			}
			let evs: SessionEvent[];
			try {
				evs = await this.store.sessionEventsAfter(cursor, batchSize);
			} catch (err) {
				log.warn("subscriber read failed", "subscriber", this.h.id(), "err", err);
				return cursor;
			}
			if (evs.length === 0) {
				return cursor;
			}
			for (const e of evs) {
				if (this.wants(e.type)) {
					const herr = await this.h.handle(signal, e);
					if (herr != null) {
						log.warn("subscriber handle failed (skipping)",
							"subscriber", this.h.id(), "seq", e.seq, "type", e.type, "err", herr);
					}
				}
				cursor = e.seq ?? 0;
			}
			try {
				await this.store.eventCursorSet(this.h.id(), cursor);
			} catch (err) {
				log.warn("subscriber cursor save failed", "subscriber", this.h.id(), "err", err);
				return cursor;
			}
			if (evs.length < batchSize) {
				return cursor;
			}
		}
	}

	private wants(eventType: string): boolean {
		return this.types === null || this.types.has(eventType);
	}
}

// newSubscription creates a Subscription for h backed by store.
export function newSubscription(store: Store, h: Handler): Subscription {
	return new Subscription(store, h);
}

// trySend is the non-blocking send of Go's Notify (`select { case ch <- struct{}{}: default: }`).
// Channel.send resolves immediately when the value is handed off or buffered; when the
// capacity-1 buffer is full the promise stays pending and the value is delivered on the
// next recv — where Go would drop it. For the wake hint that only means "drain at the next
// opportunity anyway" (a missed notify merely delays delivery to the next poll), so the
// difference is immaterial.
function trySend(ch: Channel<void>): void {
	void ch.send(undefined).catch(() => {});
}
