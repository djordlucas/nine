import { log } from "../util/logger.js";
import type { HumanRequest } from "../memory/hitl.js";
import * as protocol from "../protocol/index.js";
import { newUUID } from "./daemon.js";

// errHumanTimeout is returned to the model when a question goes unanswered. It
// is a tool failure, not turn cancellation — a later tool call may still run.
export const errHumanTimeout = new Error("no response from human (timed out)");

// HITLStore is the slice of memory.Store the HITL coordinator persists through.
export interface HITLStore {
  humanRequestCreate(id: string, agentID: string, question: string, options: string[] | null, expiresAt: Date): void;
  humanRequestGetPending(agentID: string): HumanRequest | null;
  humanRequestAnswer(id: string, answer: string): void;
  humanRequestMarkTimedOut(id: string): void;
  humanRequestExpireStale(now: Date): void;
  interactiveSessionAdd(id: string): void;
  interactiveSessionExists(id: string): boolean;
}

// answerSlot is the one-shot answer channel for a pending request: a deferred
// promise plus a delivered flag, which is what makes Answer's non-blocking
// send (Go's `select { case ch <- answer: … default: }` on a cap-1 channel)
// faithful — a second Answer before the waiter receives reports false.
interface answerSlot {
  delivered: boolean;
  resolve: (v: string) => void;
  promise: Promise<string>;
}

function newAnswerSlot(): answerSlot {
  let resolve!: (v: string) => void;
  const promise = new Promise<string>((r) => (resolve = r));
  return { delivered: false, resolve, promise };
}

// HITL coordinates human-in-the-loop requests. It bridges the blocking
// ask_human tool call (running on a session worker goroutine) and the
// human_input_answer message (arriving on a separate connection): ask_human
// registers a one-shot answer slot and blocks; the answer dispatch finds the
// slot by request ID and delivers into it.
export class HITL {
  store: HITLStore;
  timeoutMs: number;

  // pending maps requestID → answer slot. Go guards it with a sync.Mutex; the
  // set/delete here happen in synchronous sections (JS is single-threaded), so
  // a plain map is race-free.
  pending: Map<string, answerSlot> = new Map();
  emit: ((agentID: string, msg: protocol.Msg) => void) | null = null;

  constructor(store: HITLStore, timeoutMs: number) {
    this.store = store;
    this.timeoutMs = timeoutMs > 0 ? timeoutMs : 5 * 60 * 1000;
  }

  // SetEmit registers the function used to push human_input_required onto a
  // session's progress stream. Wired to Daemon.EmitProgress after construction.
  setEmit(fn: (agentID: string, msg: protocol.Msg) => void): void {
    this.emit = fn;
  }

  // MarkInteractive records agentID as an interactive (HITL-eligible) session.
  markInteractive(agentID: string): void {
    this.store.interactiveSessionAdd(agentID);
  }

  // IsInteractive reports whether agentID was started interactively.
  isInteractive(agentID: string): boolean {
    return this.store.interactiveSessionExists(agentID);
  }

  // ExpireStale marks any pending request past its deadline as timed_out. Called
  // once at daemon startup.
  expireStale(): void {
    this.store.humanRequestExpireStale(new Date());
  }

  // Ask raises a question from agentID's own loop and blocks until the human
  // answers, the turn is cancelled, or the deadline passes (R-HITL.3). A pending
  // row left over from a prior attempt is reused rather than duplicated.
  async ask(signal: AbortSignal | undefined, agentID: string, question: string, options: string[] | null): Promise<string> {
    return this.askFrom(signal, agentID, agentID, "", question, options);
  }

  // AskFrom is Ask with the asker and the owning session separated, so a
  // sub-agent's approval gate reaches a human (R-HITL.5).
  //
  // askerID keys the persisted row and its pending-row reuse, so concurrent
  // sub-agents each get their own request rather than colliding on one. ownerID
  // is the session whose progress stream carries the question and whose ID the
  // client answers with — a sub-agent has no session of its own, so emitting to
  // askerID would drop the message and block until timeout. origin attributes
  // the question in the UI; empty means the session itself is asking.
  async askFrom(
    signal: AbortSignal | undefined,
    askerID: string,
    ownerID: string,
    origin: string,
    question: string,
    options: string[] | null,
  ): Promise<string> {
    const [id, q, opts, deadline] = this.openRequest(askerID, question, options);

    const slot = newAnswerSlot();
    this.pending.set(id, slot);
    try {
      log.info("hitl ask waiting", "agent_id", askerID, "owner_id", ownerID, "request_id", id, "origin", origin);

      if (this.emit != null) {
        this.emit(ownerID, protocol.newHumanInputRequiredMsg(ownerID, id, q, opts, Math.floor(this.timeoutMs / 1000), origin));
      }

      const waitMs = Math.max(0, deadline.getTime() - Date.now());
      let timer: ReturnType<typeof setTimeout> | null = null;
      const timerP = new Promise<"timeout">( (resolve) => {
        timer = setTimeout(() => resolve("timeout"), waitMs);
      });
      const abortP = new Promise<"abort">((resolve) => {
        if (signal?.aborted) {
          resolve("abort");
          return;
        }
        signal?.addEventListener("abort", () => resolve("abort"), { once: true });
      });
      const cleanup = () => {
        if (timer !== null) clearTimeout(timer);
      };

      const which = await Promise.race([slot.promise.then(() => "answer" as const), timerP, abortP]);
      cleanup();
      if (which === "answer") {
        const ans = await slot.promise;
        log.info("hitl ask answered", "agent_id", askerID, "request_id", id);
        this.store.humanRequestAnswer(id, ans);
        return ans;
      }
      if (which === "timeout") {
        log.warn("hitl ask timed out", "agent_id", askerID, "request_id", id, "deadline", deadline.toISOString());
        try {
          this.store.humanRequestMarkTimedOut(id); // best-effort; the row stays pending and is expired on next boot
        } catch {
          //nolint:errcheck
        }
        throw errHumanTimeout;
      }
      const err = signal?.reason instanceof Error ? signal.reason : new Error("context canceled");
      log.warn("hitl ask cancelled", "agent_id", askerID, "request_id", id, "err", err);
      try {
        this.store.humanRequestMarkTimedOut(id); //nolint:errcheck
      } catch {
        //nolint:errcheck
      }
      throw err;
    } finally {
      this.pending.delete(id);
    }
  }

  // openRequest reuses an existing pending row for agentID or creates a new one,
  // returning the request ID, question, options, and expiry to wait on.
  private openRequest(agentID: string, question: string, options: string[] | null): [id: string, q: string, opts: string[], deadline: Date] {
    let existing: HumanRequest | null = null;
    try {
      existing = this.store.humanRequestGetPending(agentID);
    } catch {
      existing = null;
    }
    if (existing != null) {
      return [existing.id, existing.question, existing.options ?? [], existing.expires_at];
    }
    const id = newUUID();
    const deadline = new Date(Date.now() + this.timeoutMs);
    this.store.humanRequestCreate(id, agentID, question, options, deadline);
    return [id, question, options ?? [], deadline];
  }

  // Answer delivers an answer to the ask_human call waiting on requestID and
  // reports whether a waiter was found. Called from the human_input_answer
  // dispatch.
  answer(requestID: string, ans: string): boolean {
    const slot = this.pending.get(requestID);
    if (slot === undefined) {
      log.warn("hitl answer: no waiter", "request_id", requestID, "pending", [...this.pending.keys()]);
      return false;
    }
    if (slot.delivered) {
      return false;
    }
    slot.delivered = true;
    slot.resolve(ans);
    return true;
  }
}

// NewHITL returns a HITL coordinator. timeoutMs is how long an unanswered
// question waits before timing out; values <= 0 default to 5 minutes. Call
// setEmit before any interactive session can run.
export function newHITL(store: HITLStore, timeoutMs: number): HITL {
  return new HITL(store, timeoutMs);
}
