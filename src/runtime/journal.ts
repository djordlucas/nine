// Port of internal/runtime/journal.go.
//
// This file holds the AgentWorker → EventSink journaling path: the typed event
// payloads (adr/event-log.md §6) and the helpers that build session_events rows
// from loop callbacks. Span ids are derived from the turn number so a turn's
// tree (turn root → llm calls → tool calls) is reconstructable from the flat
// log via parent_span_id.
//
// The AgentWorker methods are attached by prototype assignment (the
// sqldb/browse.ts pattern). agent_worker.ts must import this file's payload
// types with `import type` only — the payloads are interfaces (erased at
// runtime), so no import cycle forms.
import type { ToolOutcome } from "../agent/loop.js";
import type * as llm from "../llm/index.js";
import type { SessionEvent } from "../memory/events.js";
import { log } from "../util/logger.js";
import { AgentWorker } from "./agent_worker.js";
import { patchClass } from "../util/patch.js";

// Wire payload types: property names are the Go json tag names verbatim.

export interface turnStartPayload {
  input: string;
  trigger: string; // "user" | "idle"
  // Depth is the turn's place in lineage (adr/process-sessions.md §7): the
  // number of process sessions in its ancestry. 0, and omitted, for a turn a
  // person started; the events the turn journals have this depth.
  depth?: number;
}

export interface turnEndPayload {
  result?: string;
  error?: string;
  tool_count: number;
  duration_ms: number;
}

export interface llmRequestPayload {
  system: string;
  messages: llm.Message[];
  tool_names: string[];
  // ToolIndex names the tools a deferred loop listed in its index instead of
  // advertising (adr/deferred-tool-schemas.md §3.2). Absent when ranked.
  tool_index?: string[];
  // ToolPicked names the tools of ToolNames a hybrid loop advertised because
  // they ranked best against the turn's query. Absent when it picked none.
  tool_picked?: string[];
  // ToolTokens is the estimated size of the request's tool definitions and,
  // when deferred, its tool index, which the evals bound per request
  // (adr/deferred-tool-schemas.md §7.2).
  tool_tokens: number;
  max_tokens: number;
  tokens_used: number;
  budget: number;
  llm_call_n: number;
}

// toolExpositionPayload is a tool_promoted or tool_demoted event: a change to a
// deferred loop's promoted set. Reason is why a tool was promoted: "search"
// (tool_search returned it) or "call" (a failed call from the index).
export interface toolExpositionPayload {
  name: string;
  reason?: string;
}

export interface llmResponsePayload {
  text: string;
  tool_calls?: llm.ToolCall[];
  stop_reason: string;
  llm_call_n: number;
  // Provider-reported token accounting, omitted when the provider reports
  // none. The estimate it reconciles against — tokens_used and budget — is on
  // the llm_request event sharing this event's span id, so estimate-vs-actual
  // is a join on span rather than a duplicated field.
  input_tokens?: number;
  output_tokens?: number;
}

export interface toolStartPayload {
  name: string;
  input?: unknown; // Go json.RawMessage: the parsed JSON value
}

export interface toolEndPayload {
  name: string;
  input?: unknown;
  output: string;
  truncated?: boolean;
  // SpillPath / OutputChars describe an over-cap result: Output holds the
  // preview the model saw, and these say where the full text lives and how
  // long it was (adr/tool-output-spill.md §4).
  spill_path?: string;
  output_chars?: number;
  duration_ms: number;
  attempts: number;
  error?: string;
}

export interface contextPayload {
  used: number;
  budget: number;
}

export interface thinkingPayload {
  llm_call_n: number;
  think?: boolean;
}

export interface subAgentPayload {
  sub_id: string;
  task?: string;
  status?: string;
  role?: string;
}

// turnSpan returns the span id of a turn's root.
export function turnSpan(turn: number): string {
  return `t${turn}`;
}

// llmSpan returns the span id of the nth inner LLM call within a turn.
export function llmSpan(turn: number, n: number): string {
  return `t${turn}.llm${n}`;
}

// toolSpan returns the span id of the nth tool call within a turn.
export function toolSpan(turn: number, n: number): string {
  return `t${turn}.tool${n}`;
}

// The AgentWorker class (agent_worker.ts) declares the journal/journalToolStart/
// journalToolEnd members itself (as `declare` fields) so this file can assign
// them onto the prototype here without an interface merge conflict.

// journal appends a typed event to the sink, marshaling payload to JSON. It is
// a no-op when no sink is configured. turn is passed explicitly so callers on
// the worker goroutine avoid locking; concurrent callers (emitEvent) pass a
// lock-guarded snapshot.
patchClass(() => AgentWorker, "journal", function (this: AgentWorker, turn: number, typ: string, span: string, parent: string, payload: unknown): void {
  if (this.sink === null || this.sink === undefined) {
    return;
  }
  let b: string;
  try {
    b = JSON.stringify(payload);
  } catch (err) {
    log.warn("journal marshal failed", "type", typ, "agent_id", this.id, "err", err);
    return;
  }
  // The payload travels as a raw JSON *string*: the memory store stores string
  // payloads verbatim (Go's json.RawMessage bytes) and parses them on read, so
  // the round trip is byte-identical to Go's.
  this.sink.append({
    agent_id: this.id,
    turn,
    span_id: span,
    parent_span_id: parent,
    type: typ,
    payload: b,
  } as SessionEvent);
});

// journalToolStart records a tool_start under the current LLM call and advances
// the per-turn tool counter. Runs on the worker goroutine.
patchClass(() => AgentWorker, "journalToolStart", function (this: AgentWorker, turn: number, name: string, input: unknown): void {
  this.toolN++;
  const p: toolStartPayload = { name };
  if (input !== undefined && input !== null) p.input = input; // omitempty
  this.journal(turn, "tool_start", toolSpan(turn, this.toolN), llmSpan(turn, this.llmCallN), p);
});

patchClass(() => AgentWorker, "journalToolEnd", function (this: AgentWorker, turn: number, name: string, input: unknown, out: ToolOutcome): void {
  // Built field-by-field so the omitempty fields (truncated, spill_path,
  // output_chars, error) are absent exactly when Go's json.Marshal omits them;
  // JSON.stringify only drops undefined, not zero values.
  const p: toolEndPayload = {
    name,
    output: out.output,
    duration_ms: out.durationMs,
    attempts: out.attempts,
  };
  if (input !== undefined) p.input = input;
  if (out.truncated) p.truncated = true;
  if (out.spillPath !== "") p.spill_path = out.spillPath;
  if (out.outputChars !== 0) p.output_chars = out.outputChars;
  if (out.err !== "") p.error = out.err;
  this.journal(turn, "tool_end", toolSpan(turn, this.toolN), llmSpan(turn, this.llmCallN), p);
});
