/**
 * Package mlx implements the llm.Provider interface against an mlx_lm.server
 * instance, which serves an OpenAI-compatible chat API (default
 * http://localhost:8000/v1) for models running on Apple silicon via MLX.
 */
import { RateLimitError, retryAfter } from "../ratelimit.js";
import { sanitizeRawMessage } from "../json_validate.js";
import type { Provider as LlmProvider, Request, Response, ToolCall, Usage } from "../provider.js";

const defaultEndpoint = "http://localhost:8000/v1";

// defaultTimeout bounds a single /v1/chat/completions call when the
// operator sets no [llm].timeout_seconds. It matches the other local
// adapter: generous, because a local model can take minutes on a long
// prompt. (300 * time.Second, in ms.)
const defaultTimeoutMs = 300_000;

// Go's http.Client{Timeout} is a whole-request bound (headers + body), which
// is what AbortSignal.timeout gives fetch; combine it with the caller's
// signal. timeoutMs <= 0 disables the timeout entirely (Go Timeout: 0).
function combineTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal | undefined {
  if (timeoutMs <= 0) return signal;
  const t = AbortSignal.timeout(timeoutMs);
  return signal !== undefined ? AbortSignal.any([signal, t]) : t;
}

// scanLines reads newline-delimited lines from a response body, mimicking
// bufio.Scanner with scanner.Buffer(make([]byte, 1<<20), 1<<20): lines split
// on \n with a trailing \r stripped, and a line of maxLineBytes or more fails
// the scan with "token too long" (bufio.ErrTooLong).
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

// mlx/ollama raise the scanner buffer to 1 MiB.
const maxLineBytes = 1 << 20;

// Provider calls an mlx_lm.server chat endpoint.
export class Provider {
  private model: string;
  private endpoint: string;
  private timeoutMs: number;

  constructor(model: string, endpoint: string, timeoutMs: number) {
    this.model = model;
    this.endpoint = endpoint;
    this.timeoutMs = timeoutMs;
  }

  // Complete sends a streaming request to the server's /v1/chat/completions and
  // accumulates the result. It always streams because local servers buffer
  // non-streamed responses until generation finishes, which defeats OnChunk.
  async complete(signal: AbortSignal | undefined, req: Request): Promise<Response> {
    const body: ChatRequest = {
      model: this.model,
      messages: buildMessages(req),
      stream: true,
      stream_options: { include_usage: true },
    };

    if ((req.maxTokens ?? 0) > 0) {
      body.max_tokens = req.maxTokens;
    }

    if (req.tools !== undefined && req.tools.length > 0) {
      body.tools = req.tools.map((t) => {
        let params = t.input_schema;
        if (params === undefined) {
          params = { type: "object" };
        }
        return {
          type: "function",
          function: { name: t.name, description: t.description, parameters: params },
        };
      });
    }

    const res = await fetch(this.endpoint + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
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
        throw new RateLimitError("mlx", retryAfter(res.headers, new Date()), detail);
      }
      if (detail !== "") {
        throw new Error(`mlx ${res.status}: ${detail}`);
      }
      throw new Error(`mlx ${res.status}`);
    }

    let content = "";
    const toolCallsMap = new Map<number, { ID: string; Name: string; argsText: string }>();
    let doneReason = "";
    let usage: Usage = { inputTokens: 0, outputTokens: 0 };

    const stream = res.body ?? new ReadableStream<Uint8Array>({ start(c) { c.close(); } });
    try {
      for await (const lineRaw of scanLines(stream, maxLineBytes)) {
        // The server sends SSE: strip the "data: " prefix.
        let line = lineRaw;
        if (line.startsWith("data: ")) line = line.slice(6);
        if (line.length === 0 || line === "[DONE]") continue;

        let chunk: StreamChunk;
        try {
          chunk = JSON.parse(line) as StreamChunk;
        } catch {
          continue;
        }

        for (const c of chunk.choices ?? []) {
          if (c.delta?.content) {
            content += c.delta.content;
            req.onChunk?.(c.delta.content);
          }

          // Tool calls stream as partial deltas; accumulate them by index.
          for (const tc of c.delta?.tool_calls ?? []) {
            const idx = tc.index;
            let entry = toolCallsMap.get(idx);
            if (entry === undefined) {
              entry = { ID: tc.id ?? "", Name: tc.function?.name ?? "", argsText: "" };
              toolCallsMap.set(idx, entry);
            }
            if (tc.id) entry.ID = tc.id;
            if (tc.function?.name) entry.Name = tc.function.name;
            if (tc.function?.arguments) entry.argsText += tc.function.arguments;
          }

          if (c.finish_reason) doneReason = c.finish_reason;
        }

        if (chunk.usage !== undefined) {
          usage = {
            inputTokens: chunk.usage.prompt_tokens,
            outputTokens: chunk.usage.completion_tokens,
          };
        }
      }
    } catch (err) {
      // scanner.Err(): Go ignores io.EOF (never returned by Scanner anyway).
      throw new Error(`read stream: ${(err as Error).message}`);
    }

    // Convert the map to a slice, preserving order by index.
    const toolCalls: ToolCall[] = [];
    let maxIndex = -1;
    for (const idx of toolCallsMap.keys()) {
      if (idx > maxIndex) maxIndex = idx;
    }
    for (let i = 0; i <= maxIndex; i++) {
      const entry = toolCallsMap.get(i);
      if (entry !== undefined) {
        // Sanitize Input to avoid journal marshal errors from invalid JSON.
        toolCalls.push({ ID: entry.ID, Name: entry.Name, input: sanitizeRawMessage(entry.argsText) });
      }
    }

    return {
      text: content,
      toolCalls: toolCalls.length > 0 ? toolCalls : null,
      stopReason: mapFinishReason(doneReason, toolCalls),
      usage,
      thinkingUsed: false,
    };
  }
}

// newProvider creates a Provider. Pass an empty endpoint to use the mlx_lm.server
// default address. timeoutSecs is the HTTP client timeout in seconds
// ([llm].timeout_seconds); 0 uses defaultTimeout and a negative value
// disables the timeout entirely, leaving cancellation to the caller's context.
export function newProvider(model: string, endpoint: string, timeoutSecs: number): LlmProvider {
  if (endpoint === "") endpoint = defaultEndpoint;
  let timeoutMs = defaultTimeoutMs;
  if (timeoutSecs > 0) timeoutMs = timeoutSecs * 1000;
  else if (timeoutSecs < 0) timeoutMs = 0;
  return new Provider(model, endpoint, timeoutMs);
}

// --- OpenAI-compatible wire types (as served by mlx_lm.server) ---

interface ChatRequest {
  model: string;
  messages: WireMessage[];
  tools?: WireToolDef[];
  stream: boolean;
  max_tokens?: number;
  stream_options?: StreamOptions;
}

// streamOptions asks for the usage record on the final stream chunk.
interface StreamOptions {
  include_usage: boolean;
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
  content?: string;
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

interface WireUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

// ErrorResponse is the OpenAI-style error envelope mlx_lm.server returns.
interface ErrorResponse {
  error: {
    message: string;
    type: string;
  };
}

// buildMessages converts a llm.Request's messages to the OpenAI chat format.
// Tool results each become their own "tool" role message.
function buildMessages(req: Request): WireMessage[] {
  const msgs: WireMessage[] = [];
  if (req.system) {
    msgs.push({ role: "system", content: req.system });
  }
  for (const m of req.messages ?? []) {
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
    if (m.ToolCalls !== null && m.ToolCalls.length > 0) {
      msg.tool_calls = m.ToolCalls.map((tc) => {
        // Sanitize Input: nil/invalid → {} so arguments is always
        // present and valid JSON for the API.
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

// mapFinishReason converts OpenAI finish reasons to Nine's stop reasons.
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
