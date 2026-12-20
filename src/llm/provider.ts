/**
 * Package llm defines the provider-agnostic LLM interface and request queue.
 *
 * Port note: Go's context.Context maps to `AbortSignal | undefined` here —
 * undefined plays the role of context.Background() (never cancelled).
 */

// Priority levels for the LLM request queue.
export const PrioritySupervisor = 1; // supervisor agent (highest)
export const PriorityConversation = 2; // active conversation (user is waiting)
export const PriorityBackground = 3; // background task or goal (lowest)

// abortError maps an AbortSignal's reason to the error Go's ctx.Err() would
// return: "context canceled" for a plain abort, "context deadline exceeded"
// for a timeout.
export function abortError(signal: AbortSignal | undefined): Error {
  const r: unknown = signal?.reason;
  // Node's DOMException (the default abort/timeout reason) passes
  // instanceof Error, so match on its name first to keep Go's ctx.Err()
  // message text.
  if (r !== null && typeof r === "object") {
    const name = (r as { name?: unknown }).name;
    if (name === "TimeoutError") return new Error("context deadline exceeded");
    if (name === "AbortError") return new Error("context canceled");
  }
  if (r instanceof Error) return r;
  if (r !== null && typeof r === "object") {
    const msg = (r as { message?: unknown }).message;
    if (typeof msg === "string") return new Error(msg);
  }
  return new Error("context canceled");
}

// ToolDef describes a tool available to the LLM during a completion.
// Wire field names are the Go json tags verbatim ([]ToolDef is journaled by
// internal/runtime/llm_tool.go).
export interface ToolDef {
  name: string;
  description: string;
  input_schema?: unknown; // json.RawMessage → parsed JSON value; JSON.stringify re-embeds it raw
  // Human-friendly label for display; never sent to the LLM (Go json:"-").
  // NOTE: unlike Go, JSON.stringify would include this key — marshalers of
  // ToolDef must omit displayName explicitly.
  displayName?: string;
}

// ToolCall is a tool invocation requested by the LLM.
// llm.ToolCall crosses the journal wire with no json tags on ID/Name (Go
// keys "ID"/"Name") and tag "input" on Input, so those property names are
// the wire names — do not rename them.
export interface ToolCall {
  ID: string; // unique per-turn call ID
  Name: string; // tool name
  input?: unknown; // tool arguments as JSON (Go json:"input,omitempty")
}

// ToolResult is the result of a tool call, included in the next user turn.
// No json tags in Go, so the property names are the Go field names (wire keys
// "ToolCallID"/"Content"/"IsError").
export interface ToolResult {
  ToolCallID: string; // matches ToolCall.ID
  Content: string; // tool output text
  IsError: boolean;
}

// Message is a single turn in a conversation.
// For user turns: set Text or ToolResults (not both).
// For assistant turns: Text and ToolCalls may both be set.
// No json tags in Go, so the property names are the Go field names (wire keys
// "Role"/"Text"/"ToolCalls"/"ToolResults"); Go nil slices marshal to null and
// stay null here — do not coerce to [].
export interface Message {
  Role: string; // "user" | "assistant"
  Text: string; // plain text content
  ToolCalls: ToolCall[] | null; // tool invocations (assistant turns)
  ToolResults: ToolResult[] | null; // tool results (user turns following tool calls)
}

// Request is a single LLM completion request. Internal (never marshaled
// directly — it carries callbacks), so fields are camelCase.
export interface Request {
  system?: string;
  messages?: Message[];
  tools?: ToolDef[];
  maxTokens?: number;
  onChunk?: (chunk: string) => void; // optional; called with each streamed text token
  // onThinkingChunk is called with each streamed reasoning ("thinking") token,
  // when the provider is configured to surface extended thinking. It is a
  // distinct channel from onChunk: thinking tokens are trace-only and are never
  // folded into Response.text. Optional; undefined disables thinking surfacing.
  onThinkingChunk?: (chunk: string) => void;

  // think overrides the provider's default thinking behavior for this request.
  // true forces extended thinking on capable models, false suppresses it entirely,
  // and undefined defers to the provider's default behavior.
  // Note that some providers may not support thinking at all, in which case this field is ignored.
  think?: boolean;

  // onQueued is called if the request has to wait for a concurrency slot
  // rather than starting immediately; onDequeued when a slot opens and it
  // starts. A request that starts immediately gets neither. Both are optional
  // and run on the queue's goroutines, so callers must treat them as concurrent.
  onQueued?: () => void;
  onDequeued?: () => void;
}

// Usage is the provider's own token accounting for one completion. It is the
// measured counterpart to the context builder's 4-chars-per-token estimate: the
// builder budgets a turn before it is sent, and this reports what the model
// actually charged for it.
//
// A provider that does not report counts leaves the fields zero, so zero means
// "not reported" rather than "nothing was consumed" — a consumer comparing
// estimate against actual MUST skip a zero inputTokens rather than record it as
// a 100% overestimate.
export interface Usage {
  inputTokens: number; // tokens consumed by the prompt (system + messages + tools)
  outputTokens: number; // tokens generated by the model, including any thinking tokens
}

// Response is the LLM's completion result. Internal (never marshaled
// directly), so fields are camelCase.
export interface Response {
  text: string; // text reply (may be empty when stopReason is tool_use)
  toolCalls: ToolCall[] | null; // tool invocations requested
  stopReason: string; // "end_turn" | "tool_use" | "max_tokens"

  // thinkingUsed reflects if the thinking mode was used in the response.
  // It is true if the provider supports thinking and it was enabled for this request, false otherwise.
  thinkingUsed: boolean;

  // usage is the provider's token accounting, zero when unreported.
  usage: Usage;
}

/** emptyResponse is the Go zero value llm.Response{}. */
export function emptyResponse(): Response {
  return { text: "", toolCalls: null, stopReason: "", thinkingUsed: false, usage: { inputTokens: 0, outputTokens: 0 } };
}

// Provider is the interface for LLM completion backends.
export interface Provider {
  complete(signal: AbortSignal | undefined, req: Request): Promise<Response>;
}

// ProviderFunc adapts a plain function to the Provider interface.
export type ProviderFunc = (signal: AbortSignal | undefined, req: Request) => Promise<Response>;

// providerFunc is the TS equivalent of Go's `llm.ProviderFunc(f)` conversion.
export function providerFunc(f: ProviderFunc): Provider {
  return { complete: (signal, req) => f(signal, req) };
}

// ThinkingAware is an optional interface implemented by providers that can
// report if the active model supports native thinking mode.
// It exists so the runtime can gate the per-request think flag (and the plan-mode fallback)
// without bloating the core Provider interface.
// A provider that does not implement the ThinkingAware interface is assumed to not support model-native thinking mode.
// Implementations MUST be safe for concurrent use by multiple goroutines and SHOULD cache the result since the model cannot change during a session.
export interface ThinkingAware {
  supportsThinking(signal: AbortSignal | undefined): Promise<boolean>;
}
