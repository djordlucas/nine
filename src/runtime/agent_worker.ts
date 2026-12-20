import { Channel } from "../util/channel.js";
import { log } from "../util/logger.js";
import * as protocol from "../protocol/index.js";
import * as ninectx from "../context/index.js";
import { type Hooks, type Loop, type ToolOutcome } from "../agent/loop.js";
import type { EventSink } from "./eventsink.js";
import { PipedTurnTools, pipedTurn } from "./piped_turn.js";
// Payload types are type-only imports (erased at runtime) so this module keeps
// no value edge to journal.ts — journal.ts imports this module for the class and
// assigns its journal* methods at module top level, so the cycle must run
// agent_worker.ts first.
import type {
  contextPayload,
  llmRequestPayload,
  llmResponsePayload,
  subAgentPayload,
  thinkingPayload,
  toolExpositionPayload,
  turnEndPayload,
  turnStartPayload,
} from "./journal.js";

// Span-id helpers: identical to journal.ts's exported turnSpan/llmSpan
// (kept local to avoid the module cycle described above).
function turnSpan(turn: number): string {
  return `t${turn}`;
}
function llmSpan(turn: number, n: number): string {
  return `t${turn}.llm${n}`;
}

export interface turnReq {
  signal: AbortSignal | undefined;
  text: string;
  respCh: Channel<turnResp>;
  trigger: string; // journal trigger label; "" defaults to "user"
  forceThink: boolean; // /think: force native thinking for this turn
  // allow, when set, restricts the turn to these tools (PipedTurnTools for
  // a turn a pipe caused).
  allow: string[] | null;
  // depth is the turn's lineage depth, journaled on turn_start.
  depth: number;
  // onTool, when set, is told the name of each tool the turn calls.
  onTool: ((name: string) => void) | null;
  // fresh starts the turn from an empty history (TurnOptions.fresh).
  fresh: boolean;
}

// TurnOptions are how a process's turn is run: the journal's trigger label,
// the tools it may use (null for all), and its lineage depth.
export interface TurnOptions {
  trigger?: string;
  allow?: string[] | null;
  depth?: number;
  // onTool, when set, is told the name of each tool the turn calls, on the
  // worker's goroutine and before the tool runs.
  onTool?: (name: string) => void;
  // fresh starts the turn from an empty history: the model sees the turn's
  // text and what it calls, not the session's earlier turns, which stay in
  // the journal. A goal session's clock turns run this way
  // (docs/goal-sessions.md).
  fresh?: boolean;
}

// wakeReq is a woken turn: a pipe's report and its lineage depth.
export interface wakeReq {
  text: string;
  depth: number;
}

// replayBuffer is a bounded ring of progress events and the last completed
// response, kept per session so reattaching clients can see what happened
// while they were disconnected.
export class replayBuffer {
  events: protocol.Msg[] = [];
  lastResponse = "";

  push(msg: protocol.Msg): void {
    if (this.events.length >= replayBufCap) {
      this.events = this.events.slice(1);
    }
    this.events.push(msg);
  }

  setResponse(text: string): void {
    this.lastResponse = text;
  }

  clearResponse(): void {
    this.lastResponse = "";
  }

  // snapshot returns up to replayMaxSend recent events and the last response.
  snapshot(): [events: protocol.Msg[] | null, response: string] {
    let n = this.events.length;
    if (n > replayMaxSend) {
      n = replayMaxSend;
    }
    if (n > 0) {
      return [this.events.slice(this.events.length - n), this.lastResponse];
    }
    return [null, this.lastResponse];
  }
}

const replayBufCap = 200; // max events stored
export const replayMaxSend = 50; // max events sent on attach

export interface turnResp {
  text: string;
  err: Error | null;
  // tokens is what the turn's model calls spent, input and output: what a
  // process's budget counts.
  tokens: number;
}

// StallConfig controls when a AgentWorker posts a stall event.
// A stall event fires when stallCount consecutive outer turns complete with
// no tool calls. Set Limit to 0 to disable stall detection.
export interface StallConfig {
  limit: number; // consecutive no-tool turns before stall fires
  onStall: ((agentID: string) => void) | null; // called on the worker goroutine when stalled
}

// inspectReq asks the run coroutine to snapshot the session's assembled context.
export interface inspectReq {
  signal: AbortSignal | undefined;
  respCh: Channel<ninectx.Report>;
}

// workItem is what the worker's single dispatch channel carries: a turn, a
// context-inspection request, a wake, or quit. (Go selects over four channels;
// one channel fed by per-source pump coroutines preserves each source's own
// capacity while keeping the loop a single await.)
type workItem =
  | { kind: "turn"; req: turnReq }
  | { kind: "inspect"; ir: inspectReq }
  | { kind: "wake"; wr: wakeReq }
  | { kind: "quit" };

// AgentWorker wraps an agent loop and processes user turns sequentially.
export class AgentWorker {
  id: string;
  loop: Loop;
  inbox: Channel<turnReq> = new Channel<turnReq>(1);
  inspect: Channel<inspectReq> = new Channel<inspectReq>(0);
  // wake carries a condition trigger's finding: a predicate said there is
  // something to look at, so run a turn now rather than at the next clock
  // (docs/scheduling.md). Buffered at 1 and never blocked on — see wake().
  wakeCh: Channel<wakeReq> = new Channel<wakeReq>(1);
  wakeOccupied = false; // true while a wake sits in wakeCh (single sender/receiver)
  next: Channel<workItem> = new Channel<workItem>(0);
  saveCkpt: ((id: string, data: Uint8Array) => void) | null;
  getNotif: ((id: string) => Promise<string[]>) | null;
  stall: StallConfig;
  stallN = 0; // consecutive no-tool turns so far
  quit: Channel<void> = new Channel<void>(0); // closed by stop() to signal shutdown to run() and senders
  stopOnce = false; // guards quit against concurrent/repeated stop()
  stopped: Channel<void> = new Channel<void>(0); // closed when run() has exited
  onComplete: ((agentID: string) => void) | null = null; // called after each successful turn
  turnN = 0; // 1-based count of turns processed
  replay = new replayBuffer();
  sink: EventSink | null = null; // durable session-event journal (adr/event-log.md); null = disabled

  // Per-turn span cursors for the journal, touched only on the worker
  // goroutine during loop.run: the current inner-LLM-call number and the
  // running tool-call count within the in-flight turn.
  llmCallN = 0;
  toolN = 0;
  // turnTokens sums the in-flight turn's model usage, input and output.
  turnTokens = 0;
  // workspaceRoot is [workspace].root, for a piped turn's write guard.
  workspaceRoot = "";

  progressFn: ((msg: protocol.Msg) => void) | null = null; // called from worker goroutine on each tool event
  // watchers follow every turn the session runs, whoever started it — the
  // feed behind the "watch" message (and so the HTTP API's event stream).
  // Unlike progressFn, which belongs to the one connection driving the
  // current turn, there may be any number, and they also receive each turn's
  // outcome.
  watchers: Map<number, (msg: protocol.Msg) => void> | null = null;
  watcherN = 0;
  // cancelTurn cancels the turn in flight; null between turns.
  cancelTurn: AbortController | null = null;
  busy = false; // true from turn start until its reply is sent
  // drainQueuedFn, when set, is called after each turn completes. If it
  // returns a non-empty string, the worker immediately starts another turn
  // with that text. Used to auto-process queued messages left unconsumed by
  // the model (docs/queued-messages.md).
  drainQueuedFn: (() => Promise<string>) | null = null;

  // planModeCache lets planMode() stay synchronous (the Loop's planMode() is
  // async because of its mutex); setPlanMode updates it.
  planModeCache = "";

  // journal / journalToolStart / journalToolEnd are assigned onto this class by
  // journal.ts (declare module "./agent_worker.js" + prototype assignment).
  declare journal: (turn: number, typ: string, span: string, parent: string, payload: unknown) => void;
  declare journalToolStart: (turn: number, name: string, input: unknown) => void;
  declare journalToolEnd: (turn: number, name: string, input: unknown, out: ToolOutcome) => void;

  constructor(
    id: string,
    loop: Loop,
    saveCkpt: ((id: string, data: Uint8Array) => void) | null,
    getNotif: ((id: string) => Promise<string[]>) | null,
    stall: StallConfig,
    sink: EventSink | null,
  ) {
    this.id = id;
    this.loop = loop;
    this.saveCkpt = saveCkpt;
    this.getNotif = getNotif;
    this.stall = stall;
    this.sink = sink;
    void this.pump(this.inbox, (req) => ({ kind: "turn" as const, req }));
    void this.pump(this.inspect, (ir) => ({ kind: "inspect" as const, ir }));
    void this.pump(this.wakeCh, (wr) => {
      this.wakeOccupied = false;
      return { kind: "wake" as const, wr };
    });
    // quit: on close, deliver the quit item once
    void (async () => {
      await this.quit.recv();
      await this.next.send({ kind: "quit" });
    })();
    void this.run();
  }

  // pump relays src into the worker's single next channel until src closes.
  private async pump<T>(src: Channel<T>, wrap: (v: T) => workItem): Promise<void> {
    for (;;) {
      const r = await src.recv();
      if (r.done) return;
      await this.next.send(wrap(r.value));
    }
  }

  // IsBusy reports whether the worker is currently processing a turn.
  // Thread-safe; checked by the daemon to decide whether to queue a message.
  isBusy(): boolean {
    return this.busy;
  }

  // setProgress registers fn to be called with a tool event protocol.Msg.
  // Pass null to clear. Thread-safe; may be called from any goroutine.
  setProgress(fn: ((msg: protocol.Msg) => void) | null): void {
    this.progressFn = fn;
  }

  // SetDrainQueued installs fn to be called after each turn. If fn returns a
  // non-empty string, the worker auto-starts another turn with that text. Used
  // to drain queued messages the model left unconsumed.
  setDrainQueued(fn: (() => Promise<string>) | null): void {
    this.drainQueuedFn = fn;
  }

  // addWatcher registers fn to receive every progress event and every turn's
  // outcome ("response" or "error", then "done") until the returned func is
  // called. fn runs on the emitting goroutine, so it must not block.
  addWatcher(fn: (msg: protocol.Msg) => void): () => void {
    if (this.watchers === null) {
      this.watchers = new Map();
    }
    this.watcherN++;
    const key = this.watcherN;
    this.watchers.set(key, fn);
    return () => {
      this.watchers?.delete(key);
    };
  }

  // notifyWatchers delivers msg to every registered watcher.
  private notifyWatchers(msg: protocol.Msg): void {
    if (this.watchers === null) return;
    for (const fn of [...this.watchers.values()]) {
      fn(msg);
    }
  }

  // notifyTurnOutcome tells watchers how a turn ended. The connection that drove
  // the turn gets its outcome from the daemon's turn handler instead; this is for
  // everyone else, including turns no client started (idle wakes, queued drains).
  private notifyTurnOutcome(result: string, err: Error | null): void {
    if (err !== null) {
      const failed = protocol.newAgentErrorMsg(this.id, err.message);
      failed.status = protocol.StatusTurnFailed;
      this.notifyWatchers(failed);
    } else {
      this.notifyWatchers(protocol.newResponseMsg(this.id, result));
    }
    const done = protocol.newDoneMsg(this.id);
    done.ts = Date.now();
    this.notifyWatchers(done);
  }

  emitEvent(msg: protocol.Msg): void {
    const fn = this.progressFn;
    if (fn !== null) {
      fn(msg);
    }
    this.notifyWatchers(msg);
    // Buffer tool and sub-agent events for replay on reattach.
    switch (msg.type) {
      case "tool_start":
      case "tool_end":
      case "sub_agent_start":
      case "sub_agent_end":
        this.replay.push(msg);
        break;
    }
    // Journal the sub-agent tree. These may arrive from a background sub-agent's
    // own goroutine, so read the turn number under the lock (loop-driven events
    // journal on the worker goroutine and pass turn directly). The sub-agent is
    // its own span, parented to the current turn root.
    switch (msg.type) {
      case protocol.TypeSubAgentStart:
      case protocol.TypeSubAgentEnd: {
        const turn = this.turnN;
        // Crossing namespaces: a wire message type is reused verbatim as the
        // journal event type. The two vocabularies are separate and only
        // coincide on these names, so the conversion is written out rather than
        // implied.
        const p: subAgentPayload = { sub_id: msg.sub_agent_id ?? "" };
        if (msg.text !== undefined && msg.text !== "") p.task = msg.text;
        if (msg.status !== undefined && msg.status !== "") p.status = msg.status;
        if (msg.role !== undefined && msg.role !== "") p.role = msg.role;
        this.journal(turn, String(msg.type), msg.sub_agent_id ?? "", turnSpan(turn), p);
        break;
      }
    }
  }

  // run serves the worker's turns until it is stopped. A worker never starts a
  // turn of its own: a person, a process (adr/process-sessions.md) or a wake
  // submits each one.
  private async run(): Promise<void> {
    try {
      for (;;) {
        const r = await this.next.recv();
        if (r.done) return;
        const item = r.value;
        switch (item.kind) {
          case "turn":
            await this.processTurn(item.req);
            await this.drainQueued();
            break;
          case "inspect":
            void item.ir.respCh.send(await this.loop.inspectContext(item.ir.signal));
            break;
          case "wake": {
            // Nobody waits on a woken turn's reply, but processTurn delivers one; a
            // buffered channel takes it so the worker is free for the next turn.
            // A woken turn is a pipe's report reaching this session, so it runs
            // restricted (PipedTurnTools), one level deeper than the report.
            await this.processTurn({
              signal: undefined,
              text: item.wr.text,
              respCh: new Channel<turnResp>(1),
              trigger: "condition",
              forceThink: false,
              allow: PipedTurnTools,
              depth: item.wr.depth + 1,
              onTool: null,
              fresh: false,
            });
            await this.drainQueued();
            break;
          }
          case "quit":
            return;
        }
      }
    } finally {
      this.stopped.close();
    }
  }

  // drainQueued processes any queued messages the model left unconsumed after a
  // turn. It loops: each remaining unconsumed message becomes its own turn,
  // until none are left. This runs on the worker goroutine, so there is no
  // concurrency with the turn itself.
  private async drainQueued(): Promise<void> {
    if (this.drainQueuedFn === null) {
      return;
    }
    for (;;) {
      const text = await this.drainQueuedFn();
      if (text === "") {
        return;
      }
      log.info("auto-processing queued message", "agent_id", this.id);
      await this.processTurn({
        signal: undefined,
        text,
        respCh: new Channel<turnResp>(1),
        trigger: "",
        forceThink: false,
        allow: null,
        depth: 0,
        onTool: null,
        fresh: false,
      });
    }
  }

  // processTurn runs one turn through the agent loop, then runs the
  // end-of-turn hooks: stall detection and checkpointing.
  private async processTurn(req: turnReq): Promise<void> {
    this.turnN++;
    const turn = this.turnN;
    this.busy = true;
    this.llmCallN = 0;
    this.toolN = 0;
    this.turnTokens = 0;
    this.replay.clearResponse(); // new turn supersedes any buffered response
    const turnStart = Date.now();
    const text = await this.prependNotifications(req.signal, req.text);
    let trigger = req.trigger;
    if (trigger === "") {
      trigger = "user";
    }
    const startPayload: turnStartPayload = { input: text, trigger };
    if (req.depth !== 0) startPayload.depth = req.depth; // omitempty
    this.journal(turn, "turn_start", turnSpan(turn), "", startPayload);
    if (req.fresh) {
      this.loop.clearHistory();
    }
    await this.loop.setHooks(this.turnHooks(turn, req.onTool));
    log.debug("turn_start", "agent_id", this.id, "turn_n", turn);
    this.loop.setForceThinkNextTurn(req.forceThink);
    if (req.allow !== null) {
      this.loop.restrictNextTurn(pipedTurn(req.allow, this.workspaceRoot));
    }
    // The turn's context travels with the turn rather than being configured at
    // boot; cancelTurn (set below) is how turn_cancel reaches it.
    const turnCtrl = new AbortController();
    if (req.signal !== undefined) {
      if (req.signal.aborted) {
        turnCtrl.abort(req.signal.reason);
      } else {
        req.signal.addEventListener("abort", () => turnCtrl.abort(req.signal!.reason), { once: true });
      }
    }
    this.cancelTurn = turnCtrl;
    let result = "";
    let err: Error | null = null;
    try {
      result = await this.loop.run(turnCtrl.signal, text);
    } catch (e) {
      err = e as Error;
      if (turnCtrl.signal.reason === ErrTurnCancelled) {
        // However the loop reported it (a cancelled HTTP call, a tool's
        // context error), the turn ended because someone cancelled it.
        err = ErrTurnCancelled;
      }
    }
    this.cancelTurn = null;
    await this.loop.clearHooks();
    const endPayload: turnEndPayload = {
      tool_count: this.loop.lastRunToolCount(),
      duration_ms: Date.now() - turnStart,
    };
    if (result !== "") endPayload.result = result;
    if (err !== null) endPayload.error = errString(err);
    this.journal(turn, "turn_end", turnSpan(turn), "", endPayload);
    if (err !== null) {
      log.warn("turn_error", "agent_id", this.id, "turn_n", this.turnN, "err", err);
    } else {
      this.replay.setResponse(result);
      log.debug("turn_done", "agent_id", this.id, "turn_n", this.turnN, "tools_used", this.loop.lastRunToolCount(), "duration_ms", Date.now() - turnStart);
    }
    this.checkStall();
    await this.checkpoint();
    // Clear busy before delivering the reply, not after: a client that sends its
    // next message the moment this reply lands must get a turn of its own. Were
    // busy still set, the daemon would queue that message and drainQueued would
    // run it with no one listening for the reply. A turn arriving now waits in
    // the inbox until this goroutine is free, so nothing runs concurrently.
    this.busy = false;
    this.notifyTurnOutcome(result, err);
    void req.respCh.send({ text: result, err, tokens: this.turnTokens });
    if (this.onComplete !== null) {
      this.onComplete(this.id);
    }
  }

  // turnHooks assembles the full observer set for one turn: the progress events a
  // client sees live, and the journal events that outlive the session. Both are
  // built here because both close over `turn` — the number every span id derives
  // from — and the Loop takes them as one set.
  //
  // These run on the worker goroutine (the loop calls them synchronously), so
  // llmCallN/toolN need no locking. The one exception is onStage, which the Loop
  // guards itself because a queue wait is reported from the queue's goroutine.
  private turnHooks(turn: number, onTool: ((name: string) => void) | null): Hooks {
    const root = turnSpan(turn);
    return {
      onContextUpdate: (used, budget) => {
        this.emitEvent(protocol.newContextUpdateMsg(this.id, used, budget));
        const p: contextPayload = { used, budget };
        this.journal(turn, "context_update", root, "", p);
      },
      onToolStart: (name, displayName, backend, input) => {
        this.emitEvent(protocol.newToolStartMsg(this.id, name, displayName, backend, input));
        this.journalToolStart(turn, name, input);
        if (onTool !== null) {
          onTool(name);
        }
      },
      onToolEnd: (name, displayName, backend, input, out) => {
        this.emitEvent(protocol.newToolEndMsg(this.id, name, displayName, backend, input, out.output));
        this.journalToolEnd(turn, name, input, out);
      },
      onChunk: (chunk) => {
        this.emitEvent(protocol.newResponseChunkMsg(this.id, chunk));
      },
      onThinkingChunk: (chunk) => {
        this.emitEvent(protocol.newThinkingChunkMsg(this.id, chunk));
      },
      onThinking: (n, think) => {
        this.emitEvent(protocol.newThinkingMsg(this.id, n, think));
        const p: thinkingPayload = { llm_call_n: n };
        if (think) p.think = true;
        this.journal(turn, "thinking", llmSpan(turn, n), root, p);
      },
      onStage: (label) => {
        this.emitEvent(protocol.newStageMsg(this.id, label));
      },
      onPlanStart: () => {
        this.emitEvent(protocol.newPlanStartMsg(this.id));
      },
      onPlanEnd: () => {
        this.emitEvent(protocol.newPlanEndMsg(this.id));
      },
      onNotice: (text) => {
        this.emitEvent(protocol.newNoticeMsg(this.id, text));
      },
      // A deferred loop's promoted set changes after the tool call that caused
      // it, or, for a demotion, before the turn's first request.
      onToolPromoted: (name, reason) => {
        const p: toolExpositionPayload = { name };
        if (reason !== "") p.reason = reason;
        this.journal(turn, "tool_promoted", root, "", p);
      },
      onToolDemoted: (name) => {
        const p: toolExpositionPayload = { name };
        this.journal(turn, "tool_demoted", root, "", p);
      },
      onLLMRequest: (req, tokensUsed, budget, llmCallN) => {
        this.llmCallN = llmCallN;
        const names: string[] = [];
        // A deferred request's tool block is its schemas and its index.
        let toolTokens = this.loop.lastIndexTokens();
        for (const t of req.tools ?? []) {
          names.push(t.name);
          toolTokens += ninectx.toolTokens(t);
        }
        const p: llmRequestPayload = {
          system: req.system ?? "",
          messages: req.messages ?? [],
          tool_names: names,
          tool_tokens: toolTokens,
          max_tokens: req.maxTokens ?? 0,
          tokens_used: tokensUsed,
          budget,
          llm_call_n: llmCallN,
        };
        const idx = this.loop.lastToolIndex();
        if (idx !== undefined) p.tool_index = idx;
        const picked = this.loop.lastToolPicks();
        if (picked !== undefined) p.tool_picked = picked;
        this.journal(turn, "llm_request", llmSpan(turn, llmCallN), root, p);
      },
      onLLMResponse: (resp, llmCallN) => {
        this.turnTokens += resp.usage.inputTokens + resp.usage.outputTokens;
        const p: llmResponsePayload = {
          text: resp.text,
          stop_reason: resp.stopReason,
          llm_call_n: llmCallN,
        };
        if (resp.toolCalls !== null) p.tool_calls = resp.toolCalls;
        if (resp.usage.inputTokens !== 0) p.input_tokens = resp.usage.inputTokens;
        if (resp.usage.outputTokens !== 0) p.output_tokens = resp.usage.outputTokens;
        this.journal(turn, "llm_response", llmSpan(turn, llmCallN), root, p);
      },
    };
  }

  private checkStall(): void {
    if (this.stall.limit <= 0) {
      return;
    }
    if (this.loop.lastRunToolCount() === 0) {
      this.stallN++;
      if (this.stallN >= this.stall.limit) {
        log.warn("agent stalled", "agent_id", this.id, "consecutive_no_tool_turns", this.stallN);
        this.stallN = 0;
        if (this.stall.onStall !== null) {
          this.stall.onStall(this.id);
        }
      }
    } else {
      this.stallN = 0;
    }
  }

  // stop signals shutdown and waits for the run coroutine to exit. It never
  // closes the inbox — senders may be racing a send against shutdown — so
  // closing quit (once, even under concurrent calls) is the sole signal. Both
  // run() and any blocked sender select on it.
  async stop(): Promise<void> {
    if (!this.stopOnce) {
      this.stopOnce = true;
      this.quit.close();
    }
    await this.stopped.recv();
  }

  // Wake asks the worker to run a turn now, with text as its input.
  //
  // Non-blocking and lossy on purpose. The buffer holds one pending wake: if the
  // agent is mid-turn, or a wake is already queued, this drops. That is the right
  // failure — a condition that fires twice while the agent is still reading the
  // first finding does not want two turns, it wants the agent to look, and the
  // second finding will still be there when it does. Blocking here would instead
  // let a chatty predicate stall the evaluator that produced it.
  wake(text: string, depth: number): boolean {
    if (this.wakeOccupied || this.quit.isClosed) {
      return false;
    }
    this.wakeOccupied = true;
    void this.wakeCh.send({ text, depth }).catch(() => {
      this.wakeOccupied = false;
    });
    return true;
  }

  // cancel cancels the turn in flight, if there is one, and reports whether there
  // was. The turn ends with ErrTurnCancelled once the loop notices, at its next
  // model or tool call boundary at the latest; a queued message still runs
  // after it.
  cancel(): boolean {
    if (this.cancelTurn === null) {
      return false;
    }
    this.cancelTurn.abort(ErrTurnCancelled);
    return true;
  }

  // turnAsync submits a user message and returns a channel that receives the
  // response when the worker finishes. The caller must not call turnAsync again
  // until it has read from the returned channel.
  //
  // Synchronous like the Go original (which selects on send/ctx/quit): the send
  // is raced internally; an already-aborted signal or a stopped worker returns
  // the error immediately.
  turnAsync(signal: AbortSignal | undefined, text: string, forceThink: boolean): [Channel<turnResp>, Error | null] {
    const abortErr = (): Error => (signal?.reason instanceof Error ? signal.reason : new Error("context canceled"));
    if (this.quit.isClosed) {
      return [new Channel<turnResp>(1), new Error("context canceled")]; // context.Canceled
    }
    if (signal?.aborted) {
      return [new Channel<turnResp>(1), abortErr()];
    }
    const ch = new Channel<turnResp>(1);
    void this.inbox.send({
      signal,
      text,
      respCh: ch,
      trigger: "",
      forceThink,
      allow: null,
      depth: 0,
      onTool: null,
      fresh: false,
    }).catch(() => {
      // quit closed while the send was pending: the turn never runs, matching
      // Go's select picking the quit case.
    });
    return [ch, null];
  }

  // turn submits a user message and blocks until the response is ready.
  async turn(signal: AbortSignal | undefined, text: string): Promise<[string, Error | null]> {
    return this.turnAs(signal, text, "");
  }

  // turnAs is turn with the journal's trigger label: "" for a user's turn, or
  // what drove it ("idle", "condition") for a process's.
  async turnAs(signal: AbortSignal | undefined, text: string, trigger: string): Promise<[string, Error | null]> {
    const res = await this.turnCounted(signal, text, { trigger });
    return [res.text, res.err];
  }

  // turnCounted is turnAs with the tokens the turn spent; allow, when set,
  // restricts the turn's tools.
  async turnCounted(signal: AbortSignal | undefined, text: string, opt: TurnOptions): Promise<turnResp> {
    const abortErr = (): Error => (signal?.reason instanceof Error ? signal.reason : new Error("context canceled"));
    const ch = new Channel<turnResp>(1);
    const req: turnReq = {
      signal,
      text,
      respCh: ch,
      trigger: opt.trigger ?? "",
      forceThink: false,
      allow: opt.allow ?? null,
      depth: opt.depth ?? 0,
      onTool: opt.onTool ?? null,
      fresh: opt.fresh ?? false,
    };
    const abortP = new Promise<"abort">( (resolve) => {
      if (signal?.aborted) {
        resolve("abort");
        return;
      }
      signal?.addEventListener("abort", () => resolve("abort"), { once: true });
    });
    const quitP = this.quit.recv().then(() => "quit" as const);
    const sendP = this.inbox.send(req).then(() => "sent" as const);
    const first = await Promise.race([sendP, abortP, quitP]);
    if (first === "abort") {
      return { text: "", err: abortErr(), tokens: 0 };
    }
    if (first === "quit") {
      return { text: "", err: new Error("context canceled"), tokens: 0 };
    }
    // Wait for the reply, racing ctx.Done and quit. Go's shutdown case prefers a
    // result that already landed.
    const respP = ch.recv();
    const which = await Promise.race([respP.then(() => "resp" as const), abortP, quitP]);
    if (which === "resp") {
      const r = await respP;
      return r.value;
    }
    if (which === "abort") {
      return { text: "", err: abortErr(), tokens: 0 };
    }
    // quit: prefer a result that already landed
    const done = await ch.recv();
    if (!done.done) {
      return done.value;
    }
    return { text: "", err: new Error("context canceled"), tokens: 0 };
  }

  // InspectContext returns a breakdown of the session's currently-assembled
  // context. It is served on the worker's run goroutine, so it is race-free with
  // turns and never overlaps a loop.run. It performs no LLM call. Returns an error
  // only if the worker is shutting down.
  async inspectContext(signal: AbortSignal | undefined): Promise<ninectx.Report> {
    const abortErr = (): Error => (signal?.reason instanceof Error ? signal.reason : new Error("context canceled"));
    const ch = new Channel<ninectx.Report>(1);
    const abortP = new Promise<"abort">( (resolve) => {
      if (signal?.aborted) {
        resolve("abort");
        return;
      }
      signal?.addEventListener("abort", () => resolve("abort"), { once: true });
    });
    const quitP = this.quit.recv().then(() => "quit" as const);
    const sendP = this.inspect.send({ signal, respCh: ch }).then(() => "sent" as const);
    const first = await Promise.race([sendP, abortP, quitP]);
    if (first === "abort") {
      throw abortErr();
    }
    if (first === "quit") {
      throw new Error("context canceled");
    }
    const respP = ch.recv();
    const which = await Promise.race([respP.then(() => "resp" as const), abortP, quitP]);
    if (which === "resp") {
      const r = await respP;
      return r.value;
    }
    if (which === "abort") {
      throw abortErr();
    }
    throw new Error("context canceled");
  }

  async prependNotifications(_signal: AbortSignal | undefined, text: string): Promise<string> {
    if (this.getNotif === null) {
      return text;
    }
    let notifs: string[] | null = null;
    try {
      notifs = await this.getNotif(this.id);
    } catch {
      notifs = null; // a notification read failure prepends nothing
    }
    if (notifs === null || notifs.length === 0) {
      return text;
    }
    let sb = "[Notifications]\n";
    for (const n of notifs) {
      sb += "- " + n + "\n";
    }
    sb += "\n" + text;
    return sb;
  }

  async checkpoint(): Promise<void> {
    if (this.saveCkpt === null) {
      return;
    }
    let data: Uint8Array;
    try {
      data = this.loop.saveState();
    } catch (err) {
      log.warn("checkpoint marshal failed", "agent_id", this.id, "err", err);
      return;
    }
    try {
      this.saveCkpt(this.id, data);
    } catch (err) {
      log.warn("checkpoint save failed", "agent_id", this.id, "err", err);
    }
  }

  // setPlanMode changes the loop's reasoning mode live. Safe to call concurrently
  // with a running turn (the loop guards the mode); it takes effect next turn.
  setPlanMode(mode: string): void {
    this.planModeCache = mode;
    void this.loop.setPlanMode(mode);
  }

  // planMode reports the loop's current reasoning mode (surfaced in status).
  // Synchronous via the cache kept by setPlanMode; before any setPlanMode call it
  // reads the loop's current value directly (the field is a plain private, and JS
  // single-threading makes this read race-free).
  planMode(): string {
    if (this.planModeCache !== "") {
      return this.planModeCache;
    }
    return (this.loop as unknown as { planModeValue?: string }).planModeValue ?? "";
  }

  // role reports the resolved role the session runs (surfaced in status and the
  // client's header).
  role(): string {
    return this.loop.role();
  }
}

// errString renders err for a journal payload, "" when null.
export function errString(err: Error | null): string {
  if (err === null) {
    return "";
  }
  return err.message;
}

// ErrTurnCancelled is the outcome of a turn cancelled while it ran
// (turn_cancel). The session, its history and its checkpoint stay.
export const ErrTurnCancelled = new Error("turn cancelled");

// newAgentWorker builds a worker and starts its run coroutine.
export function newAgentWorker(
  id: string,
  loop: Loop,
  saveCkpt: ((id: string, data: Uint8Array) => void) | null,
  getNotif: ((id: string) => Promise<string[]>) | null,
  stall: StallConfig,
  sink: EventSink | null,
): AgentWorker {
  return new AgentWorker(id, loop, saveCkpt, getNotif, stall, sink);
}
