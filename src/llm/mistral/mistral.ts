/**
 * Package mistral implements llm.Provider for Mistral's OpenAI-compatible API.
 */
import { log } from "../../util/logger.js";
import { RateLimitError, retryAfter } from "../ratelimit.js";
import { sanitizeRawMessage } from "../json_validate.js";
import type { Provider as LlmProvider, Request, Response, ToolCall, Usage } from "../provider.js";

const defaultEndpoint = "https://api.mistral.ai/v1";

// Go's http.Client{Timeout} is a whole-request bound (headers + body), which
// is what AbortSignal.timeout gives fetch; combine it with the caller's
// signal. timeoutMs <= 0 disables the timeout entirely (Go Timeout: 0).
function combineTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal | undefined {
  if (timeoutMs <= 0) return signal;
  const t = AbortSignal.timeout(timeoutMs);
  return signal !== undefined ? AbortSignal.any([signal, t]) : t;
}

// scanLines reads newline-delimited lines from a response body, mimicking
// bufio.Scanner: lines split on \n with a trailing \r stripped, and a line of
// maxLineBytes or more fails the scan with "token too long" (bufio.ErrTooLong).
async function* scanLines(body: AsyncIterable<Uint8Array>, maxLineBytes: number): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buf: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
  for await (const chunk of body) {
    if (buf.length === 0) {
      buf = chunk;
    } else {
      const merged = new Uint8Array(buf.length + chunk.length);
      merged.set(buf, 0);
      merged.set(chunk, buf.length);
      buf = merged;
    }
    let idx: number;
    while ((idx = buf.indexOf(0x0a)) >= 0) {
      let line = buf.subarray(0, idx);
      buf = buf.subarray(idx + 1);
      if (line.length >= maxLineBytes) throw new Error("bufio.Scanner: token too long");
      if (line.length > 0 && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
      yield decoder.decode(line);
    }
  }
  if (buf.length > 0) {
    if (buf.length >= maxLineBytes) throw new Error("bufio.Scanner: token too long");
    if (buf[buf.length - 1] === 0x0d) buf = buf.subarray(0, buf.length - 1);
    yield decoder.decode(buf);
  }
}

// bufio.Scanner's default maximum token size when Buffer is never called
// (mistral does not call it): 64 KiB.
const maxLineBytes = 64 * 1024;

// Provider calls the Mistral chat API.
export class Provider {
  private model: string;
  private endpoint: string;
  private apiKey: string;
  private timeoutMs: number;

  constructor(model: string, endpoint: string, apiKey: string, timeoutMs: number) {
    this.model = model;
    this.endpoint = endpoint;
    this.apiKey = apiKey;
    this.timeoutMs = timeoutMs;
  }

  // Complete implements llm.Provider.
  async complete(signal: AbortSignal | undefined, req: Request): Promise<Response> {
    const messages = buildMessages(req);

    const tools: WireToolDef[] = [];
    for (const t of req.tools ?? []) {
      let params = t.input_schema;
      if (params === undefined) {
        params = { type: "object" };
      }
      tools.push({
        type: "function",
        function: { name: t.name, description: t.description, parameters: params },
      });
    }

    const body: ChatRequest = {
      model: this.model,
      messages,
      stream: true,
    };
    if (tools.length > 0) body.tools = tools;
    if ((req.maxTokens ?? 0) > 0) body.max_tokens = req.maxTokens;

    // When the caller requests thinking (req.think non-nil and true), ask
    // Mistral for a high reasoning effort so the model emits ThinkChunk
    // traces before the final answer.
    if (req.think === true) {
      body.reasoning_effort = "high";
    }

    const res = await fetch(this.endpoint + "/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + this.apiKey,
      },
      body: JSON.stringify(body),
      signal: combineTimeout(signal, this.timeoutMs),
    });

    if (res.status !== 200) {
      const raw = await res.text();
      let detail = "";
      try {
        const errBody = JSON.parse(raw) as ErrorResponse;
        if (errBody?.error?.message) detail = errBody.error.message;
      } catch {
        // not a JSON error envelope
      }
      if (res.status === 429) {
        throw new RateLimitError("mistral", retryAfter(res.headers, new Date()), detail);
      }
      if (detail !== "") {
        throw new Error(`mistral: ${detail}`);
      }
      throw new Error(`mistral: HTTP ${res.status}`);
    }

    let content = "";
    const toolCallsMap = new Map<number, { ID: string; Name: string; argsText: string }>();
    let doneReason = "";
    let usage: Usage = { inputTokens: 0, outputTokens: 0 };

    const stream = res.body ?? new ReadableStream<Uint8Array>({ start(c) { c.close(); } });
    try {
      for await (const lineRaw of scanLines(stream, maxLineBytes)) {
        // Mistral sends SSE: strip "data: " prefix
        let line = lineRaw;
        if (line.startsWith("data: ")) line = line.slice(6);
        // Skip empty lines and [DONE] markers
        if (line.length === 0 || line === "[DONE]") continue;

        let chunk: StreamChunk;
        try {
          chunk = JSON.parse(line) as StreamChunk;
        } catch {
          continue;
        }

        for (const c of chunk.choices ?? []) {
          // Handle content deltas — content can be a plain string (answer
          // phase) or a list of chunks (thinking phase). Mistral's reasoning
          // models return ThinkChunk (type: "thinking") before the final
          // TextChunk.
          const contentDelta = c.delta?.content;
          if (contentDelta !== undefined && contentDelta !== null) {
            // Try string first (answer phase)
            if (typeof contentDelta === "string") {
              if (contentDelta !== "") {
                content += contentDelta;
                req.onChunk?.(contentDelta);
              }
            } else if (Array.isArray(contentDelta)) {
              // Try as list of content chunks (thinking phase)
              for (const cc of contentDelta as MistralContentChunk[]) {
                if (cc.type === "thinking") {
                  for (const inner of cc.thinking ?? []) {
                    if (inner.text !== undefined && inner.text !== "" && req.onThinkingChunk !== undefined) {
                      req.onThinkingChunk(inner.text);
                    }
                  }
                } else if (cc.type === "text" && cc.text !== undefined && cc.text !== "") {
                  content += cc.text;
                  req.onChunk?.(cc.text);
                }
              }
            }
          }

          // Reconstruct tool calls from deltas
          // Mistral streams tool calls as partial deltas; we accumulate them by index
          for (const tc of c.delta?.tool_calls ?? []) {
            const idx = tc.index;

            // Initialize tool call if this is the first delta for this index
            let entry = toolCallsMap.get(idx);
            if (entry === undefined) {
              entry = { ID: tc.id ?? "", Name: tc.function?.name ?? "", argsText: "" };
              toolCallsMap.set(idx, entry);
            }

            // Update the tool call with new data from this delta
            if (tc.id) entry.ID = tc.id;
            if (tc.function?.name) entry.Name = tc.function.name;
            if (tc.function?.arguments) entry.argsText += tc.function.arguments;
          }

          if (c.finish_reason) doneReason = c.finish_reason;

          // Usage is only on the final chunk
          if (chunk.usage !== undefined) {
            usage = {
              inputTokens: chunk.usage.prompt_tokens,
              outputTokens: chunk.usage.completion_tokens,
            };
          }
        }
      }
    } catch (err) {
      // scanner.Err(): Go ignores io.EOF (never returned by Scanner anyway).
      throw new Error(`stream read: ${(err as Error).message}`);
    }

    // Convert the map values to a slice, preserving order by index
    const toolCalls: ToolCall[] = [];
    let maxIndex = 0;
    for (const idx of toolCallsMap.keys()) {
      if (idx > maxIndex) maxIndex = idx;
    }
    for (let i = 0; i <= maxIndex; i++) {
      const entry = toolCallsMap.get(i);
      if (entry !== undefined) {
        // Sanitize Input: set to undefined if empty or invalid JSON to avoid journal marshal errors
        toolCalls.push({ ID: entry.ID, Name: entry.Name, input: sanitizeRawMessage(entry.argsText) });
      }
    }

    const resp: Response = {
      text: content,
      toolCalls: toolCalls.length > 0 ? toolCalls : null,
      usage,
      stopReason: mapFinishReason(doneReason, toolCalls),
      thinkingUsed: false,
    };

    log.info("mistral complete", "text", resp.text, "tool_calls", toolCalls.length, "stop_reason", resp.stopReason, "usage", resp.usage);

    return resp;
  }
}

// newProvider creates a Mistral provider.
// apiKey is required; endpoint defaults to Mistral's API if empty.
// timeoutSecs is the HTTP client timeout in seconds; 0 uses 120s default,
// negative disables timeout entirely.
export function newProvider(model: string, endpoint: string, apiKey: string, timeoutSecs: number): LlmProvider {
  let timeoutMs = 120_000;
  if (timeoutSecs > 0) timeoutMs = timeoutSecs * 1000;
  else if (timeoutSecs < 0) timeoutMs = 0;
  if (endpoint === "") endpoint = defaultEndpoint;
  return new Provider(model, endpoint, apiKey, timeoutMs);
}

// Mistral wire types (OpenAI-compatible)

interface ChatRequest {
  model: string;
  messages: WireMessage[];
  tools?: WireToolDef[];
  stream: boolean;
  max_tokens?: number;
  reasoning_effort?: string; // "none" | "low" | "medium" | "high" — enables thinking traces
}

interface WireMessage {
  role: string; // user | assistant | system | tool
  content?: string;
  tool_calls?: WireToolCall[];
  tool_call_id?: string; // required for tool role messages
}

interface WireToolCall {
  id: string;
  type: string; // "function"
  function: WireFunctionCall;
}

interface WireFunctionCall {
  name: string;
  arguments?: unknown;
}

interface WireToolDef {
  type: string; // "function"
  function: WireToolFuncDef;
}

interface WireToolFuncDef {
  name: string;
  description: string;
  parameters?: unknown;
}

// Stream chunk
interface StreamChunk {
  choices?: Choice[];
  usage?: WireUsage;
}

interface Choice {
  delta?: Delta;
  finish_reason?: string;
  index?: number;
}

interface Delta {
  role?: string;
  content?: unknown;
  tool_calls?: TDelta[];
}

interface TDelta {
  index: number;
  id?: string;
  type?: string;
  function?: FDelta;
}

interface FDelta {
  name?: string;
  arguments?: string;
}

// MistralContentChunk is one element of the streaming delta.content list
// during the thinking phase. The thinking field holds the reasoning text.
interface MistralContentChunk {
  type: string; // "thinking" | "text"
  text?: string;
  thinking?: TextChunkRef[]; // present when type == "thinking"
}

// TextChunkRef is a nested text chunk inside a thinking chunk.
interface TextChunkRef {
  text?: string;
}

interface WireUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

// ErrorResponse is the Mistral error envelope.
interface ErrorResponse {
  error: {
    message: string;
    type: string;
    param?: string;
    code?: string;
  };
}

// buildMessages converts llm.Message slice to Mistral message format.
function buildMessages(req: Request): WireMessage[] {
  const msgs: WireMessage[] = [];

  if (req.system) {
    msgs.push({ role: "system", content: req.system });
  }

  for (const m of req.messages ?? []) {
    // Tool results become "tool" role messages
    if (m.ToolResults !== null && m.ToolResults.length > 0) {
      for (const tr of m.ToolResults) {
        let content = tr.Content;
        if (tr.IsError) {
          content = "error: " + content;
        }
        msgs.push({ role: "tool", content, tool_call_id: tr.ToolCallID });
      }
      continue;
    }

    const msg: WireMessage = { role: m.Role };
    if (m.Text !== "") msg.content = m.Text;

    // Add tool calls to the message
    if (m.ToolCalls !== null && m.ToolCalls.length > 0) {
      msg.tool_calls = m.ToolCalls.map((tc) => {
        // Sanitize Input: nil/invalid → {} so the arguments
        // field is always present and valid JSON for the API.
        let args = sanitizeRawMessage(tc.input);
        if (args === undefined) {
          args = {};
        }
        return {
          id: tc.ID,
          type: "function",
          function: { name: tc.Name, arguments: args },
        };
      });
    }

    msgs.push(msg);
  }

  return msgs;
}

// mapFinishReason converts Mistral finish reasons to Nine's stop reasons.
function mapFinishReason(reason: string, calls: ToolCall[]): string {
  if (calls.length > 0) {
    return "tool_use";
  }
  switch (reason) {
    case "stop":
      return "end_turn";
    case "length":
      return "max_tokens";
    case "tool_calls":
      return "tool_use";
    default:
      return "end_turn";
  }
}
